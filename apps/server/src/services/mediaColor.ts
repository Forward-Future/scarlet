import { COLOR_READ, mediaFilePath, STORED_COLORS_READ } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { errorMessage } from "../util.js";

// The revision that read what a kind of footage can be missing: HLG the phone that recorded it, ordinary footage how it
// is stored (`STORED_COLORS_READ`). A Log curve is read again since titles stopped counting as one.
const PHONE_READ = 6;
const LOG_READ = 5;

function unread(color: MediaAsset["color"]): boolean {
  const read = color?.read ?? 0;
  if (color?.log) return read < LOG_READ;
  if (color?.hdr === "hlg") return read < PHONE_READ;
  return !color?.hdr && read < STORED_COLORS_READ;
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
    .all(projectId ?? null, projectId ?? null, LOG_READ, PHONE_READ, STORED_COLORS_READ) as Array<{ id: string }>;
  for (const { id } of missing) {
    if (ctx.shutdown.aborted) return;
    await read(ctx, id, true);
  }
}

/** The recordings whose colors an earlier version read, or didn't: they can say more once they're read again. */
export const unreadColors = (media: readonly MediaAsset[]) => media.filter(asset => asset.kind === "video" && unread(asset.color));

/** Read them ahead of the rest, for an export. One that can't be read is tried once: the export says what is wrong with it. */
export async function readColorsOf(ctx: Ctx, media: readonly MediaAsset[]) {
  for (const { id } of unreadColors(media)) await read(ctx, id);
}

const reading = new WeakMap<Ctx, Map<string, Promise<void>>>();

function read(ctx: Ctx, id: string, again = false): Promise<void> {
  let all = reading.get(ctx);
  if (!all) reading.set(ctx, all = new Map());
  const before = again ? undefined : all.get(id);
  if (before) return before;
  const now = readColor(ctx, id);
  all.set(id, now);
  return now;
}

async function readColor(ctx: Ctx, id: string) {
  const media = ctx.repos.projects.getMedia(id);
  if (!media || media.kind !== "video" || !unread(media.color)) return;
  let color;
  try { ({ color } = await ctx.render.probeMedia(mediaFilePath(ctx.paths.media(media.projectId), media), ctx.shutdown)); }
  catch (error) {
    if (!ctx.shutdown.aborted) ctx.log(`[media] colour of ${media.id} unread: ${errorMessage(error)}`);
    return;
  }
  // An adapter that doesn't read colour records nothing.
  if (!color) return;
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
