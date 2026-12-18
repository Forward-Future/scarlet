import { COLOR_READ, mediaFilePath } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";

// Revision 3 identified the phone of an HLG file. Revision 4 changed only what an ordinary recording says.
const PHONE_READ = 3;

function unread(color: MediaAsset["color"]): boolean {
  const read = color?.read ?? 0;
  if (color?.hdr === "hlg") return read < PHONE_READ;
  return !color?.hdr && !color?.log && read < COLOR_READ;
}

/** Check older imports one at a time. Trashed and paused projects wait until they come back. */
export async function readMissingColors(ctx: Ctx, projectId?: string) {
  const missing = ctx.db.prepare(`SELECT m.id FROM media m JOIN projects p ON p.id = m.project_id
    WHERE (m.status = 'ready' OR m.status IS NULL) AND p.deleted_at IS NULL AND NOT p.media_paused AND (? IS NULL OR p.id = ?)
      AND json_extract(m.json, '$.kind') = 'video'
      AND ((json_extract(m.json, '$.color.hdr') = 'hlg' AND COALESCE(json_extract(m.json, '$.color.read'), 0) < ?)
        OR (json_extract(m.json, '$.color.hdr') IS NULL AND json_extract(m.json, '$.color.log') IS NULL
          AND COALESCE(json_extract(m.json, '$.color.read'), 0) < ?)) ORDER BY m.created_at`)
    .all(projectId ?? null, projectId ?? null, PHONE_READ, COLOR_READ) as Array<{ id: string }>;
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
