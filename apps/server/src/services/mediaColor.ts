import { COLOR_READ, mediaFilePath } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";

// The revision (`COLOR_READ`) that read what a kind of footage can be missing: ordinary footage its camera's own
// metadata, HLG the phone that recorded it. A Log curve is read again since titles stopped counting as one.
const CAMERA_READ = 2, PHONE_READ = 3;

function unread(color: MediaAsset["color"]): boolean {
  const read = color?.read ?? 0;
  if (color?.log) return read < COLOR_READ;
  if (color?.hdr === "hlg") return read < PHONE_READ;
  return !color?.hdr && read < CAMERA_READ;
}

/** Whether an export of this project is waiting or under way. It stops when its footage changes under it, so what older imports miss is read after it. */
export const isExporting = (ctx: Ctx, projectId: string): boolean => !!ctx.db.prepare(`SELECT 1 FROM renders WHERE project_id = ?
  AND state IN ('queued', 'running') AND (kind = 'export' OR (kind = 'full' AND json_extract(json, '$.quality') = 'delivery'))`).get(projectId);

/** Check older imports one at a time. Trashed and paused projects wait until they come back. */
export async function readMissingColors(ctx: Ctx, projectId?: string) {
  const missing = ctx.db.prepare(`SELECT m.id FROM media m JOIN projects p ON p.id = m.project_id
    WHERE (m.status = 'ready' OR m.status IS NULL) AND p.deleted_at IS NULL AND NOT p.media_paused AND (? IS NULL OR p.id = ?)
      AND json_extract(m.json, '$.kind') = 'video'
      AND COALESCE(json_extract(m.json, '$.color.read'), 0) < CASE WHEN json_extract(m.json, '$.color.log') IS NOT NULL THEN ?
        WHEN json_extract(m.json, '$.color.hdr') = 'hlg' THEN ? WHEN json_extract(m.json, '$.color.hdr') IS NULL THEN ? ELSE 0 END
    ORDER BY m.created_at`)
    .all(projectId ?? null, projectId ?? null, COLOR_READ, PHONE_READ, CAMERA_READ) as Array<{ id: string }>;
  // One put off for an export is read at the next launch.
  const readable = (media: { projectId: string; color?: MediaAsset["color"] }) => unread(media.color) && !(media.color?.log && isExporting(ctx, media.projectId));
  for (const { id } of missing) {
    if (ctx.shutdown.aborted) return;
    const media = ctx.repos.projects.getMedia(id);
    if (!media || media.kind !== "video" || !readable(media)) continue;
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
      if (!current || !readable(current)) return;
      const { projectId: owner, status, error, ...asset } = current;
      const saved = ctx.repos.projects.putMedia(owner, { ...asset, color: { ...color, read: COLOR_READ } }, status ?? "ready", error);
      ctx.bus.publish({ type: "media.updated", projectId: owner, media: saved });
    })();
    if ((color.hdr || color.log) && (color.hdr !== media.color?.hdr || color.log !== media.color?.log)) {
      ctx.log(`[media] ${media.id} is ${[color.hdr?.toUpperCase(), color.log, color.gamut].filter(Boolean).join(", ")}`);
    }
  }
}
