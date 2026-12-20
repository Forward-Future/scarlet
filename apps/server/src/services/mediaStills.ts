import { mediaFilePath } from "@scarlet/render";
import type { MediaAsset, Project } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { errorMessage } from "../util.js";
import { isExporting } from "./mediaColor.js";
import { annotateMissingAsset } from "./mediaPath.js";

const reads = new WeakMap<Ctx, Set<string>>();

/** Whether a picture's size was saved before Scarlet could read it rightly: see `MediaAsset.still`. */
export const sizeUnread = ({ still }: Pick<MediaAsset, "still">) => !still || (!!still.tiled && !still.turnRead);

/** The pictures this engine has read again, or tried to. */
function triedBy(ctx: Ctx): Set<string> {
  let tried = reads.get(ctx);
  if (!tried) reads.set(ctx, tried = new Set());
  return tried;
}

/**
 * Read once more the pictures imported before Scarlet read how a still's file keeps it (`MediaAsset.still`): a phone's
 * photo could be saved at the size of one of its tiles, or with its width and height swapped, as FFmpeg 9.1 later made
 * Scarlet do once more. A graphic Scarlet drew is neither. One this FFmpeg can't read stays as it is and is tried at the next start. The project last worked on goes
 * first, as the one likely open. Trashed and paused projects wait until they come back.
 */
export async function readMissingStills(ctx: Ctx, projectId?: string) {
  const tried = triedBy(ctx);
  const missing = ctx.db.prepare(`SELECT m.id FROM media m JOIN projects p ON p.id = m.project_id
    WHERE (m.status = 'ready' OR m.status IS NULL) AND p.deleted_at IS NULL AND NOT p.media_paused AND (? IS NULL OR p.id = ?)
      AND json_extract(m.json, '$.kind') IN ('image', 'graphic') AND json_extract(m.json, '$.graphic') IS NULL
      AND json_extract(m.json, '$.fps') IS NULL AND (json_extract(m.json, '$.still') IS NULL OR
        (json_extract(m.json, '$.still.tiled') AND json_extract(m.json, '$.still.turnRead') IS NULL)) ORDER BY p.updated_at DESC, m.created_at`)
    .all(projectId ?? null, projectId ?? null) as Array<{ id: string }>;
  for (const { id } of missing) {
    if (ctx.shutdown.aborted) return;
    const media = ctx.repos.projects.getMedia(id);
    // One whose drive is away is read when it is back (`readStillsWhenSeen`), which can take any of them meanwhile.
    if (!media || (await annotateMissingAsset(ctx, media.projectId, media)).missing || tried.has(id)) continue;
    tried.add(id);
    await readStill(ctx, id);
  }
}

/**
 * The same for a project being looked at, whose photo's drive can have been away when Scarlet started. `media` says
 * which files are still missing (`annotateMissingMedia`).
 */
export function readStillsWhenSeen(ctx: Ctx, project: Pick<Project, "id" | "mediaPaused">, media: readonly MediaWithStatus[]): void {
  const tried = triedBy(ctx);
  const ids = media.filter(m => (m.kind === "image" || m.kind === "graphic") && m.status === "ready" && sizeUnread(m) && !m.graphic &&
    m.fps === undefined && !m.missing && !tried.has(m.id)).map(m => m.id);
  if (project.mediaPaused || !ids.length) return;
  // Taken all at once, since a project is looked at again after every edit.
  for (const id of ids) tried.add(id);
  void ctx.track((async () => { for (const id of ids) await readStill(ctx, id); })().catch(error => {
    if (!ctx.shutdown.aborted) ctx.log(`[media] reading the size of earlier pictures stopped part-way: ${errorMessage(error)}`);
  }), project.id);
}

async function readStill(ctx: Ctx, id: string) {
  const media = ctx.repos.projects.getMedia(id);
  if (ctx.shutdown.aborted || !media || !sizeUnread(media)) return;
  // Once the export is over, it is read when its project is next looked at.
  const putOff = () => {
    if (!isExporting(ctx, media.projectId)) return false;
    triedBy(ctx).delete(id);
    return true;
  };
  if (putOff()) return;
  let probe;
  try { probe = await ctx.render.probeMedia(mediaFilePath(ctx.paths.media(media.projectId), media), ctx.shutdown); }
  catch (error) {
    if (!ctx.shutdown.aborted) ctx.log(`[media] size of ${media.id} unread: ${errorMessage(error)}`);
    return;
  }
  const { still, width, height } = probe;
  // An adapter that doesn't read this records nothing.
  if (!still || !width || !height) return;
  const read = ctx.db.transaction(() => {
    const current = ctx.repos.projects.getMedia(id);
    if (!current || !sizeUnread(current) || current.path !== media.path || putOff()) return false;
    const { projectId: owner, status, error, ...asset } = current;
    const saved = ctx.repos.projects.putMedia(owner, { ...asset, still, width, height }, status ?? "ready", error);
    ctx.bus.publish({ type: "media.updated", projectId: owner, media: saved });
    return true;
  })();
  if (read && (width !== media.width || height !== media.height)) ctx.log(`[media] ${media.id} is ${width}x${height}, not ${media.width}x${media.height}`);
}
