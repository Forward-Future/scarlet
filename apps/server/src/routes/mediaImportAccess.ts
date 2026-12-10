import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, normalize, relative, sep } from "node:path";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { badRequest, forbidden, notFound, HttpError } from "../errors.js";
import { VIDEO_EXTENSIONS } from "../services/folderMedia.js";
import { activeImportMap, ingestMedia, relinkMedia } from "../services/ingest.js";
import { requestAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { sameStamp } from "../util.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { jsonBody, requireMedia, requireProjectHeader } from "./util.js";

const decision = z.object({ decision: z.enum(["deny", "once", "folder"]) }).strict();
type Decision = z.infer<typeof decision>["decision"];
type Prompt = { id: string; projectId: string; projectName: string; folder: string; files: string[]; relink?: string; expiresAt: number };
const otherMedia = new Set([
  ".wav", ".wave", ".mp3", ".aac", ".m4a", ".aif", ".aiff", ".flac", ".ogg", ".opus", ".wma", ".caf",
  ".jpg", ".jpeg", ".png", ".heic", ".heif", ".gif", ".tif", ".tiff", ".webp", ".avif", ".bmp",
]);

function localPath(input: string) {
  // In particular, a UNC or device name can make checking a path contact another computer.
  const windows = process.platform === "win32";
  if (!isAbsolute(input) || input.split(windows ? /[\\/]/ : sep).includes("..") ||
      /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(input) ||
      (windows && (!/^[a-z]:[\\/]/i.test(input) || input.slice(2).includes(":")))) {
    throw badRequest("invalid_path", "Give the full local path of a media file without parent references.");
  }
  const ext = extname(input).toLowerCase();
  if (!VIDEO_EXTENSIONS.has(ext) && !otherMedia.has(ext)) {
    throw badRequest("invalid_media", "Choose an audio, video or image file.");
  }
  return normalize(input);
}

// The same file can be stored as a private library copy. Use the importer's persistent retry key
// so a repeat call or a simultaneous request in another engine gets the same media item.
async function fileIdentity(path: string) {
  const canonical = await realpath(path).catch(() => undefined);
  if (!canonical) throw badRequest("path_not_found", "Scarlet could not open the requested file. Check its location and permissions.");
  if (relative(path, canonical) !== "") throw forbidden("Choose the original file directly. Links and redirected folders cannot grant access.");
  const info = await stat(canonical).catch(() => undefined);
  if (!info?.isFile()) throw badRequest("invalid_media", "Choose a regular media file.");
  const key = createHash("sha256").update(JSON.stringify([canonical, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs])).digest("hex");
  const importId = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-a${key.slice(17, 20)}-${key.slice(20, 32)}`;
  return { importId, info };
}

export function mediaImportAccessRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const pending = new Map<string, { prompt: Prompt; finish: (answer: Decision) => void }>();
  const changed = () => ctx.bus.publish({ type: "media_import_access.updated" });
  const editor: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can manage folder access.");
    await next();
  };

  function ask(projectId: string, projectName: string, path: string, signal: AbortSignal, relink?: string) {
    if (pending.size >= 12) throw new HttpError(429, "too_many_requests", "Wait for the editor to review the pending imports.");
    const id = randomUUID();
    const prompt = { id, projectId, projectName, folder: dirname(path), files: [basename(path)], relink, expiresAt: Date.now() + 45_000 };
    return new Promise<Decision>(resolve => {
      const cancel = () => finish("deny");
      const timer = setTimeout(cancel, 45_000);
      function finish(answer: Decision) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(Date.now() < prompt.expiresAt ? answer : "deny");
        changed();
      }
      pending.set(id, { prompt, finish });
      if (signal.aborted) return cancel();
      signal.addEventListener("abort", cancel, { once: true });
      changed();
    });
  }

  r.get("/media-import-access", editor, c => {
    const grants = ctx.db.prepare(`SELECT g.id, g.project_id AS projectId, p.name AS projectName, g.folder
      FROM media_import_grants g JOIN projects p ON p.id = g.project_id ORDER BY p.name, g.folder`).all();
    return c.json({ pending: Array.from(pending.values(), entry => entry.prompt), grants });
  });

  r.post("/media-import-access/requests/:id", editor, async c => {
    const body = await jsonBody(c, decision);
    const entry = pending.get(c.req.param("id"));
    if (!entry) throw notFound("import request");
    entry.finish(body.decision);
    return c.json({ ok: true });
  });

  r.delete("/media-import-access/grants/:id", editor, c => {
    ctx.db.prepare("DELETE FROM media_import_grants WHERE id = ?").run(c.req.param("id"));
    changed();
    return c.json({ ok: true });
  });

  async function authorize(project: { id: string; name: string }, path: string, request: Request, relink?: string) {
    const folder = dirname(path);
    const signal = AbortSignal.any([request.signal, ctx.projectSignal(project.id), ctx.shutdown]);
    const grant = () => (ctx.db.prepare("SELECT id FROM media_import_grants WHERE project_id = ? AND folder = ?")
      .get(project.id, folder) as { id: string } | undefined)?.id;
    let permission = grant();
    const answer = permission ? "folder" : await ask(project.id, project.name, path, signal, relink);
    if (answer === "deny" || signal.aborted) throw forbidden("Import not approved. Ask the editor to allow the file or its folder in Scarlet and retry.");
    // No disk probes before consent. Validate every file, including repeats, before returning a cached result.
    const { importId, info } = await fileIdentity(path);
    if (answer === "folder" && !permission && !signal.aborted) {
      requireProjectHeader(ctx, project.id);
      ctx.db.prepare("INSERT OR IGNORE INTO media_import_grants(id, project_id, folder) VALUES (?, ?, ?)").run(randomUUID(), project.id, folder);
      permission = grant();
      changed();
    }
    const check = () => {
      if (signal.aborted) throw new HttpError(408, "import_cancelled", "The import was cancelled.");
      if (answer === "folder" && (!permission || grant() !== permission)) throw forbidden("Folder access revoked.");
    };
    check();
    const verify = async (linkedPath?: string) => {
      if ((linkedPath && relative(path, linkedPath) !== "") || (await fileIdentity(path)).importId !== importId) {
        throw forbidden("The file changed during import. Check the original and try again.");
      }
      check();
    };
    return { importId, info, verify, check };
  }

  r.put("/projects/:id/media/:mediaId/relink", async c => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    requireProjectLocalPauseTarget(ctx, requestAttempt(c.req.raw), project.id);
    const { path } = await jsonBody(c, z.object({ path: z.string().min(1) }));
    const id = c.req.param("mediaId");
    const access = c.var.standalone ? await authorize(project, localPath(path), c.req.raw, requireMedia(ctx, id, project.id).name) : undefined;
    const media = await relinkMedia(ctx, project.id, id, path, c.var.user, access?.verify);
    return c.json({ media });
  });

  r.post("/projects/:id/media/import-local", async c => {
    if (fromLinkedComputer() || requestAttempt(c.req.raw)) throw forbidden("Only a local external client can request a file import.");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const path = localPath((await jsonBody(c, z.object({ path: z.string().min(1).max(32767) }).strict())).path);
    const { importId, info, verify, check } = await authorize(project, path, c.req.raw);
    const imports = activeImportMap(ctx);
    const key = JSON.stringify([project.id, importId]);
    // A timed-out caller can still be unwinding its copy when a retry arrives.
    for (let prior = imports.get(key); prior; prior = imports.get(key)) {
      try {
        const media = await prior;
        check();
        return c.json({ media, deduplicatedFrom: media.id });
      } catch (error) {
        check();
        if (!(error instanceof HttpError) || error.code !== "import_cancelled") throw error;
      }
    }
    const existing = ctx.repos.projects.importedMedia(project.id, importId) ??
      ctx.repos.projects.listMedia(project.id).find(m => m.storage === "linked" && m.path === path && m.status !== "failed" &&
        m.fingerprintStamp && sameStamp(m.fingerprintStamp, info));
    if (existing) return c.json({ media: existing, deduplicatedFrom: existing.id });
    const importing = (async () => {
      const transcription = await importTranscriptionPolicy(ctx);
      await verify();
      return ingestMedia(ctx, project, { type: "path", path, importId, verify }, {
        transcription, checkAttempt: check, hideSourcePath: true, uploadedBy: c.var.user.id,
        by: { by: "agent", name: "External agent", createdAt: now() },
      });
    })();
    imports.set(key, importing);
    try {
      return c.json({ media: await importing }, 201);
    } finally {
      if (imports.get(key) === importing) imports.delete(key);
    }
  });
  return r;
}
