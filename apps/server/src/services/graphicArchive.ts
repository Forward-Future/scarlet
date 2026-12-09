import { lstat, readdir } from "node:fs/promises";
import { openSeekableGraphic, packedGraphicPath, restoreGraphicFile, seekableGraphicsSupported } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { freeDiskBytes, outOfDiskError } from "./diskSpace.js";
import { invalidateProjectSize } from "./projectSize.js";
import { checkedProjectDir, CRITICAL_DISK_BYTES } from "./storage.js";

const HOUR = 3_600_000;
const initialized = new WeakSet<Ctx>();
const unavailable = new WeakSet<Ctx>();
const renewed = new WeakMap<Ctx, Map<string, number>>();

function prepare(ctx: Ctx) {
  if (initialized.has(ctx)) return;
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS graphic_activity (
    project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, keep_until INTEGER NOT NULL)`);
  initialized.add(ctx);
}

/** A project can be open in another copy of Scarlet. Heartbeats renew the hold without touching edit times. */
export function keepGraphicsReady(ctx: Ctx, project: string) {
  const now = Date.now();
  let last = renewed.get(ctx);
  if (last && (last.get(project) ?? 0) > now - HOUR / 4) return;
  try {
    prepare(ctx);
    ctx.db.prepare(`INSERT INTO graphic_activity(project, keep_until)
      SELECT id, ? FROM projects WHERE id=? ON CONFLICT(project) DO UPDATE SET keep_until=excluded.keep_until`)
      .run(now + HOUR, project);
  } catch {
    // A busy or read-only library must still open. Don't pack anything here if the hold could not be recorded.
    unavailable.add(ctx);
    return;
  }
  if (!last) renewed.set(ctx, last = new Map());
  last.set(project, now);
}

export function graphicsAreCold(ctx: Ctx, project: string) {
  if (unavailable.has(ctx)) return false;
  prepare(ctx);
  // Other editors can continue to refer to the original paths in an exported timeline indefinitely.
  return !!ctx.db.prepare(`SELECT 1 FROM projects WHERE id=? AND updated_at < ?
    AND NOT EXISTS (SELECT 1 FROM graphic_activity WHERE project=? AND keep_until>=?)
    AND NOT EXISTS (SELECT 1 FROM activity WHERE project_id=? AND type='export.completed'
      AND json_extract(json, '$.data.format')='otio')`)
    .get(project, new Date(Date.now() - HOUR).toISOString(), project, Date.now(), project);
}

/** Prepare only files that really are packed. The working set goes back to direct, seekable movie files. */
async function warm(ctx: Ctx, id: string, assets: MediaAsset[], required: boolean) {
  checkedProjectDir(ctx, id);
  const root = ctx.paths.media(id);
  const names = new Set(await readdir(root).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  }));
  for (const asset of assets) {
    if (!names.has(asset.path + ".zst") || names.has(asset.path)) continue;
    const archive = packedGraphicPath(root, asset);
    if (!archive) continue;
    ctx.shutdown.throwIfAborted();
    try {
      const handle = await openSeekableGraphic(archive);
      const size = handle.size;
      await handle.close();
      const space = await freeDiskBytes(root);
      if (space !== undefined && space < size + (required ? 0 : CRITICAL_DISK_BYTES)) {
        if (required) throw outOfDiskError("prepare the original graphics");
        return;
      }
      if (!await restoreGraphicFile(root, asset, ctx.shutdown)) throw new Error("The stored graphic is unavailable.");
      invalidateProjectSize(ctx, id);
    } catch (error) {
      // Another process may have retired the archive since the directory listing.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" &&
          (await lstat(archive.slice(0, -4)).catch(() => undefined))?.isFile()) continue;
      if (required) throw error;
      // A damaged or unavailable graphic must not prevent opening the rest of the edit.
      if (!ctx.shutdown.aborted) ctx.log("[storage] skipped a graphic while preparing the project");
    }
  }
}

/** Moves and external timelines need the original files, even for old versions and offline readers. */
export async function warmProjectGraphics(ctx: Ctx, id: string, assets?: readonly MediaAsset[]) {
  keepGraphicsReady(ctx, id);
  const media = (assets ?? ctx.repos.projects.listMedia(id)).filter(asset => asset.kind === "graphic");
  if (media.length) await warm(ctx, id, media, true);
}

const opening = new WeakMap<Ctx, Set<string>>();

/** Start as soon as the workspace opens, without blocking its response or expanding unrelated history. */
export function prepareWorkspaceGraphics(ctx: Ctx, id: string, media: MediaAsset[], timeline: string) {
  if (!seekableGraphicsSupported() || !media.some(m => m.graphic)) return;
  keepGraphicsReady(ctx, id);
  let active = opening.get(ctx);
  if (!active) opening.set(ctx, active = new Set());
  if (active.has(id)) return;
  // Walk the already serialized edit once, keeping first-use order without parsing a large timeline again.
  const graphics = new Map(media.filter(asset => asset.graphic).map(asset => [asset.id, asset]));
  const current: MediaAsset[] = [];
  for (const [, key] of timeline.matchAll(/"mediaId"\s*:\s*"(med_[a-zA-Z0-9]+)"/g)) {
    const asset = graphics.get(key!);
    if (asset) { current.push(asset); graphics.delete(asset.id); }
  }
  if (!current.length) return;
  active.add(id);
  void ctx.track(warm(ctx, id, current, false)
    .catch(() => { if (!ctx.shutdown.aborted) ctx.log("[storage] could not prepare all graphics yet"); })
    .finally(() => active.delete(id)));
}
