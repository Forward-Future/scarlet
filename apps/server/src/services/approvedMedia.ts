import { relative } from "node:path";
import type { Project, Provenance } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { forbidden, HttpError } from "../errors.js";
import { sameStamp } from "../util.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { activeImportMap, ingestMedia } from "./ingest.js";
import { fileIdentity } from "./requestedMedia.js";

/** All approved local imports check the same file and permission again before the library write. */
export function checkedFile(path: string, identity: Awaited<ReturnType<typeof fileIdentity>>, check: () => void) {
  check();
  const verify = async (linkedPath?: string) => {
    check();
    if ((linkedPath && relative(path, linkedPath) !== "") || (await fileIdentity(path)).importId !== identity.importId) {
      throw forbidden("The file changed during import. Check the original and try again.");
    }
    check();
  };
  return { ...identity, path, verify, check };
}

export async function importApprovedMedia(ctx: Ctx, project: Pick<Project, "id">, file: ReturnType<typeof checkedFile>, uploadedBy: string, by: Provenance, signal?: AbortSignal) {
  const { path, importId, info, verify, check } = file;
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
  const existing = ctx.repos.projects.importedMedia(project.id, importId) ??
    ctx.repos.projects.listMedia(project.id).find(m => m.storage === "linked" && m.path === path && m.status !== "failed" &&
      m.fingerprintStamp && sameStamp(m.fingerprintStamp, info));
  if (existing) return { media: existing, deduplicatedFrom: existing.id };
  const importing = (async () => {
    const transcription = await importTranscriptionPolicy(ctx);
    await verify();
    return ingestMedia(ctx, project, { type: "path", path, importId, verify, signal }, {
      transcription, checkAttempt: check, hideSourcePath: true, uploadedBy, by,
    });
  })();
  imports.set(key, importing);
  try {
    return { media: await importing, deduplicatedFrom: undefined };
  } finally {
    if (imports.get(key) === importing) imports.delete(key);
  }
}
