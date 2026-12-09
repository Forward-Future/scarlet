import { COLOR_READ, mediaFilePath } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";

/**
 * Read the colour of videos imported before Scarlet read it (`MediaAsset.color`), or before it read the camera's own
 * metadata (`color.read`), or before it read an HLG file's phone maker, one file at a time. An HDR file's previews and
 * cached sections are then made again tone-mapped, a camera Log file's converted, and the model is told what the file
 * declares. A file read records
 * `{ read }` for ordinary SDR, so this reads each file once per way of reading. Projects in the Trash or with media
 * processing paused wait until they come back.
 */
/** Not read yet, or read the older way and found neither HDR nor Log then, or HLG, whose phone maker wasn't read. */
function unread(color: MediaAsset["color"]): boolean {
  return !color || ((color.read ?? 0) < COLOR_READ && ((!color.hdr && !color.log) || color.hdr === "hlg"));
}

export async function readMissingColors(ctx: Ctx, projectId?: string) {
  const missing = ctx.db.prepare(`SELECT m.id FROM media m JOIN projects p ON p.id = m.project_id
    WHERE (m.status = 'ready' OR m.status IS NULL) AND p.deleted_at IS NULL AND NOT p.media_paused AND (? IS NULL OR p.id = ?)
      AND json_extract(m.json, '$.kind') = 'video'
      AND (json_extract(m.json, '$.color') IS NULL OR (COALESCE(json_extract(m.json, '$.color.read'), 0) < ?
        AND ((json_extract(m.json, '$.color.hdr') IS NULL AND json_extract(m.json, '$.color.log') IS NULL)
          OR json_extract(m.json, '$.color.hdr') = 'hlg'))) ORDER BY m.created_at`)
    .all(projectId ?? null, projectId ?? null, COLOR_READ) as Array<{ id: string }>;
  for (const { id } of missing) {
    if (ctx.shutdown.aborted) return;
    const media = ctx.repos.projects.getMedia(id);
    if (!media || media.kind !== "video" || !unread(media.color)) continue;
    let color;
    try { ({ color } = await ctx.render.probeMedia(mediaFilePath(ctx.paths.media(media.projectId), media), ctx.shutdown)); }
    catch (error) {
      if (ctx.shutdown.aborted) return;
      ctx.log(`[media] colour of ${media.id} unread: ${errorMessage(error)}`);
      continue;
    }
    // An adapter that doesn't read colour records nothing.
    if (!color) continue;
    ctx.db.transaction(() => {
      const current = ctx.repos.projects.getMedia(id);
      if (!current || !unread(current.color)) return;
      const { projectId: owner, status, error, ...asset } = current;
      const saved = ctx.repos.projects.putMedia(owner, { ...asset, color: { ...color, read: COLOR_READ } }, status ?? "ready", error);
      ctx.bus.publish({ type: "media.updated", projectId: owner, media: saved });
    })();
    if ((color.hdr || color.log) && (color.hdr !== media.color?.hdr || color.log !== media.color?.log)) {
      ctx.log(`[media] ${media.id} is ${[color.hdr?.toUpperCase(), color.log, color.gamut].filter(Boolean).join(", ")}`);
    }
  }
}
