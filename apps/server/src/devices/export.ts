import { constants, existsSync, type BigIntStats } from "node:fs";
import { copyFile, link, lstat, mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileInDirectoryAsync } from "@scarlet/render";
import type { Render } from "@scarlet/shared";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { HttpError, notFound } from "../errors.js";
import { serveOpenVideo } from "../files.js";
import { isOutOfDiskError } from "../services/diskSpace.js";
import { Id } from "./files.js";

type Saved = { path: string; downloadId?: string };
const savingHostExports = new WeakMap<Ctx, Map<string, Promise<Saved>>>();
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function defaultMoviesDir(ctx: Ctx): string {
  const env = ctx.options.env ?? process.env;
  if (env.SCARLET_EXPORTS_DIR) return env.SCARLET_EXPORTS_DIR;
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, process.platform === "darwin" ? "Movies" : "Videos");
}

function hostExportMap(ctx: Ctx): Map<string, Promise<Saved>> {
  let map = savingHostExports.get(ctx);
  if (!map) {
    map = new Map();
    savingHostExports.set(ctx, map);
  }
  return map;
}

function stamp(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

function savedExport(ctx: Ctx, peer: string, owner: string) {
  return ctx.db.prepare(`SELECT e.render_id, e.name, e.stamp FROM linked_saved_exports e
    JOIN projects p ON p.id = e.project_id WHERE e.peer = ? AND e.owner = ? AND p.deleted_at IS NULL`)
    .get(peer, owner) as { render_id: string; name: string; stamp: string } | undefined;
}

/** Only the computer that requested this export may read the original published file. */
export async function downloadHostExport(ctx: Ctx, peer: string, owner: string, req: Request): Promise<Response> {
  const saved = savedExport(ctx, peer, owner);
  if (!saved || !/^[^/\\:]+\.mp4$/i.test(saved.name)) throw notFound("Exported video");
  const path = join(defaultMoviesDir(ctx), "Scarlet Exports", saved.name);
  let file: FileHandle | undefined;
  try {
    if (!(await lstat(path)).isFile()) throw notFound("Exported video");
    file = await open(path, readFlags);
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || stamp(info) !== saved.stamp) throw notFound("Exported video");
    return serveOpenVideo(req, file, Number(info.size));
  } catch {
    await file?.close().catch(() => {});
    throw notFound("Exported video");
  }
}

export async function saveOnDevice(ctx: Ctx, peer: string, input: unknown, movies = defaultMoviesDir(ctx)): Promise<Saved> {
  const body = z.object({ renderId: Id, owner: z.string().uuid() }).parse(input);
  // Different computers (or two exports) may share one cached render. Each gets its own saved copy.
  const key = JSON.stringify([peer, body.owner, body.renderId]);
  const inflight = hostExportMap(ctx).get(key);
  if (inflight) return inflight;
  const folder = join(movies, "Scarlet Exports");
  const saved = savedExport(ctx, peer, body.owner);
  if (saved) {
    if (saved.render_id !== body.renderId) throw notFound("Finished device export");
    const path = join(folder, saved.name);
    const info = await lstat(path, { bigint: true }).catch(() => undefined);
    if (!info?.isFile() || stamp(info) !== saved.stamp) throw notFound("Exported video");
    return { path, downloadId: body.owner };
  }
  const render = ctx.repos.renders.get(body.renderId);
  if (!render || render.state !== "done" || !render.path || render.export?.owner !== body.owner
      || render.export.deviceId !== peer || !render.export.onHost) throw notFound("Finished device export");
  // Older hosts recorded the path without the file's identity. Never grant new access based on that alone.
  if (render.export.savedPath && existsSync(render.export.savedPath)) {
    return { path: render.export.savedPath };
  }
  const job = (async () => {
    const source = await fileInDirectoryAsync(ctx.paths.renders(render.projectId), render.path!);
    if (!source) throw notFound("Rendered video");
    await mkdir(folder, { recursive: true });
    const name = basename(render.export!.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 160).replace(/\.mp4$/i, "") || "Scarlet";
    const partial = join(folder, "." + randomUUID() + ".partial");
    let staged = false;
    try {
      await copyFile(source, partial, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      staged = true;
      const original = await lstat(partial, { bigint: true });
      if (!original.isFile() || original.nlink !== 1n) throw notFound("Exported video");
      for (let n = 1; ; n++) {
        const path = join(folder, name + (n === 1 ? "" : " (" + n + ")") + ".mp4");
        try {
          await link(partial, path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          continue;
        }
        // Removing the staging link changes ctime. Check the original file survived publication first.
        await unlink(partial);
        staged = false;
        const info = await lstat(path, { bigint: true });
        if (!info.isFile() || info.nlink !== 1n || info.dev !== original.dev || info.ino !== original.ino ||
            info.size !== original.size || info.mtimeNs !== original.mtimeNs) throw notFound("Exported video");
        ctx.db.transaction(() => {
          ctx.db.prepare(`INSERT INTO linked_saved_exports(peer, owner, project_id, render_id, name, stamp)
            VALUES (?, ?, ?, ?, ?, ?)`).run(peer, body.owner, render.projectId, render.id, basename(path), stamp(info));
          const current = ctx.repos.renders.get(render.id);
          if (current?.export?.owner === body.owner && current.export.deviceId === peer) {
            ctx.repos.renders.put({ ...current, export: { ...current.export, savedPath: path } });
          }
        }, "immediate")();
        return { path, downloadId: body.owner };
      }
    } finally {
      if (staged) await unlink(partial).catch(() => {});
    }
  })().catch(error => {
    // File operations include private paths in their errors. Only send guidance across the link.
    if (error instanceof HttpError) throw error;
    if (isOutOfDiskError(error)) throw new HttpError(507, "insufficient_space",
      "There isn’t enough free disk space on the project computer. Free up space there and try again.");
    throw new HttpError(500, "export_save_failed",
      "Couldn’t save the video. Check the Scarlet Exports folder on the project computer and try again.");
  }).finally(() => {
    hostExportMap(ctx).delete(key);
  });
  hostExportMap(ctx).set(key, job);
  return job;
}

export function autoSaveHostRender(ctx: Ctx, render: Render | null | undefined): void {
  if (!render || render.state !== "done" || !render.path || !render.export?.onHost || !render.export.deviceId || render.export.savedPath) return;
  const { id, projectId } = render;
  const { deviceId, owner } = render.export;
  void ctx.track(
    saveOnDevice(ctx, deviceId, { renderId: id, owner }).then(
      () => { ctx.log(`[export] auto-saved host export ${id}`); },
      error => { if (!ctx.shutdown.aborted) ctx.log(`[export] auto-saving host export ${id} failed: ${error instanceof HttpError ? error.code : "unknown"}`); },
    ),
    projectId,
  );
}

/**
 * Reconcile any completed `onHost` exports that were not yet saved on the host computer at startup
 * (for example if the host restarted or the requesting laptop disconnected before saving finished).
 * Live completions are dispatched directly by `RenderQueue.finish()` without adding a bus listener.
 */
export function wireHostExportCompletion(ctx: Ctx): void {
  // Private to this host. Releasing the render or clearing its cache leaves the saved video available.
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS linked_saved_exports (
    peer TEXT NOT NULL, owner TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    render_id TEXT NOT NULL, name TEXT NOT NULL, stamp TEXT NOT NULL, PRIMARY KEY(peer, owner)
  ) WITHOUT ROWID`);
  // Every export names its owner. Saying so finds them by index, without reading each finished preview as Scarlet starts.
  for (const render of ctx.repos.renders.select(
    `state = 'done' AND json_extract(json, '$.export.owner') IS NOT NULL
      AND json_extract(json, '$.export.onHost') = 1 AND json_extract(json, '$.export.savedPath') IS NULL`,
  )) {
    autoSaveHostRender(ctx, render);
  }
}

