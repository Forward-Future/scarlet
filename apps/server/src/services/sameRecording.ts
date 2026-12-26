/**
 * What was measured of a recording in one project, used for the same recording in another. Each measurement kept beside
 * a waveform is named by the recording's fingerprint and the version and settings of what read it, so the same file in
 * a second project would be read to the same answer again. Only projects in the library now are looked at, not ones in
 * the trash, and nothing is kept for later: the second project gets a file of its own, or reads the recording as ever.
 */
import { extname } from "node:path";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { clip, logId } from "../logText.js";
import { errorMessage } from "../util.js";
import { previewIdentity } from "./previewPictures.js";

type ProjectMedia = MediaAsset & { projectId: string };

/** Everything a reading takes from the recording's record rather than its bytes. What the editor may have set there differs by project. */
const asRead = ({ kind, path, duration, fps, width, height, hasAudio, hasAlpha, audioTrack, audioStreams, voiceRoles, color }: MediaAsset) =>
  JSON.stringify([kind, extname(path).toLowerCase(), duration, fps, width, height, hasAudio, hasAlpha, audioTrack, audioStreams?.length, voiceRoles,
    color && { ...color, read: undefined }]);

/** Unset when the file has changed since its fingerprint was taken: what is measured now is of other bytes. */
const verified = async (ctx: Ctx, media: ProjectMedia) => (await previewIdentity(ctx.paths.media(media.projectId), media)).shared;

/** What `take` finds for the same recording in another project. Undefined when none has it, or anything about it is in doubt. */
export async function fromSameRecording<T>(ctx: Ctx, media: ProjectMedia, what: string, take: (other: ProjectMedia) => Promise<T | undefined>): Promise<T | undefined> {
  if (!media.hash || !media.fingerprintStamp) return;
  try {
    const others = ctx.db.indexed(`SELECT m.id FROM media m INDEXED BY media_by_hash JOIN projects p ON p.id = m.project_id
      WHERE json_extract(m.json, '$.hash') = ? AND m.project_id <> ? AND m.status = 'ready' AND m.removed_at IS NULL AND p.deleted_at IS NULL
      LIMIT 8`, stmt => stmt.all(media.hash!, media.projectId)) as { id: string }[];
    if (!others.length) return;
    const own = await verified(ctx, media);
    if (!own) return;
    for (const { id } of others) {
      const other = ctx.repos.projects.getMedia(id);
      if (!other || asRead(other) !== asRead(media) || await verified(ctx, other) !== own) continue;
      const found = await take(other).catch(() => undefined);
      // Deleted meanwhile: nothing of it is carried on.
      if (found === undefined || !ctx.db.prepare(`SELECT 1 FROM media m JOIN projects p ON p.id = m.project_id
        WHERE m.id = ? AND m.removed_at IS NULL AND p.deleted_at IS NULL`).get(id)) continue;
      ctx.log(`[media] reading_reused what=${what} media=${logId(media.id)} project=${logId(media.projectId)} from=${logId(other.projectId)}`);
      return found;
    }
  } catch (error) {
    ctx.log(`[media] ${logId(media.id)}: couldn’t look for its ${what} in another project: ${clip(errorMessage(error))}`);
  }
}

/**
 * Whether a picture reading's name says all that its pictures went through. A Log or PQ picture is turned into ordinary
 * color first, and the readings' names don't say how, so an earlier version's could be of a different picture.
 */
export const namesItsPictures = ({ color }: MediaAsset) => !color?.log && color?.hdr !== "pq";
