import { lstatSync, readdirSync, renameSync, statfsSync, statSync } from "node:fs";
import { lstat, readdir, rm, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import type { CacheLimitGb, StorageCacheScope, StorageDisk, StorageProject, StorageSelection, UnusedGraphicFile } from "@scarlet/shared";
import { engineIsAlive, type Ctx } from "../context.js";
import { conflict } from "../errors.js";
import { minFreeBytes } from "./diskSpace.js";
import { latestTreeMtime, sweepLeftovers, sweepOsTempLeftovers } from "./leftovers.js";
import { activeProjectUpload } from "./youtubePublish.js";

const GB = 1024 ** 3;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** Free disk space below which Settings warns the editor that the library drive is running low. */
export const LOW_DISK_BYTES = 10 * GB;
/** Default reserve for short playback requests and exports. */
export const CRITICAL_DISK_BYTES = 4 * GB;

/** Keep a larger reserve for optional full copies than for playback and exports. */
export function cacheLimits(totalBytes: number) {
  const scale = totalBytes > 0 ? Math.min(1, totalBytes / (100 * GB)) : 1;
  return {
    startCleanup: 12 * GB * scale,
    targetFree: 15 * GB * scale,
    backgroundReserve: LOW_DISK_BYTES * scale,
    playbackReserve: CRITICAL_DISK_BYTES * scale,
  };
}

/** Bounds and volume share for the `"auto"` cache size cap (10% of drive, clamped to 5–30 GiB). */
export const AUTO_CACHE_MIN_BYTES = 5 * GB;
export const AUTO_CACHE_MAX_BYTES = 30 * GB;
export const AUTO_CACHE_FALLBACK_BYTES = 20 * GB;
export const AUTO_CACHE_VOLUME_SHARE = 0.1;

/** Resolve the effective automatic cache budget in bytes, or `null` when set to unlimited. */
export function resolveCacheLimitBytes(setting: CacheLimitGb, disk?: Pick<StorageDisk, "totalBytes">): number | null {
  if (setting === "unlimited") return null;
  if (typeof setting === "number" && Number.isFinite(setting) && setting > 0) return Math.round(setting * GB);
  if (disk && disk.totalBytes > 0) {
    const share = Math.floor(disk.totalBytes * AUTO_CACHE_VOLUME_SHARE);
    return Math.min(AUTO_CACHE_MAX_BYTES, Math.max(AUTO_CACHE_MIN_BYTES, share));
  }
  return AUTO_CACHE_FALLBACK_BYTES;
}

export function effectiveCacheLimitBytes(ctx: Ctx, disk?: Pick<StorageDisk, "totalBytes">): number | null {
  return resolveCacheLimitBytes(ctx.settings().cacheLimitGb, disk);
}

export const ALL_CACHE_SCOPES: readonly StorageCacheScope[] = ["segments", "renders", "proxies", "unusedGraphics"];

export function checkedProjectDir(ctx: Ctx, id: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw conflict("storage_path", "Invalid project directory.");
  const parent = join(ctx.paths.root, "projects");
  const folder = ctx.paths.project(id);
  for (const dir of [parent, folder]) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw conflict("storage_path", "Project storage has moved. Cleanup stopped.");
  }
  return folder;
}

function checkedSubdir(ctx: Ctx, id: string, sub: "segments" | "renders" | "proxies" | "media" | "graphics"): string | undefined {
  const dir = join(checkedProjectDir(ctx, id), sub);
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
}

/** Whether a project currently has a render queued or encoding, or an active source-cache worker. */
function projectHasActiveMediaWork(ctx: Ctx, id: string): boolean {
  if (ctx.db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM renders WHERE project_id=? AND state IN ('queued','running')) OR
    EXISTS (SELECT 1 FROM media m JOIN projects p ON p.id=m.project_id
      WHERE m.project_id=? AND m.status NOT IN ('ready','failed')
      AND (m.ingest_pid IS NOT NULL OR (p.deleted_at IS NULL AND p.media_paused=0)))`).get(id, id)) return true;
  const cacheWorkers = ctx.db.prepare(`SELECT DISTINCT r.worker_pid FROM source_cache_requests r
    JOIN media m ON m.id=r.media_id WHERE m.project_id=? AND r.worker_pid IS NOT NULL`).all(id) as { worker_pid: number }[];
  return cacheWorkers.some(({ worker_pid }) => engineIsAlive(ctx, worker_pid));
}

export function projectBusy(ctx: Ctx, id: string): boolean {
  // Other engine instances also publish their jobs to this database.
  // Trashed projects cannot claim queued work. Preserve it for Restore, but
  // only an actual worker needs to delay permanently removing the project.
  // Tasks paused in `waiting_for_user` are idle until the editor replies — blocking cleanup there creates a Catch-22
  // when Scarlet pauses to ask the editor to free disk space.
  if (ctx.projectWorkPending(id) || projectHasActiveMediaWork(ctx, id) || ctx.db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.project_id=?
      AND (t.state IN ('claimed','running') OR (p.deleted_at IS NULL AND t.state = 'queued')))`).get(id)) return true;
  return false;
}

/** Automatic cleanup also protects a project being watched, even between playback requests.
 * Manual cleanup stays available when the editor deliberately selects that project in Settings. */
function protectedProject(ctx: Ctx, id: string): boolean {
  if (ctx.shutdown.aborted) return true;
  for (const projects of ctx.viewedProjects) if (projects.has(id)) return true;
  return projectBusy(ctx, id);
}

const lstatOf = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
});

function diskFromStats(info: { bsize: number | bigint; bavail: number | bigint; blocks: number | bigint }): StorageDisk {
  const bsize = Number(info.bsize);
  const freeBytes = Math.max(0, Math.floor(Number(info.bavail) * bsize));
  const totalBytes = Math.max(0, Math.floor(Number(info.blocks) * bsize));
  return { freeBytes, totalBytes, low: freeBytes < LOW_DISK_BYTES };
}

/** Free and total space on the volume hosting Scarlet's library. */
export async function libraryDisk(ctx: Ctx): Promise<StorageDisk | undefined> {
  try {
    return diskFromStats(await statfs(ctx.paths.root));
  } catch {
    return undefined;
  }
}

/** Synchronous free-space check for paths that should only yield to prune caches when the drive is critically low. */
export function libraryDiskSync(ctx: Ctx): StorageDisk | undefined {
  try {
    return diskFromStats(statfsSync(ctx.paths.root));
  } catch {
    return undefined;
  }
}

/**
 * Whether any of a project's recordings can't be found. Asked off the engine's thread: a linked recording may be on a
 * drive that takes seconds to wake, or a network share that has gone away.
 */
export async function missingSource(ctx: Ctx, id: string): Promise<boolean> {
  const media = ctx.db.prepare("SELECT json_extract(json,'$.path') AS path, json_extract(json,'$.storage') AS storage FROM media WHERE project_id=?").all(id) as Array<{ path: string; storage: string | null }>;
  const dir = ctx.paths.media(id);
  const hasLibrary = media.some(asset => asset.storage !== "linked");
  if (hasLibrary && !(await lstatOf(dir))?.isDirectory()) return true;
  const missing = await Promise.all(media.map(async asset => {
    if (!asset.path) return true;
    if (asset.storage === "linked") {
      const resolved = await resolveMediaFileAsync(dir, { path: asset.path, storage: "linked" });
      if (!resolved) return true;
      const file = await lstatOf(resolved);
      return !file?.isFile() || file.size === 0;
    }
    if (basename(asset.path) !== asset.path) return true;
    const file = await lstatOf(join(dir, asset.path));
    return !file?.isFile() || file.size === 0;
  }));
  return missing.includes(true);
}

// A section, the playback copy kept beside it (`playbackRemuxFile`, named by the section's own sound when it has one),
// a mixed sound, and the loudness measured for the whole video (`resolveLoudness`).
const segmentName = /^(?:[a-f0-9]{64}\.mp4(?:\.flac-[0-9]+(?:\.section-[a-f0-9]{64})?\.mp4)?|(?:mix|program|section)-[a-f0-9]{64}\.m4a|loudness-[a-f0-9]{64}\.json)$/;

// Engine-written completed render outputs inside `renders/`: unique render IDs (`rnd_*.mp4`) or content-keyed `.mp4`s.
const renderFileName = /^(?:rnd_[A-Za-z0-9]+|[a-f0-9]{64}(?:-(?:mix\d+|pts\d+))*)\.mp4$/;

// Engine-written playback proxy files and chunk/checkpoint folders inside `proxies/`. Never matches `*.part.mp4`.
const proxyFileName = /^(?:med_[A-Za-z0-9]+|cached-[a-f0-9]{64}(?:-\d+)?|audio-[a-f0-9]{64})\.mp4$/;
const proxyDirName = /^(?:source-[a-f0-9]{64}|parts-v1-[a-f0-9]{64}(?:-\d+)?)$/;

// Agent-drawn graphic files inside `media/` and their source folders inside `graphics/`.
const singleFileName = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const graphicSourcePath = /^graphics\/(gfx_[A-Za-z0-9]+)\/index\.html$/;

/** Render output filenames still needed to finish a render, a save, or an upload. */
function protectedRenderNames(ctx: Ctx, id: string): Set<string> {
  const uploading = activeProjectUpload(ctx, id)?.renderId ?? null;
  const rows = ctx.db.prepare(`SELECT id, key, json_extract(json, '$.path') AS path
    FROM renders
    WHERE project_id = ? AND (state IN ('queued', 'running') OR json_extract(json, '$.export.owner') IS NOT NULL OR id = ?)`).all(id, uploading) as
    Array<{ id: string; key: string; path: string | null }>;
  const keep = new Set<string>();
  for (const row of rows) {
    keep.add(`${row.id}.mp4`);
    keep.add(`${row.key}.mp4`);
    if (row.path) keep.add(basename(row.path));
  }
  return keep;
}

/** Read matching entries in a directory without following symlinks. */
async function listEntries(dir: string | undefined, matchFile: (name: string) => boolean, matchDir?: (name: string) => boolean): Promise<string[]> {
  if (!dir) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && matchFile(entry.name)) out.push(entry.name);
    else if (matchDir && entry.isDirectory() && matchDir(entry.name)) out.push(entry.name);
  }
  return out;
}

/**
 * Agent-drawn graphics in a project that are not referenced by any timeline version, change, note, or unfinished task.
 * User-imported media (which has no `graphic.source`) and linked files are never included.
 */
export function unusedGraphics(ctx: Ctx, id: string, opts?: { olderThanMs?: number; nowMs?: number }): UnusedGraphicFile[] {
  const mediaDir = checkedSubdir(ctx, id, "media");
  if (!mediaDir) return [];
  const graphicsDir = checkedSubdir(ctx, id, "graphics");
  const rows = ctx.db.prepare(`SELECT m.id,
      json_extract(m.json, '$.path') AS path,
      json_extract(m.json, '$.storage') AS storage,
      json_extract(m.json, '$.graphic.source') AS graphicSource,
      json_extract(m.json, '$.provenance.taskId') AS taskId,
      m.created_at AS createdAt
    FROM media m
    WHERE m.project_id = ?
      AND m.status = 'ready'
      AND json_extract(m.json, '$.graphic.source') IS NOT NULL
      AND COALESCE(json_extract(m.json, '$.storage'), 'library') != 'linked'`).all(id) as
    Array<{ id: string; path: string | null; storage: string | null; graphicSource: string | null; taskId: string | null; createdAt: string }>;
  if (!rows.length) return [];

  const nowMs = opts?.nowMs ?? Date.now();
  const cutoffMs = opts?.olderThanMs ? nowMs - opts.olderThanMs : undefined;

  const unfinishedTask = ctx.db.prepare(`SELECT 1 FROM tasks
    WHERE id = ? AND state IN ('queued', 'claimed', 'running', 'waiting_for_user')`);
  const refVersion = ctx.db.prepare(`SELECT 1 FROM timeline_versions
    WHERE project_id = ? AND json LIKE ? LIMIT 1`);
  const refChange = ctx.db.prepare(`SELECT 1 FROM changes
    WHERE project_id = ? AND json LIKE ? LIMIT 1`);
  const refNote = ctx.db.prepare(`SELECT 1 FROM notes
    WHERE project_id = ? AND json LIKE ? LIMIT 1`);
  const refPendingTask = ctx.db.prepare(`SELECT 1 FROM tasks
    WHERE project_id = ? AND state IN ('queued', 'claimed', 'running', 'waiting_for_user') AND json LIKE ? LIMIT 1`);

  const out: UnusedGraphicFile[] = [];
  for (const row of rows) {
    if (!row.path || !singleFileName.test(row.path) || basename(row.path) !== row.path) continue;
    if (cutoffMs !== undefined) {
      const createdMs = Date.parse(row.createdAt);
      if (Number.isNaN(createdMs) || createdMs > cutoffMs) continue;
    }
    if (row.taskId && unfinishedTask.get(row.taskId)) continue;
    const needle = `%"${row.id}"%`;
    if (refVersion.get(id, needle) || refChange.get(id, needle) || refNote.get(id, needle) || refPendingTask.get(id, needle)) continue;

    const mediaPath = join(mediaDir, row.path);
    const mediaInfo = lstatSync(mediaPath, { throwIfNoEntry: false });
    if (!mediaInfo?.isFile()) continue;

    const match = row.graphicSource ? graphicSourcePath.exec(row.graphicSource) : null;
    const graphicDir = match && graphicsDir && lstatSync(join(graphicsDir, match[1]!), { throwIfNoEntry: false })?.isDirectory()
      ? match[1]
      : undefined;
    out.push({ mediaId: row.id, mediaFile: row.path, ...(graphicDir && { graphicDir }) });
  }
  return out;
}

export async function storageProjects(ctx: Ctx): Promise<StorageProject[]> {
  const rows = ctx.db.prepare("SELECT id,name,deleted_at AS deletedAt FROM projects ORDER BY name COLLATE NOCASE,id").all() as (StorageSelection & { name: string })[];
  const result: StorageProject[] = [];
  for (const row of rows) {
    if (row.deletedAt) {
      result.push({ ...row, segments: [], renders: [], proxies: [], unusedGraphics: [], busy: projectBusy(ctx, row.id), missingSource: false });
      continue;
    }
    const protectedRenders = protectedRenderNames(ctx, row.id);
    const [segments, renders, proxies] = await Promise.all([
      listEntries(checkedSubdir(ctx, row.id, "segments"), name => segmentName.test(name)),
      listEntries(checkedSubdir(ctx, row.id, "renders"), name => renderFileName.test(name) && !protectedRenders.has(name)),
      listEntries(checkedSubdir(ctx, row.id, "proxies"), name => proxyFileName.test(name), name => proxyDirName.test(name)),
    ]);
    const drafts = unusedGraphics(ctx, row.id);
    const hasRebuildable = segments.length > 0 || renders.length > 0 || proxies.length > 0;
    result.push({
      ...row,
      segments,
      renders,
      proxies,
      unusedGraphics: drafts,
      busy: projectBusy(ctx, row.id),
      missingSource: hasRebuildable && await missingSource(ctx, row.id),
    });
  }
  return result;
}

/** `sourceMissing` is what `missingSource` said of the project, asked before the transaction this check runs in. */
export function validateSelection(ctx: Ctx, selected: StorageSelection, sourceMissing = false) {
  const current = ctx.db.prepare("SELECT deleted_at FROM projects WHERE id=?").get(selected.id) as { deleted_at: string | null } | undefined;
  if (!current || current.deleted_at !== selected.deletedAt) throw conflict("storage_changed", "The project changed. Rescan storage.");
  if (projectBusy(ctx, selected.id)) throw conflict("storage_busy", "Scarlet is working. Try again after the current jobs finish.");
  checkedProjectDir(ctx, selected.id);
  if (!selected.deletedAt && sourceMissing) {
    throw conflict("storage_source_missing", "Reconnect missing project media before clearing its cache.");
  }
}

/** A cached artifact claimed for deletion: nothing looks for it under this name. */
const CLAIMED = ".clearing-";

function claimFromDir(
  ctx: Ctx,
  id: string,
  dir: string | undefined,
  label: string,
  matchFile: (name: string) => boolean,
  matchDir?: (name: string) => boolean,
): string[] {
  if (!dir) return [];
  const claimed: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const isFile = entry.isFile();
    const isDir = Boolean(matchDir) && entry.isDirectory();
    if (!isFile && !isDir) continue;
    const matches = (name: string) => (isFile ? matchFile(name) : Boolean(matchDir?.(name)));
    if (entry.name.startsWith(CLAIMED) && matches(entry.name.slice(CLAIMED.length))) {
      claimed.push(join(dir, entry.name));
    } else if (matches(entry.name)) {
      const target = join(dir, CLAIMED + entry.name);
      try {
        renameSync(join(dir, entry.name), target);
        claimed.push(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          ctx.log(`[storage] kept ${label} ${entry.name} of ${id}: ${(error as Error).message}`);
        }
      }
    }
  }
  return claimed;
}

/**
 * Claim the cached renders `clearSegments` will delete, by renaming each out of the names renders look for. Called while
 * the selection is checked, in the same transaction: a render that starts after it finds nothing to reuse and makes
 * its segment again, instead of reusing one that is then deleted under it. A file that can't be renamed, such as one in
 * use on Windows, isn't claimed and stays. Claims an earlier clear couldn't delete are picked up again.
 */
export function segmentFiles(ctx: Ctx, id: string): string[] {
  return claimFromDir(ctx, id, checkedSubdir(ctx, id, "segments"), "the cached render", name => segmentName.test(name));
}

/**
 * Claim all selected rebuildable caches (segments, finished unowned renders, proxies, and unreferenced graphic drafts)
 * inside a DB write transaction so nothing can reuse a file that is about to be unlinked.
 */
export function claimProjectCache(ctx: Ctx, id: string, scopes: readonly StorageCacheScope[] = ALL_CACHE_SCOPES): string[] {
  const scopeSet = new Set(scopes);
  const claimed: string[] = [];
  if (scopeSet.has("segments")) {
    claimed.push(...segmentFiles(ctx, id));
  }
  if (scopeSet.has("renders")) {
    const keep = protectedRenderNames(ctx, id);
    claimed.push(...claimFromDir(ctx, id, checkedSubdir(ctx, id, "renders"), "the rendered cache", name => renderFileName.test(name) && !keep.has(name)));
  }
  if (scopeSet.has("proxies")) {
    claimed.push(...claimFromDir(ctx, id, checkedSubdir(ctx, id, "proxies"), "the playback proxy", name => proxyFileName.test(name), name => proxyDirName.test(name)));
  }
  if (scopeSet.has("unusedGraphics")) {
    claimed.push(...claimUnusedGraphics(ctx, id, unusedGraphics(ctx, id)));
  }
  return claimed;
}

function claimUnusedGraphics(ctx: Ctx, id: string, drafts: readonly UnusedGraphicFile[]): string[] {
  const claimed: string[] = [];
  const mediaDir = checkedSubdir(ctx, id, "media");
  const graphicsDir = checkedSubdir(ctx, id, "graphics");
  // Pick up any previously claimed graphic leftovers from interrupted clears.
  if (mediaDir) {
    for (const entry of readdirSync(mediaDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.startsWith(CLAIMED) && singleFileName.test(entry.name.slice(CLAIMED.length))) {
        claimed.push(join(mediaDir, entry.name));
      }
    }
  }
  if (graphicsDir) {
    for (const entry of readdirSync(graphicsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith(CLAIMED) && /^gfx_[A-Za-z0-9]+$/.test(entry.name.slice(CLAIMED.length))) {
        claimed.push(join(graphicsDir, entry.name));
      }
    }
  }
  if (!mediaDir || !drafts.length) return claimed;
  for (const draft of drafts) {
    const src = join(mediaDir, draft.mediaFile);
    const dst = join(mediaDir, CLAIMED + draft.mediaFile);
    let moved = false;
    try {
      renameSync(src, dst);
      claimed.push(dst);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") moved = true;
      else ctx.log(`[storage] kept unused graphic ${draft.mediaFile} of ${id}: ${(error as Error).message}`);
    }
    if (!moved) continue;
    ctx.repos.projects.removeMedia(draft.mediaId);
    ctx.db.afterCommit(() => ctx.bus.publish({ type: "media.removed", projectId: id, mediaId: draft.mediaId }));
    if (draft.graphicDir && graphicsDir) {
      const gSrc = join(graphicsDir, draft.graphicDir);
      const gDst = join(graphicsDir, CLAIMED + draft.graphicDir);
      try {
        renameSync(gSrc, gDst);
        claimed.push(gDst);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          ctx.log(`[storage] kept unused graphic folder ${draft.graphicDir} of ${id}: ${(error as Error).message}`);
        }
      }
    }
  }
  return claimed;
}

/**
 * Delete claimed cached files and folders outside any transaction without blocking the engine.
 * A file that can't be deleted (such as one in use on Windows) stays for the next clear and stops no other.
 */
export async function clearClaimedCache(ctx: Ctx, id: string, paths: string[]): Promise<{ removed: number; bytes: number }> {
  const failed: string[] = [];
  let removed = 0;
  let bytes = 0;
  await Promise.all(paths.map(async entry => {
    try {
      const info = await lstatOf(entry);
      if (!info) return;
      const size = info.isFile() ? info.size : await dirSize(entry);
      await rm(entry, { recursive: true, force: true });
      removed++;
      bytes += size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") failed.push(`${basename(entry)}: ${(error as Error).message}`);
    }
  }));
  if (failed.length) ctx.log(`[storage] couldn't clear ${failed.length} cached ${failed.length === 1 ? "file" : "files"} of ${id}: ${failed[0]}`);
  return { removed, bytes };
}

/** Back-compat alias kept for existing callers and tests. */
export async function clearSegments(ctx: Ctx, id: string, files = segmentFiles(ctx, id)): Promise<void> {
  await clearClaimedCache(ctx, id, files);
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isFile()) total += (await lstatOf(path))?.size ?? 0;
    else if (entry.isDirectory()) total += await dirSize(path);
  }
  return total;
}

// ---------------------------------------------------------------------------
// Automatic safe cache pruning, budget enforcement & pre-flight disk relief
// ---------------------------------------------------------------------------

/** Routine retention windows for rebuildable caches of active vs archived projects. */
const PLAYBACK_HEAD_MAX_AGE = 1 * DAY;
const PLAYBACK_OLD_MAX_AGE = 2 * HOUR;
const OLD_PREVIEW_MAX_AGE = 1 * DAY;
const DEFAULT_RENDER_MAX_AGE = 3 * DAY;
const SEGMENT_LOSSLESS_MAX_AGE = 7 * DAY;
const SEGMENT_VIDEO_MAX_AGE = 14 * DAY;
const PROXY_CHUNKS_MAX_AGE = 3 * DAY;
const PROXY_SUPERSEDED_VARIANT_MAX_AGE = 1 * DAY;
const PROXY_FULL_MAX_AGE = 30 * DAY;
const ARCHIVED_CACHE_MAX_AGE = 1 * DAY;
const ARCHIVED_PROXY_MAX_AGE = 7 * DAY;
/** Minimum interval between automatic background budget checks triggered after heavy cache writes. */
const BACKGROUND_PRUNE_COOLDOWN_MS = 10 * 60 * 1000;

export interface PruneOptions {
  nowMs?: number;
  /** Override both the trigger and the free-space target for low-disk cleanup. */
  minFreeBytes?: number;
  /** Override current free bytes (for deterministic tests). */
  freeBytes?: number;
  /** Override maximum rebuildable cache bytes across all projects (`null` = unlimited). */
  maxCacheBytes?: number | null;
  /** Project starting or finishing a heavy operation. Leave its results available to the caller. */
  activeProjectId?: string;
  reason?: "schedule" | "low_disk" | "cache_limit" | "settings";
}

export interface PruneResult {
  removed: number;
  reclaimedBytes: number;
}

const losslessSegmentName = /(?:\.flac-[0-9]+|^(?:mix|section)-)/;

function headPreviewNames(ctx: Ctx, projectId: string, head: string | null): Set<string> {
  const keep = new Set<string>();
  if (!head) return keep;
  const latestHead = ctx.db.prepare(`SELECT id, key, json_extract(json, '$.path') AS path
    FROM renders
    WHERE project_id = ? AND version = ? AND kind = 'full' AND state = 'done'
      AND COALESCE(json_extract(json, '$.quality'), 'preview') = 'preview'
    ORDER BY created_at DESC LIMIT 1`).get(projectId, head) as { id: string; key: string; path: string | null } | undefined;
  if (latestHead) {
    keep.add(`${latestHead.id}.mp4`);
    keep.add(`${latestHead.key}.mp4`);
    if (latestHead.path) keep.add(basename(latestHead.path));
  }
  return keep;
}

/** Finished unowned renders in `renders/` that are old enough (or superseded) to prune automatically. */
function staleRenderNames(ctx: Ctx, projectId: string, head: string | null, archived: boolean, nowMs: number): Set<string> {
  const keep = protectedRenderNames(ctx, projectId);
  const dir = checkedSubdir(ctx, projectId, "renders");
  if (!dir) return new Set();

  // Keep the latest completed full preview of an active project's current head so reopening stays instant.
  if (!archived) {
    for (const name of headPreviewNames(ctx, projectId, head)) keep.add(name);
  }

  // Compute per-filename retention across completed unowned renders (taking the longest retention when rows share a file).
  const rows = ctx.db.prepare(`SELECT id, key, version, kind, json_extract(json, '$.path') AS path,
      COALESCE(json_extract(json, '$.quality'), CASE WHEN kind = 'export' THEN 'delivery' ELSE 'preview' END) AS quality
    FROM renders
    WHERE project_id = ? AND state = 'done' AND json_extract(json, '$.export.owner') IS NULL
    ORDER BY created_at DESC`).all(projectId) as
    Array<{ id: string; key: string; version: string; kind: string; path: string | null; quality: string }>;
  const newestExportByQuality = new Set<string>();
  const retention = new Map<string, number>();
  const noteRetention = (name: string, maxAge: number) => {
    const prev = retention.get(name);
    if (prev === undefined || maxAge > prev) retention.set(name, maxAge);
  };
  for (const row of rows) {
    let maxAge: number;
    if (archived) {
      maxAge = ARCHIVED_CACHE_MAX_AGE;
    } else if (row.kind === "export") {
      const isNewest = !newestExportByQuality.has(row.quality);
      newestExportByQuality.add(row.quality);
      maxAge = isNewest ? 7 * DAY : 1 * DAY;
    } else if (row.kind === "playback") {
      maxAge = head && row.version === head ? PLAYBACK_HEAD_MAX_AGE : PLAYBACK_OLD_MAX_AGE;
    } else if (row.kind === "segment") {
      maxAge = head && row.version === head ? DEFAULT_RENDER_MAX_AGE : OLD_PREVIEW_MAX_AGE;
    } else {
      maxAge = OLD_PREVIEW_MAX_AGE;
    }
    for (const candidate of [`${row.id}.mp4`, `${row.key}.mp4`, ...(row.path ? [basename(row.path)] : [])]) {
      noteRetention(candidate, maxAge);
    }
  }

  const fallbackAge = archived ? ARCHIVED_CACHE_MAX_AGE : DEFAULT_RENDER_MAX_AGE;
  const stale = new Set<string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!renderFileName.test(entry.name) || keep.has(entry.name)) continue;
    const info = statSync(join(dir, entry.name), { throwIfNoEntry: false });
    if (!info) continue;
    const maxAge = retention.get(entry.name) ?? fallbackAge;
    if (nowMs - info.mtimeMs >= maxAge) stale.add(entry.name);
  }
  return stale;
}

/** Stale files in `segments/` (abandoned cuts, old lossless FLAC remuxes and ALAC mixes, or archived projects). */
function staleSegmentNames(ctx: Ctx, projectId: string, archived: boolean, nowMs: number): Set<string> {
  const dir = checkedSubdir(ctx, projectId, "segments");
  if (!dir) return new Set();
  const stale = new Set<string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink() || !segmentName.test(entry.name)) continue;
    const info = statSync(join(dir, entry.name), { throwIfNoEntry: false });
    if (!info) continue;
    const maxAge = archived
      ? ARCHIVED_CACHE_MAX_AGE
      : losslessSegmentName.test(entry.name)
        ? SEGMENT_LOSSLESS_MAX_AGE
        : SEGMENT_VIDEO_MAX_AGE;
    if (nowMs - info.mtimeMs >= maxAge) stale.add(entry.name);
  }
  return stale;
}

/** Stale files and folders in `proxies/` (old chunk folders, orphaned checkpoints, superseded variants, long-unused or archived proxies). */
function staleProxyEntries(ctx: Ctx, projectId: string, archived: boolean, nowMs: number): { files: Set<string>; dirs: Set<string> } {
  const files = new Set<string>();
  const dirs = new Set<string>();
  const dir = checkedSubdir(ctx, projectId, "proxies");
  if (!dir) return { files, dirs };
  const hasPendingCache = !!ctx.db.prepare(
    "SELECT 1 FROM source_cache_requests r JOIN media m ON m.id = r.media_id WHERE m.project_id = ? LIMIT 1",
  ).get(projectId);
  const proxyVariantsByKey = new Map<string, Array<{ name: string; mtimeMs: number }>>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile() && proxyFileName.test(entry.name)) {
      const info = statSync(join(dir, entry.name), { throwIfNoEntry: false });
      if (!info) continue;
      const cachedMatch = /^cached-([a-f0-9]{64})(?:-\d+)?\.mp4$/.exec(entry.name);
      if (cachedMatch) {
        const group = proxyVariantsByKey.get(cachedMatch[1]!) ?? [];
        group.push({ name: entry.name, mtimeMs: info.mtimeMs });
        proxyVariantsByKey.set(cachedMatch[1]!, group);
      }
      const maxAge = archived ? ARCHIVED_PROXY_MAX_AGE : PROXY_FULL_MAX_AGE;
      if (nowMs - info.mtimeMs >= maxAge) files.add(entry.name);
    } else if (entry.isDirectory() && proxyDirName.test(entry.name)) {
      const touched = latestTreeMtime(join(dir, entry.name));
      if (touched <= 0) continue;
      if (entry.name.startsWith("source-")) {
        const maxAge = archived ? ARCHIVED_CACHE_MAX_AGE : PROXY_CHUNKS_MAX_AGE;
        if (nowMs - touched >= maxAge) dirs.add(entry.name);
      } else if (entry.name.startsWith("parts-v1-")) {
        const maxAge = hasPendingCache ? 7 * DAY : archived ? 0 : DAY;
        if (nowMs - touched >= maxAge) dirs.add(entry.name);
      }
    }
  }
  // When a source has multiple cached resolution variants, prune unused older siblings after 1 day
  // (after any in-flight pinned `fileKey` playback has finished) rather than keeping both for 30 days.
  for (const variants of proxyVariantsByKey.values()) {
    if (variants.length < 2) continue;
    variants.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const older of variants.slice(1)) {
      if (nowMs - older.mtimeMs >= PROXY_SUPERSEDED_VARIANT_MAX_AGE) files.add(older.name);
    }
  }
  return { files, dirs };
}

type CacheFolder = "segments" | "renders" | "proxies";
interface CacheEntry {
  folder: CacheFolder;
  name: string;
  size: number;
  modified: number;
  inode: number;
  priority: number;
}

/** Measure and rank in one pass, outside the database lock. A proxy folder counts as one item. */
async function playbackFiles(ctx: Ctx, id: string): Promise<CacheEntry[]> {
  const entries: CacheEntry[] = [];
  const keep = protectedRenderNames(ctx, id);
  for (const folder of ["segments", "renders", "proxies"] as const) {
    const dir = checkedSubdir(ctx, id, folder);
    if (!dir) continue;
    const pattern = folder === "segments" ? segmentName : folder === "renders" ? renderFileName : proxyFileName;
    const original = (name: string) => name.startsWith(CLAIMED) ? name.slice(CLAIMED.length) : name;
    const names = await listEntries(dir, name => pattern.test(original(name)),
      folder === "proxies" ? name => proxyDirName.test(original(name)) : undefined);
    for (const name of names) {
      if (ctx.shutdown.aborted) return [];
      if (folder === "renders" && keep.has(name)) continue;
      const path = join(dir, name);
      const info = await lstatOf(path);
      if (!info || info.isSymbolicLink()) continue;
      const size = info.isFile() ? info.size : await dirSize(path);
      const modified = info.isFile() ? info.mtimeMs : latestTreeMtime(path);
      // Short on-demand chunks go before checkpoints, then full playback copies.
      const priority = folder !== "proxies" ? 0 : info.isFile() ? 3 : name.startsWith("source-") ? 1 : 2;
      if (size) entries.push({ folder, name, size, modified, inode: info.ino, priority });
    }
  }
  return entries.sort((a, b) => a.priority - b.priority || a.modified - b.modified);
}

/** Under the write lock, skip anything that was replaced or used while we were checking the originals. */
function claimPlaybackFiles(ctx: Ctx, id: string, entries: CacheEntry[], target: number): string[] {
  const paths: string[] = [];
  const keep = protectedRenderNames(ctx, id);
  const dirs = new Map<CacheFolder, string | undefined>();
  let picked = 0;
  for (const entry of entries) {
    if (picked >= target) break;
    if (entry.folder === "renders" && keep.has(entry.name)) continue;
    if (!dirs.has(entry.folder)) dirs.set(entry.folder, checkedSubdir(ctx, id, entry.folder));
    const dir = dirs.get(entry.folder);
    if (!dir) continue;
    const path = join(dir, entry.name);
    try {
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!info || info.isSymbolicLink() || info.ino !== entry.inode) continue;
      if ((info.isFile() ? info.mtimeMs : latestTreeMtime(path)) !== entry.modified) continue;
      const dest = entry.name.startsWith(CLAIMED) ? path : join(dir, CLAIMED + entry.name);
      if (dest !== path) {
        if (lstatSync(dest, { throwIfNoEntry: false })) continue;
        renameSync(path, dest);
      }
      paths.push(dest);
      picked += entry.size;
    } catch { /* A file in use on Windows can wait until the next sweep. */ }
  }
  return paths;
}

const activePrunes = new WeakMap<Ctx, Promise<PruneResult>>();
const lastBackgroundPrune = new WeakMap<Ctx, number>();

/** A drive that cannot be checked may hold the only original. Keep this project's caches until it is available. */
async function sourcesAvailableForPruning(ctx: Ctx, id: string): Promise<boolean> {
  try {
    return !await missingSource(ctx, id);
  } catch (error) {
    ctx.log(`[storage] kept the cache of ${id}: couldn't check the originals: ${(error as Error).message}`);
    return false;
  }
}

/**
 * Safely prune stale temporary files, old previews/segments/proxies/saved exports, and unreferenced graphic drafts.
 * When rebuildable caches exceed the configured budget (`cacheLimitGb`) or free disk space is critically low
 * (< `minFreeBytes`), also evicts rebuildable caches in least-disruptive LRU order (archived projects -> trashed
 * project caches -> idle projects -> oldest files in the active project). Never touches source footage, active
 * renders/exports, or projects with missing linked media.
 */
export async function pruneCaches(ctx: Ctx, opts: PruneOptions = {}): Promise<PruneResult> {
  const dedupeable = opts.freeBytes === undefined && opts.nowMs === undefined && opts.maxCacheBytes === undefined;
  const existing = activePrunes.get(ctx);
  if (existing && dedupeable) return existing;

  const job = (async (): Promise<PruneResult> => {
    const nowMs = opts.nowMs ?? Date.now();
    let removed = 0;
    let reclaimedBytes = 0;

    // A running encode only needs playback space. Leave unrelated housekeeping to the regular sweep.
    const housekeeping = !opts.reason || opts.reason === "schedule";
    if (housekeeping) {
      try { removed += sweepLeftovers(ctx, nowMs); } catch { /* Non-fatal. */ }
    }

    const allProjects = ctx.db.prepare(
      "SELECT id, archived, deleted_at AS deletedAt, updated_at AS updatedAt FROM projects ORDER BY updated_at ASC",
    ).all() as Array<{ id: string; archived: number; deletedAt: string | null; updatedAt: string }>;
    const activeRows = allProjects.filter(p => p.deletedAt === null);
    const trashedRows = allProjects.filter(p => p.deletedAt !== null)
      .sort((a, b) => (a.deletedAt ?? "").localeCompare(b.deletedAt ?? ""));
    const liveProject = ctx.db.prepare("SELECT head, archived FROM projects WHERE id = ? AND deleted_at IS NULL");

    // Phase 1: Routine age-based safe pruning (stale renders, segments, proxies, and unreferenced graphic drafts).
    for (const p of housekeeping ? activeRows : []) {
      if (p.id === opts.activeProjectId || protectedProject(ctx, p.id)) continue;
      const staleItems = () => {
        const project = liveProject.get(p.id) as { head: string | null; archived: number } | undefined;
        if (!project) return;
        const archived = Boolean(project.archived);
        const renders = staleRenderNames(ctx, p.id, project.head, archived, nowMs);
        const segments = staleSegmentNames(ctx, p.id, archived, nowMs);
        const proxies = staleProxyEntries(ctx, p.id, archived, nowMs);
        const drafts = unusedGraphics(ctx, p.id, { olderThanMs: HOUR, nowMs });
        if (renders.size || segments.size || proxies.files.size || proxies.dirs.size || drafts.length) {
          return { renders, segments, proxies, drafts };
        }
      };
      let claimed: string[] = [];
      try {
        // Only wake external drives if there is something to clear. A render, segment, proxy, or draft can go back
        // into use while the drive answers, so re-check under the write lock.
        if (!staleItems() || !await sourcesAvailableForPruning(ctx, p.id)) continue;
        claimed = ctx.db.transaction(() => {
          if (protectedProject(ctx, p.id)) return [];
          const stale = staleItems();
          if (!stale) return [];
          const out: string[] = [];
          if (stale.renders.size) {
            out.push(...claimFromDir(ctx, p.id, checkedSubdir(ctx, p.id, "renders"), "stale render", name => stale.renders.has(name)));
          }
          if (stale.segments.size) {
            out.push(...claimFromDir(ctx, p.id, checkedSubdir(ctx, p.id, "segments"), "stale segment", name => stale.segments.has(name)));
          }
          if (stale.proxies.files.size || stale.proxies.dirs.size) {
            out.push(...claimFromDir(
              ctx, p.id, checkedSubdir(ctx, p.id, "proxies"), "stale proxy",
              name => stale.proxies.files.has(name),
              name => stale.proxies.dirs.has(name),
            ));
          }
          if (stale.drafts.length) {
            out.push(...claimUnusedGraphics(ctx, p.id, stale.drafts));
          }
          return out;
        }, "immediate")();
      } catch {
        continue;
      }
      if (claimed.length) {
        const res = await clearClaimedCache(ctx, p.id, claimed);
        removed += res.removed;
        reclaimedBytes += res.bytes;
      }
    }

    // Phase 2: Cache-budget + low-disk LRU eviction.
    const disk = await libraryDisk(ctx);
    let free = opts.freeBytes ?? disk?.freeBytes;
    const limits = cacheLimits(disk?.totalBytes ?? 0);
    const trigger = opts.minFreeBytes ?? minFreeBytes(limits.startCleanup, ctx.options.env);
    const minFree = free !== undefined && free < trigger
      ? opts.minFreeBytes ?? minFreeBytes(limits.targetFree, ctx.options.env) : 0;
    const maxCache = opts.maxCacheBytes !== undefined
      ? opts.maxCacheBytes
      : resolveCacheLimitBytes(ctx.settings().cacheLimitGb, disk);
    const inventory = new Map<string, CacheEntry[]>();
    let cacheBytes = 0;
    if (maxCache !== null || minFree > 0) {
      for (const { id } of allProjects) {
        try {
          const files = await playbackFiles(ctx, id);
          inventory.set(id, files);
          for (const file of files) cacheBytes += file.size;
        } catch { /* Leave inaccessible projects alone. */ }
      }
    }

    const isLowDisk = () => minFree > 0 && free !== undefined && free < minFree;
    const isOverBudget = () => maxCache !== null && cacheBytes > maxCache;
    const needsRelief = () => isLowDisk() || isOverBudget();
    const deficitBytes = () => Math.max(
      isLowDisk() ? minFree - (free ?? 0) : 0,
      isOverBudget() ? cacheBytes - (maxCache ?? 0) : 0,
    );
    const noteFreed = async (justFreed: number) => {
      cacheBytes = Math.max(0, cacheBytes - justFreed);
      if (opts.freeBytes !== undefined) {
        free = (free ?? 0) + justFreed;
      } else if (isLowDisk()) {
        free = (await libraryDisk(ctx))?.freeBytes;
      }
    };

    // A small deficit shouldn't empty an entire project. Recheck under the write lock after
    // waiting for external originals. The current edit's full preview is the last render to go.
    const evict = async (id: string, proxies: boolean, trashed: boolean, warm: boolean) => {
      const files = inventory.get(id)?.filter(entry => (entry.folder === "proxies") === proxies);
      if (!files?.length || id === opts.activeProjectId || protectedProject(ctx, id)) return;
      if (!await sourcesAvailableForPruning(ctx, id)) return;
      // Scanning the library and waking linked drives can take time. Space may already be back.
      if (isLowDisk() && opts.freeBytes === undefined) free = (await libraryDisk(ctx))?.freeBytes;
      if (!needsRelief()) return;
      let claimed: string[];
      try {
        claimed = ctx.db.transaction(() => {
          if (protectedProject(ctx, id)) return [];
          const row = ctx.db.prepare("SELECT head, deleted_at FROM projects WHERE id = ?").get(id) as
            { head: string | null; deleted_at: string | null } | undefined;
          if (!row || (row.deleted_at !== null) !== trashed) return [];
          if (warm && !proxies) {
            const head = headPreviewNames(ctx, id, row.head);
            files.sort((a, b) => Number(head.has(a.name)) - Number(head.has(b.name)));
          }
          return claimPlaybackFiles(ctx, id, files, deficitBytes());
        }, "immediate")();
      } catch {
        return;
      }
      if (!claimed.length) return;
      const res = await clearClaimedCache(ctx, id, claimed);
      removed += res.removed;
      reclaimedBytes += res.bytes;
      await noteFreed(res.bytes);
    };

    const evictedForBudget = !isLowDisk() && isOverBudget();
    if (needsRelief()) {
      const warmId = opts.activeProjectId ?? [...activeRows].reverse().find(p => !p.archived)?.id;
      const archived = activeRows.filter(p => p.archived && p.id !== warmId);
      const idle = activeRows.filter(p => !p.archived && p.id !== warmId);
      const warm = activeRows.filter(p => p.id === warmId);
      for (const group of [archived, trashedRows, idle, warm]) {
        for (const proxies of [false, true]) {
          for (const p of group) {
            if (!needsRelief()) break;
            await evict(p.id, proxies, p.deletedAt !== null, p.id === warmId);
          }
        }
      }
    }

    if (removed > 0) {
      const mb = (reclaimedBytes / (1024 * 1024)).toFixed(1);
      const reason = opts.reason ?? (evictedForBudget ? "cache_limit" : "schedule");
      ctx.log(`[storage] auto-pruned files=${removed} reclaimed_mb=${mb} reason=${reason}`);
    }
    return { removed, reclaimedBytes };
  })();

  if (dedupeable) {
    const tracked = job.finally(() => {
      if (activePrunes.get(ctx) === tracked) activePrunes.delete(ctx);
    });
    activePrunes.set(ctx, tracked);
    return tracked;
  }
  return job;
}

/** A queued background proxy can be skipped entirely while the drive is short of space. */
export function shortOnProxySpace(ctx: Ctx): boolean {
  const disk = libraryDiskSync(ctx);
  return !!disk && disk.freeBytes < minFreeBytes(cacheLimits(disk.totalBytes).backgroundReserve, ctx.options.env);
}

// Several encoders can report the same shortage each second. Share one sweep and avoid
// repeatedly scanning an exhausted library while the editor frees space.
const lastRelief = new WeakMap<Ctx, number>();

export async function relieveDiskSpaceIfLow(ctx: Ctx, activeProjectId?: string, disk = libraryDiskSync(ctx)): Promise<PruneResult | undefined> {
  if (!disk || disk.freeBytes >= minFreeBytes(cacheLimits(disk.totalBytes).startCleanup, ctx.options.env)) return;
  const existing = activePrunes.get(ctx);
  if (existing) return existing;
  if (Date.now() - (lastRelief.get(ctx) ?? -Infinity) < 60_000) return;
  lastRelief.set(ctx, Date.now());
  return ctx.track(pruneCaches(ctx, { activeProjectId, reason: "low_disk" }));
}

/**
 * Trigger a debounced, non-blocking background cache check after heavy proxy or render writes so the
 * cache budget is enforced promptly without waiting for the 6-hour timer.
 */
export function maybePruneCacheInBackground(ctx: Ctx, activeProjectId?: string): void {
  if (ctx.shutdown.aborted) return;
  const setting = ctx.settings().cacheLimitGb;
  if (setting === "unlimited" && !shortOnProxySpace(ctx)) return;
  const nowMs = Date.now();
  const last = lastBackgroundPrune.get(ctx) ?? 0;
  if (nowMs - last < BACKGROUND_PRUNE_COOLDOWN_MS) return;
  lastBackgroundPrune.set(ctx, nowMs);
  void ctx.track(pruneCaches(ctx, { activeProjectId, reason: "cache_limit" }).catch(error => {
    ctx.log(`[storage] background cache check will retry: ${(error as Error).message}`);
  }));
}

// A project that stayed open throughout an editing session was deliberately skipped by cleanup.
// Check again after the window leaves. Coalesce switches and let a reconnect reclaim its project.
const afterViewing = new WeakMap<Ctx, NodeJS.Timeout>();
export function checkCacheAfterViewing(ctx: Ctx): void {
  if (ctx.shutdown.aborted || afterViewing.has(ctx)) return;
  const timer = setTimeout(() => {
    afterViewing.delete(ctx);
    if (ctx.shutdown.aborted) return;
    if (activePrunes.has(ctx)) return checkCacheAfterViewing(ctx);
    void ctx.track(pruneCaches(ctx, { reason: "cache_limit" }).catch(error => {
      ctx.log(`[storage] background cache check will retry: ${(error as Error).message}`);
    }));
  }, 30_000);
  timer.unref();
  afterViewing.set(ctx, timer);
}

/** Run routine safe cache pruning shortly after startup and every 6 hours thereafter. */
export function scheduleCachePrune(ctx: Ctx): () => void {
  const run = () => {
    try { sweepOsTempLeftovers(ctx.log); } catch { /* Non-fatal. */ }
    void ctx.track(pruneCaches(ctx, { reason: "schedule" }).catch(error => {
      ctx.log(`[storage] automatic cache cleanup will retry: ${(error as Error).message}`);
    }));
  };
  const initial = setTimeout(run, 2 * 60 * 1000);
  initial.unref();
  const timer = setInterval(run, 6 * HOUR);
  timer.unref();
  return () => {
    clearTimeout(afterViewing.get(ctx));
    afterViewing.delete(ctx);
    clearTimeout(initial);
    clearInterval(timer);
  };
}
