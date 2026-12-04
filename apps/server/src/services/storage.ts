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
/** Free disk space below which Scarlet automatically trims rebuildable caches to avoid running out of space mid-job. */
export const CRITICAL_DISK_BYTES = 4 * GB;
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
  /** Target free bytes before stopping low-disk eviction. Defaults to `CRITICAL_DISK_BYTES` (4 GiB). */
  minFreeBytes?: number;
  /** Override current free bytes (for deterministic tests). */
  freeBytes?: number;
  /** Override maximum rebuildable cache bytes across all projects (`null` = unlimited). */
  maxCacheBytes?: number | null;
  /** Project currently starting a heavy operation (kept warm unless disk is still critically low or over budget). */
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
      } else if (entry.name.startsWith("parts-v1-") && !hasPendingCache) {
        if (archived || nowMs - touched >= DAY) dirs.add(entry.name);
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

/** Measure total rebuildable cache bytes for one project across segments, unowned renders, proxies, and unused graphics. */
async function projectCacheBytes(ctx: Ctx, id: string, includeUnusedGraphics: boolean): Promise<number> {
  const measureDir = async (dir: string | undefined, matchFile: (name: string) => boolean, matchDir?: (name: string) => boolean) => {
    if (!dir) return 0;
    let sum = 0;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isFile() && matchFile(entry.name)) {
        const size = (await lstatOf(full))?.size ?? 0;
        sum += size;
      } else if (matchDir && entry.isDirectory() && matchDir(entry.name)) {
        sum += await dirSize(full);
      }
    }
    return sum;
  };
  const protectedRenders = protectedRenderNames(ctx, id);
  const [segBytes, renBytes, prxBytes] = await Promise.all([
    measureDir(checkedSubdir(ctx, id, "segments"), name => segmentName.test(name)),
    measureDir(checkedSubdir(ctx, id, "renders"), name => renderFileName.test(name) && !protectedRenders.has(name)),
    measureDir(checkedSubdir(ctx, id, "proxies"), name => proxyFileName.test(name), name => proxyDirName.test(name)),
  ]);
  let total = segBytes + renBytes + prxBytes;
  if (includeUnusedGraphics) {
    const mediaDir = checkedSubdir(ctx, id, "media");
    const graphicsDir = checkedSubdir(ctx, id, "graphics");
    for (const draft of unusedGraphics(ctx, id)) {
      if (mediaDir) {
        const size = (await lstatOf(join(mediaDir, draft.mediaFile)))?.size ?? 0;
        total += size;
      }
      if (graphicsDir && draft.graphicDir) {
        total += await dirSize(join(graphicsDir, draft.graphicDir));
      }
    }
  }
  return total;
}

/** Measure total rebuildable cache bytes across every project in the library. */
async function totalRebuildableCacheBytes(ctx: Ctx, rows: ReadonlyArray<{ id: string; deletedAt: string | null }>): Promise<number> {
  let total = 0;
  for (const row of rows) {
    try {
      total += await projectCacheBytes(ctx, row.id, row.deletedAt === null);
    } catch { /* Non-fatal if a project directory is unavailable or moved. */ }
  }
  return total;
}

/** Claim oldest files across `segments/` and unowned `renders/` (optionally keeping head preview) until `targetBytes` is reached. */
function claimOldestProjectFiles(
  ctx: Ctx,
  id: string,
  head: string | null,
  targetBytes: number,
  opts: { keepHeadPreview: boolean },
): string[] {
  const keep = protectedRenderNames(ctx, id);
  if (opts.keepHeadPreview) {
    for (const name of headPreviewNames(ctx, id, head)) keep.add(name);
  }
  const segDir = checkedSubdir(ctx, id, "segments");
  const renDir = checkedSubdir(ctx, id, "renders");
  const candidates: Array<{ kind: "segments" | "renders"; name: string; size: number; mtimeMs: number }> = [];
  if (segDir) {
    for (const entry of readdirSync(segDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !segmentName.test(entry.name)) continue;
      const info = statSync(join(segDir, entry.name), { throwIfNoEntry: false });
      if (info) candidates.push({ kind: "segments", name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
    }
  }
  if (renDir) {
    for (const entry of readdirSync(renDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !renderFileName.test(entry.name) || keep.has(entry.name)) continue;
      const info = statSync(join(renDir, entry.name), { throwIfNoEntry: false });
      if (info) candidates.push({ kind: "renders", name: entry.name, size: info.size, mtimeMs: info.mtimeMs });
    }
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const segSet = new Set<string>();
  const renSet = new Set<string>();
  let planned = 0;
  for (const c of candidates) {
    if (planned >= targetBytes) break;
    if (c.kind === "segments") segSet.add(c.name);
    else renSet.add(c.name);
    planned += c.size;
  }
  const claimed: string[] = [];
  if (segSet.size) claimed.push(...claimFromDir(ctx, id, segDir, "oldest cached render", name => segSet.has(name)));
  if (renSet.size) claimed.push(...claimFromDir(ctx, id, renDir, "oldest rendered preview", name => renSet.has(name)));
  return claimed;
}

/** Claim oldest entries in `proxies/` (on-demand chunks first, then full proxies by mtime) until `targetBytes` is reached. */
async function claimOldestProjectProxies(ctx: Ctx, id: string, targetBytes: number): Promise<string[]> {
  const dir = checkedSubdir(ctx, id, "proxies");
  if (!dir) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const candidates: Array<{ isDir: boolean; name: string; size: number; mtimeMs: number; priority: number }> = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory() && proxyDirName.test(entry.name)) {
      const size = await dirSize(full);
      const mtimeMs = latestTreeMtime(full);
      candidates.push({ isDir: true, name: entry.name, size, mtimeMs, priority: entry.name.startsWith("source-") ? 0 : 1 });
    } else if (entry.isFile() && proxyFileName.test(entry.name)) {
      const info = await lstatOf(full);
      if (info) candidates.push({ isDir: false, name: entry.name, size: info.size, mtimeMs: info.mtimeMs, priority: 2 });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority || a.mtimeMs - b.mtimeMs);
  const fileSet = new Set<string>();
  const dirSet = new Set<string>();
  let planned = 0;
  for (const c of candidates) {
    if (planned >= targetBytes) break;
    if (c.isDir) dirSet.add(c.name);
    else fileSet.add(c.name);
    planned += c.size;
  }
  if (!fileSet.size && !dirSet.size) return [];
  return ctx.db.transaction(() => {
    if (projectBusy(ctx, id)) return [];
    return claimFromDir(ctx, id, checkedSubdir(ctx, id, "proxies"), "oldest playback proxy", name => fileSet.has(name), name => dirSet.has(name));
  }, "immediate")();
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
    const minFree = opts.minFreeBytes ?? minFreeBytes(CRITICAL_DISK_BYTES, ctx.options.env);
    let removed = 0;
    let reclaimedBytes = 0;

    try {
      removed += sweepLeftovers(ctx, nowMs);
    } catch { /* Non-fatal. */ }

    const allProjects = ctx.db.prepare(
      "SELECT id, archived, deleted_at AS deletedAt, updated_at AS updatedAt FROM projects ORDER BY updated_at ASC",
    ).all() as Array<{ id: string; archived: number; deletedAt: string | null; updatedAt: string }>;
    const activeRows = allProjects.filter(p => p.deletedAt === null);
    const trashedRows = allProjects.filter(p => p.deletedAt !== null)
      .sort((a, b) => (a.deletedAt ?? "").localeCompare(b.deletedAt ?? ""));
    const liveProject = ctx.db.prepare("SELECT head, archived FROM projects WHERE id = ? AND deleted_at IS NULL");

    // Phase 1: Routine age-based safe pruning (stale renders, segments, proxies, and unreferenced graphic drafts).
    for (const p of activeRows) {
      const busy = p.id === opts.activeProjectId ? projectHasActiveMediaWork : projectBusy;
      if (busy(ctx, p.id)) continue;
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
          if (busy(ctx, p.id)) return [];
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
    const disk = opts.freeBytes !== undefined ? undefined : await libraryDisk(ctx);
    let free = opts.freeBytes ?? disk?.freeBytes;
    const maxCache = opts.maxCacheBytes !== undefined
      ? opts.maxCacheBytes
      : resolveCacheLimitBytes(ctx.settings().cacheLimitGb, disk);
    let cacheBytes = maxCache !== null ? await totalRebuildableCacheBytes(ctx, allProjects) : 0;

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

    const evictProject = async (id: string, scopes: StorageCacheScope[], allowTrashed = false) => {
      if (!needsRelief()) return;
      if (projectBusy(ctx, id)) return;
      if (!await sourcesAvailableForPruning(ctx, id)) return;
      let claimed: string[] = [];
      try {
        claimed = ctx.db.transaction(() => {
          if (!allowTrashed && !liveProject.get(id)) return [];
          if (projectBusy(ctx, id)) return [];
          return claimProjectCache(ctx, id, scopes);
        }, "immediate")();
      } catch {
        return;
      }
      if (claimed.length) {
        const res = await clearClaimedCache(ctx, id, claimed);
        removed += res.removed;
        reclaimedBytes += res.bytes;
        await noteFreed(res.bytes);
      }
    };

    let evictedForBudget = false;
    if (needsRelief()) {
      evictedForBudget = !isLowDisk() && isOverBudget();
      // Identify the warm project kept for fine-grained per-file LRU: either the active project
      // starting a job, or the most recently edited non-archived project on routine/settings runs.
      const newestActive = [...activeRows].reverse().find(p => !p.archived)?.id;
      const warmId = opts.activeProjectId ?? newestActive;

      const archivedOthers = activeRows.filter(p => p.archived && p.id !== warmId);
      const idleOthers = activeRows.filter(p => !p.archived && p.id !== warmId);

      // 1. Archived projects first (segments/renders/drafts, then proxies).
      for (const pass of [["segments", "renders", "unusedGraphics"], ["proxies"]] as StorageCacheScope[][]) {
        if (!needsRelief()) break;
        for (const p of archivedOthers) {
          if (!needsRelief()) break;
          await evictProject(p.id, pass);
        }
      }

      // 2. Rebuildable caches of trashed projects (keeps originals and DB rows intact so Restore still works).
      if (needsRelief()) {
        for (const p of trashedRows) {
          if (!needsRelief()) break;
          await evictProject(p.id, ["segments", "renders", "proxies"], true);
        }
      }

      // 3. Idle active projects, oldest updated_at first (segments/renders/drafts, then proxies).
      for (const pass of [["segments", "renders", "unusedGraphics"], ["proxies"]] as StorageCacheScope[][]) {
        if (!needsRelief()) break;
        for (const p of idleOthers) {
          if (!needsRelief()) break;
          await evictProject(p.id, pass);
        }
      }

      // 4. Warm / active project: per-file LRU trimming so hot segments and proxies stay warm as long as possible.
      if (needsRelief() && warmId) {
        const warmBusy = opts.activeProjectId === warmId ? projectHasActiveMediaWork : projectBusy;
        if (!warmBusy(ctx, warmId) && await sourcesAvailableForPruning(ctx, warmId)) {
          // 4a. Unreferenced graphic drafts first.
          try {
            const claimed = ctx.db.transaction(() => {
              if (!liveProject.get(warmId) || warmBusy(ctx, warmId)) return [];
              return claimProjectCache(ctx, warmId, ["unusedGraphics"]);
            }, "immediate")();
            if (claimed.length) {
              const res = await clearClaimedCache(ctx, warmId, claimed);
              removed += res.removed;
              reclaimedBytes += res.bytes;
              await noteFreed(res.bytes);
            }
          } catch { /* Non-fatal. */ }

          // 4b. Oldest segments & non-head renders by mtime (preserving current head full preview).
          if (needsRelief()) {
            const target = deficitBytes();
            let claimed: string[] = [];
            try {
              claimed = ctx.db.transaction(() => {
                const row = liveProject.get(warmId) as { head: string | null } | undefined;
                if (!row || warmBusy(ctx, warmId)) return [];
                return claimOldestProjectFiles(ctx, warmId, row.head, target, { keepHeadPreview: true });
              }, "immediate")();
            } catch {
              claimed = [];
            }
            if (claimed.length) {
              const res = await clearClaimedCache(ctx, warmId, claimed);
              removed += res.removed;
              reclaimedBytes += res.bytes;
              await noteFreed(res.bytes);
            }
          }

          // 4c. Still over budget or critically low: evict remaining segments & unowned renders (including head preview).
          if (needsRelief()) {
            let claimed: string[] = [];
            try {
              claimed = ctx.db.transaction(() => {
                if (!liveProject.get(warmId) || warmBusy(ctx, warmId)) return [];
                return claimProjectCache(ctx, warmId, ["segments", "renders"]);
              }, "immediate")();
            } catch {
              claimed = [];
            }
            if (claimed.length) {
              const res = await clearClaimedCache(ctx, warmId, claimed);
              removed += res.removed;
              reclaimedBytes += res.bytes;
              await noteFreed(res.bytes);
            }
          }

          // 4d. On scheduled/settings cleanup (not mid-job for an explicitly pinned activeProjectId),
          // trim oldest proxies file-by-file if caches still exceed the cap or disk is critically low.
          if (needsRelief() && opts.activeProjectId !== warmId) {
            try {
              const claimed = await claimOldestProjectProxies(ctx, warmId, deficitBytes());
              if (claimed.length) {
                const res = await clearClaimedCache(ctx, warmId, claimed);
                removed += res.removed;
                reclaimedBytes += res.bytes;
                await noteFreed(res.bytes);
              }
            } catch { /* Non-fatal. */ }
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

/** Whether the library volume currently has less than the critical free-space floor (4 GiB by default). */
export function isLibraryDiskCritical(ctx: Ctx): boolean {
  const threshold = minFreeBytes(CRITICAL_DISK_BYTES, ctx.options.env);
  if (threshold <= 0) return false;
  const disk = libraryDiskSync(ctx);
  return !!disk && disk.freeBytes < threshold;
}

/**
 * Called right before space-heavy operations (drawing a graphic, encoding a proxy, running a full preview/export):
 * if free disk space is below the critical threshold (4 GiB by default), automatically frees safe rebuildable caches first.
 */
export async function relieveDiskSpaceIfLow(ctx: Ctx, activeProjectId?: string): Promise<PruneResult | undefined> {
  const threshold = minFreeBytes(CRITICAL_DISK_BYTES, ctx.options.env);
  if (threshold <= 0) return undefined;
  const disk = await libraryDisk(ctx);
  if (!disk || disk.freeBytes >= threshold) return undefined;
  return pruneCaches(ctx, { activeProjectId, minFreeBytes: threshold, reason: "low_disk" });
}

/**
 * Trigger a debounced, non-blocking background cache check after heavy proxy or render writes so the
 * cache budget is enforced promptly without waiting for the 6-hour timer.
 */
export function maybePruneCacheInBackground(ctx: Ctx, activeProjectId?: string): void {
  if (ctx.shutdown.aborted) return;
  const setting = ctx.settings().cacheLimitGb;
  if (setting === "unlimited" && !isLibraryDiskCritical(ctx)) return;
  const nowMs = Date.now();
  const last = lastBackgroundPrune.get(ctx) ?? 0;
  if (nowMs - last < BACKGROUND_PRUNE_COOLDOWN_MS) return;
  lastBackgroundPrune.set(ctx, nowMs);
  void ctx.track(pruneCaches(ctx, { activeProjectId, reason: "cache_limit" }).catch(error => {
    ctx.log(`[storage] background cache check will retry: ${(error as Error).message}`);
  }));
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
    clearTimeout(initial);
    clearInterval(timer);
  };
}
