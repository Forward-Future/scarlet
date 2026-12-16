import { createHmac, randomUUID } from "node:crypto";
import { extname } from "node:path";
import type { ImmichItem, User } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { conflict, HttpError } from "../errors.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { sameStamp, type FileStamp } from "../util.js";
import type { ImmichVideo } from "./immichClient.js";
import { resolveImmichOriginal, type ImmichFolder } from "./immichOriginal.js";
import { boundedVideoAccess } from "./videoFolderAccess.js";
import { ingestMedia } from "./ingest.js";
import { fileImportId, isLocalMediaName } from "./requestedMedia.js";

type Choice = { video: ImmichVideo; importId: string; path: string; stamp: FileStamp };
export type ImmichSnapshot = { id: string; choices: Map<string, Choice> };
const unavailable = (reason: string) => ({ status: "unavailable" as const, reason });
const changed = "The original changed. Check the linked file in Media.";

// Read the project once per album. At import check only this choice, including under ingest's write lock.
function priorLinks(ctx: Ctx, projectId: string, choice?: Choice) {
  type Link = { status: string; removed_at: string | null; path: string; stamp: string | null; importId: string | null };
  const rows = ctx.db.prepare(`SELECT status, removed_at, json_extract(json, '$.path') AS path,
    json_extract(json, '$.importId') AS importId, json_extract(json, '$.fingerprintStamp') AS stamp
    FROM media WHERE project_id = ? AND json_extract(json, '$.storage') = 'linked'
    AND (? IS NULL OR importId = ? OR path = ?) ORDER BY removed_at IS NULL`)
    .all(projectId, choice?.importId ?? null, choice?.importId ?? null, choice?.path ?? null) as Link[];
  const bySource = new Map<string, Link>();
  const byPath = new Map<string, Link>();
  for (const row of rows) {
    if (row.importId) bySource.set(row.importId, row);
    byPath.set(row.path, row);
  }
  return (item: Choice) => {
    const prior = bySource.get(item.importId) ?? byPath.get(item.path);
    if (!prior) return;
    if (prior.removed_at) return unavailable("Restore this file in Removed files first.");
    if (prior.status === "failed" || prior.path !== item.path || !prior.stamp || !sameStamp(JSON.parse(prior.stamp), item.stamp)) {
      return unavailable(changed);
    }
    return { status: "existing" as const };
  };
}

export async function reviewImmichAlbum(ctx: Ctx, projectId: string | undefined, folder: ImmichFolder | undefined, origin: string, nonce: string, clips: ImmichVideo[], signal: AbortSignal) {
  const snapshot: ImmichSnapshot = { id: randomUUID(), choices: new Map() };
  const videos: ImmichItem[] = [];
  const existing = projectId ? priorLinks(ctx, projectId) : undefined;
  let timedOut = false;
  for (const video of clips) {
    signal.throwIfAborted();
    const { id, name, capturedAt, duration, durationMs, width, height, size, favorite, fps } = video;
    const metadata = { id, name, capturedAt, duration, durationMs, size, width, height, favorite, fps, playable: true };
    if (!folder) {
      const reason = !video.originalPath ? "Immich did not share the original path."
        : !video.checksum ? "Immich did not share a file checksum." : "No approved drive matches this original.";
      videos.push({ ...metadata, ...unavailable(reason) });
      continue;
    }
    const original = timedOut ? undefined : await boundedVideoAccess(ctx, "immich:" + snapshot.id + ":" + id,
      () => resolveImmichOriginal(folder, video), { signal, metadataOnly: true, timeoutMs: 5_000 });
    if (!original) {
      timedOut = true;
      videos.push({ ...metadata, ...unavailable("The drive isn’t responding. Refresh the album to retry.") });
      continue;
    }
    if ("reason" in original) {
      videos.push({ ...metadata, ...unavailable(original.reason) });
      continue;
    }
    // No original URL, album, server name or API key in persistent metadata.
    const importId = fileImportId(JSON.stringify(["immich", origin, id]));
    const choice = { video, importId, ...original };
    const prior = existing?.(choice);
    if (!prior) snapshot.choices.set(id, choice);
    // Preserve a selection across albums or projects only for an unchanged original.
    const revision = createHmac("sha256", nonce)
      .update(JSON.stringify([id, video.checksum, original.path, original.stamp])).digest("base64url");
    videos.push({ ...metadata, revision, size: original.stamp.size, ...(prior ?? { status: "ready" }) });
  }
  return { snapshot, videos };
}

export async function importImmichVideo(ctx: Ctx, projectId: string, folder: ImmichFolder, choice: Choice, user: User, signal: AbortSignal) {
  const existing = () => priorLinks(ctx, projectId, choice)(choice);
  const prior = existing();
  if (prior) return prior;
  const original = await resolveImmichOriginal(folder, choice.video, signal, choice.stamp);
  if ("reason" in original) return unavailable(original.reason);
  const { path, hash, verify } = original;
  if (path !== choice.path) return unavailable("The file changed. Refresh the album and select it again.");
  const name = choice.video.name;
  const useName = isLocalMediaName(name) && !/[\\/]/.test(name) && extname(name).toLowerCase() === extname(path).toLowerCase();
  try {
    await ingestMedia(ctx, { id: projectId }, {
      type: "path", linkVideoOnly: true, path, hash, verify, signal, importId: choice.importId,
    }, {
      name: useName ? name : undefined, hideSourcePath: true, uploadedBy: user.id,
      by: { by: "human", name: user.name, createdAt: now() },
      // Linking from a private archive does not grant cloud transcription consent.
      transcription: await importTranscriptionPolicy(ctx, null),
      checkAttempt() {
        signal.throwIfAborted();
        if (existing()) throw conflict("immich_repeat", "Already linked.");
      },
    });
    return { status: "added" as const };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof HttpError && error.code === "immich_repeat") return existing() ?? unavailable(changed);
    return unavailable("Couldn’t read this video. Check the original and refresh the album.");
  }
}
