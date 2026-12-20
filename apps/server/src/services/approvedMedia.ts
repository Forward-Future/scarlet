import { basename, relative } from "node:path";
import type { Project, Provenance } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { forbidden, HttpError } from "../errors.js";
import { sameStamp } from "../util.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { activeImportMap, ingestMedia } from "./ingest.js";
import { openCheckedFile } from "../headless.js";
import { fileIdentity, fileImportId } from "./requestedMedia.js";

/** All approved local imports check the same file and permission again before the library write. */
export function checkedFile(identity: Awaited<ReturnType<typeof fileIdentity>>, check: () => void) {
  check();
  const { path } = identity;
  const verify = async (linkedPath?: string) => {
    check();
    if ((linkedPath && relative(path, linkedPath) !== "") || (await fileIdentity(path)).importId !== identity.importId) {
      throw forbidden("The file changed during import. Check the original and try again.");
    }
    check();
  };
  return { ...identity, verify, check };
}

export async function importApprovedMedia(ctx: Ctx, project: Pick<Project, "id">, file: ReturnType<typeof checkedFile>, uploadedBy: string, by: Provenance, signal?: AbortSignal, folder?: string) {
  const { path, info, verify, check } = file;
  // A desktop import may link the original in place. A headless retry must always find a library copy.
  const copy = !!ctx.options.headless;
  let importId = copy ? fileImportId("headless:" + file.importId) : file.importId;
  const imports = activeImportMap(ctx);
  const key = JSON.stringify([project.id, importId]);
  // A timed-out caller can still be unwinding its copy when a retry arrives.
  for (let prior = imports.get(key); prior; prior = imports.get(key)) {
    try {
      const media = await prior;
      check();
      return { media, deduplicatedFrom: media.id };
    } catch (error) {
      check();
      if (!(error instanceof HttpError) || error.code !== "import_cancelled") throw error;
    }
  }
  let saved = ctx.repos.projects.importedMedia(project.id, importId);
  if (saved?.storage === "linked" && relative(path, saved.path) !== "") {
    // Older builds kept a watched recording's retry key after Locate moved it. Leave the
    // replacement alone and give requests for the original a stable key across engines.
    importId = fileImportId("original:" + importId);
    saved = ctx.repos.projects.importedMedia(project.id, importId);
  }
  const existing = saved ??
    (copy ? undefined : ctx.repos.projects.listMedia(project.id).find(m => m.storage === "linked" && m.path === path && m.status !== "failed" &&
      m.fingerprintStamp && sameStamp(m.fingerprintStamp, info)));
  if (existing) return { media: existing, deduplicatedFrom: existing.id };
  const importing = (async () => {
    const transcription = await importTranscriptionPolicy(ctx);
    await verify();
    const opened = copy ? await openCheckedFile(path, info, ctx.options.headless?.importDir) : undefined;
    try {
      return await ingestMedia(ctx, project, {
        type: "path",
        path: opened && "path" in opened ? opened.path : path,
        ...(opened && "copyTo" in opened && { checkedCopy: { size: opened.size, copyTo: opened.copyTo } }),
        importId, verify, signal,
      }, {
        transcription, folder, checkAttempt: check, hideSourcePath: true, uploadedBy, by,
        ...(copy && { forceLibraryCopy: true, name: basename(path) }),
      });
    } finally {
      await opened?.handle.close();
    }
  })();
  imports.set(key, importing);
  try {
    return { media: await importing, deduplicatedFrom: undefined };
  } finally {
    if (imports.get(key) === importing) imports.delete(key);
  }
}
