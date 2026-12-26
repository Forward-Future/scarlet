import { lstatSync, readdirSync, renameSync, statfsSync, type BigIntStats } from "node:fs";
import { lstat, readdir, rm, statfs } from "node:fs/promises";
import { basename, join } from "node:path";
import { setImmediate as yieldToEditor } from "node:timers/promises";
import { packedGraphicPath, resolveMediaFileAsync, seekableGraphicsSupported } from "@scarlet/render";
import type { StorageCacheScope, StorageDisk, StorageProject, StorageSelection, UnusedGraphicFile } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { engineIsAlive, type Ctx, type ProjectWork } from "../context.js";
import { OWED_RENDER } from "../dbMigrations.js";
import { conflict } from "../errors.js";
import { editorFirst } from "./editorFirst.js";
import { sweepLeftovers } from "./leftovers.js";
import { dependentMediaFiles, hasDependentMediaLinks } from "./mediaPath.js";
import { lastPlayed, NOTE_EVERY_MS } from "./playedFiles.js";
import { invalidateProjectSize } from "./projectSize.js";
import { runAttempts, runRoot } from "./runAttempts.js";
import { requestOf } from "./taskModels.js";
import { activeProjectUpload } from "./youtubePublish.js";

const GB = 1024 ** 3;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Keep room for a new editing session between scheduled passes.
const PLAYBACK_BUDGET = 20 * GB;
// Keep one prior completed full preview beside the current head so a quick undo stays warm without piling up dozens during long edits.
const KEEP_SUPERSEDED_FULL_PREVIEWS = 1;
// A file that plays on and on is noted only every so often: the last note of one still playing can be that old.
const SUPERSEDED_PREVIEW_GRACE_MS = NOTE_EVERY_MS + 15 * MINUTE;
// Leave freshly written previews untouched briefly so callers inspecting or comparing a render right after it finishes still find it.
const SUPERSEDED_PREVIEW_FRESH_MS = 2 * MINUTE;
const CACHE_BATCH = 64;
const PREVIEW_PAGE = 2_000;

/** Free disk space below which Settings warns the editor that the library drive is running low. */
export const LOW_DISK_BYTES = 10 * GB;
/** Free disk space below which Scarlet automatically trims rebuildable caches to avoid running out of space mid-job. */
export const CRITICAL_DISK_BYTES = 4 * GB;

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

/** Whether a project currently has a render queued or encoding, an active ingest, or an active source-cache worker. */
function projectHasActiveMediaWork(ctx: Ctx, id: string, runningOnly = false): boolean {
  // A library can have tens of thousands of finished previews and no work in progress.
  if (ctx.db.indexed(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM renders INDEXED BY renders_pending WHERE project_id=? AND state IN ('queued','running')${runningOnly ? " AND state='running'" : ""}) OR
    EXISTS (SELECT 1 FROM media m JOIN projects p ON p.id=m.project_id
      WHERE m.project_id=? AND m.status NOT IN ('ready','failed')
      AND p.deleted_at IS NULL AND p.media_paused=0)`, stmt => stmt.get(id, id))) return true;
  const ingestWorkers = ctx.db.prepare(`SELECT DISTINCT ingest_pid FROM media
    WHERE project_id=? AND status NOT IN ('ready','failed') AND ingest_pid IS NOT NULL`).all(id) as { ingest_pid: number }[];
  if (ingestWorkers.some(({ ingest_pid }) => engineIsAlive(ctx, ingest_pid))) return true;
  const cacheWorkers = ctx.db.prepare(`SELECT DISTINCT r.worker_pid FROM source_cache_requests r
    JOIN media m ON m.id=r.media_id WHERE m.project_id=? AND r.worker_pid IS NOT NULL`).all(id) as { worker_pid: number }[];
  return cacheWorkers.some(({ worker_pid }) => engineIsAlive(ctx, worker_pid));
}

/** Whether anything under way holds a project back from being cleared or purged, or from the `copy` asked about. A backup
 * doesn't wait for another one: neither changes anything here. */
export function projectBusy(ctx: Ctx, id: string, copy?: "move" | "backup"): boolean {
  const holding: ProjectWork[] = copy === "backup" ? ["work"] : ["work", "backup"];
  // A reading nobody waits for can itself wait for memory without end, and changes nothing a move or a backup compares
  // (`ProjectWork`): it holds nothing. It can have one of the project's files open, so a purge gives it a moment to let go.
  // Other engine instances also publish their jobs to this database.
  // Trashed projects cannot claim queued work. Preserve it for Restore, but
  // only an actual worker needs to delay permanently removing the project.
  // Tasks paused in `waiting_for_user` are idle until the editor replies — blocking cleanup there creates a Catch-22
  // when Scarlet pauses to ask the editor to free disk space.
  // A read for a rule isn't shown to the editor, and waits for as long as editing is paused: it holds nothing until it starts.
  // Neither are the checks of a finished edit. While editing is paused they hold only a move, which would lose them.
  const held = copy === "move" ? "" : "AND NOT (p.editing_paused = 1 AND t.kind IN ('watch_review_check','instruction_check'))";
  if (ctx.projectWorkPending(id, holding) || projectHasActiveMediaWork(ctx, id) || ctx.db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.project_id=?
      AND (t.state IN ('claimed','running') OR (p.deleted_at IS NULL AND t.state = 'queued' AND t.kind <> 'learning_check' ${held})))`).get(id)) return true;
  return false;
}

/** What holds the project a cleanup makes room for, which is at work itself: a render of it, or a backup copying it. */
const activeProjectBusy = (ctx: Ctx, id: string) => ctx.projectWorkPending(id, ["backup"]) || projectHasActiveMediaWork(ctx, id);

/** Whether a backup is copying a project, or a move is sending it to another computer or waits for that one to come back. */
export function beingCopied(ctx: Ctx, id: string): boolean {
  return ctx.projectWorkPending(id, ["backup"]) ||
    (!!ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_outgoing'").get() &&
      !!ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=?").get(id));
}

const unlessGone = (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
};
const lstatOf = (path: string) => lstat(path).catch(unlessGone);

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

// File ownership is determined by the database row, even if an older record disagrees about its id.
const storageAsset = (row: { id: string; json: string }): MediaAsset => ({ ...JSON.parse(row.json), id: row.id });

/**
 * Whether any of a project's recordings can't be found. Asked off the engine's thread: a linked recording may be on a
 * drive that takes seconds to wake, or a network share that has gone away. One the editor removed isn't looked for: no
 * version uses it, and its file may be gone for good.
 */
export async function missingSource(ctx: Ctx, id: string): Promise<boolean> {
  const rows = ctx.db.prepare("SELECT id, json FROM media WHERE project_id=? AND removed_at IS NULL").all(id) as { id: string; json: string }[];
  const media = rows.map(storageAsset);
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
    if (file) return !file.isFile() || file.size === 0;
    // Inspect a cold graphic in place. Listing storage or trimming previews must never unpack it.
    const archive = packedGraphicPath(dir, asset);
    const packed = archive && seekableGraphicsSupported() && await lstatOf(archive);
    return !packed || !packed.isFile() || packed.size === 0;
  }));
  return missing.includes(true);
}

// A section, the playback copy kept beside it (`playbackRemuxFile`, named by the section's own sound when it has one),
// a mixed sound or an encoded part of one (`keptParts`), and the loudness measured for the whole video (`resolveLoudness`).
const segmentName = /^(?:[a-f0-9]{64}\.mp4(?:\.flac-[0-9]+(?:-[0-9]+)?(?:\.section-[a-f0-9]{64})?\.mp4)?|(?:mix|program|part|section)-[a-f0-9]{64}\.m4a|loudness-[a-f0-9]{64}\.json)$/;

// Engine-written completed render outputs inside `renders/`: unique render IDs (`rnd_*.mp4`) or content-keyed `.mp4`s.
const renderFileName = /^(?:rnd_[A-Za-z0-9]+|[a-f0-9]{64}(?:-(?:mix\d+|pts\d+))*)\.mp4$/;

// Engine-written playback proxies, source pictures, recordings' decoded sound and chunk/checkpoint folders inside `proxies/`.
// Never matches `*.part.mp4` / `*.part.mov`.
const proxyFileName = /^(?:med_[A-Za-z0-9]+\.mp4|cached-[a-f0-9]{64}(?:-\d+)?\.(?:mp4|mov)|audio-[a-f0-9]{64}\.mp4|color-[a-f0-9]{64}\.json|decoded-[a-f0-9]{32}-[a-f0-9]{8}-[a-f0-9]{32}\.wav)$/;
const proxyDirName = /^(?:source-[a-f0-9]{64}|parts-v1-[a-f0-9]{64}(?:-\d+)?)$/;

// Agent-drawn graphic files inside `media/` and their source folders inside `graphics/`.
const singleFileName = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const graphicSourcePath = /^graphics\/(gfx_[A-Za-z0-9]+)\/index\.html$/;

/** Render output filenames still needed to finish a render, a save, or an upload. */
function protectedRenderNames(ctx: Ctx, id: string, keepExports = false): Set<string> {
  const uploading = activeProjectUpload(ctx, id)?.renderId ?? null;
  const rows = ctx.db.indexed(`SELECT id, key, json_extract(json, '$.path') AS path
    FROM renders INDEXED BY renders_owed
    WHERE project_id = ? AND ${OWED_RENDER}
      AND (? OR state IN ('queued', 'running') OR json_extract(json, '$.export.owner') IS NOT NULL OR json_extract(json, '$.youtubeUploadId') IS NOT NULL)
    UNION ALL SELECT id, key, json_extract(json, '$.path') FROM renders WHERE id = ? AND project_id = ?`,
    stmt => stmt.all(id, keepExports, uploading, id)) as Array<{ id: string; key: string; path: string | null }>;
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
 * User-imported media (which has no `graphic.source`) and linked files are never included, nor is a graphic whose file
 * another project links to.
 */
export function unusedGraphics(ctx: Ctx, id: string, opts?: { olderThanMs?: number; nowMs?: number }): UnusedGraphicFile[] {
  // Explicit cleanup already holds the write lock. Check all candidates in a single pass without releasing it.
  const pages = draftPages(ctx, id, opts);
  let page = pages.next();
  while (!page.done) page = pages.next();
  return page.value;
}

// Common generated media IDs share one streaming pass instead of per-candidate LIKE queries.
// Older or unusual IDs keep the exact LIKE fallback below.
const generatedMediaId = /^med_[a-z0-9]+$/i;
// Match SQLite's ASCII-only case folding (LIKE and COLLATE NOCASE) without folding non-ASCII letters.
const foldAscii = (value: string) => value.replace(/[A-Z]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 32));
// Positive lookahead catches overlapping quotes (e.g. '"med_a"med_b"'); dotAll + unicode matches any single code point
// like SQLite LIKE's '_', and explicit ASCII ranges avoid Unicode case folding.
const quotedGeneratedMediaId = /(?="[mM][eE][dD].([a-zA-Z0-9]+)")/gsu;
const MANY = Symbol("many");
const PENDING_TASK_STATES = "('queued', 'claimed', 'running', 'waiting_for_user')";

function timelineMentions(ctx: Ctx, id: string, mediaId: string) {
  return !!ctx.db.prepare("SELECT 1 FROM timeline_versions WHERE project_id = ? AND json LIKE ? LIMIT 1").get(id, `%"${mediaId}"%`);
}

function graphicCandidates(ctx: Ctx, id: string, opts: { olderThanMs?: number; nowMs?: number } | undefined,
  inTimeline: (mediaId: string) => boolean): UnusedGraphicFile[] {
  const mediaDir = checkedSubdir(ctx, id, "media");
  // A copy under way has listed them, and fails at its end when one is gone.
  if (!mediaDir || beingCopied(ctx, id)) return [];
  const rows = ctx.db.prepare(`SELECT m.id, m.json, m.created_at AS createdAt
    FROM media m
    WHERE m.project_id = ?
      AND m.status = 'ready'
      AND json_extract(m.json, '$.graphic.source') IS NOT NULL
      AND COALESCE(json_extract(m.json, '$.storage'), 'library') != 'linked'`).all(id) as
    Array<{ id: string; json: string; createdAt: string }>;
  if (!rows.length) return [];
  const graphicsDir = checkedSubdir(ctx, id, "graphics");

  const nowMs = opts?.nowMs ?? Date.now();
  const cutoffMs = opts?.olderThanMs ? nowMs - opts.olderThanMs : undefined;

  // After a restart the request a graphic was drawn for goes on as another run, which names the first. One drawn by a
  // model the request handed the work to waits for the request as well.
  const unfinishedCache = new Map<string, boolean>();
  const unfinishedRequest = (taskId: string): boolean => {
    if (unfinishedCache.has(taskId)) return unfinishedCache.get(taskId)!;
    const maker = ctx.repos.tasks.get(taskId);
    const active = !!maker && [...new Set([maker, requestOf(ctx, maker)])].some(task => {
      const { where, params } = runAttempts(task.projectId, runRoot(task));
      return ctx.repos.tasks.count(`${where} AND state IN ${PENDING_TASK_STATES}`, params) > 0;
    });
    unfinishedCache.set(taskId, active);
    return active;
  };

  // Filter age, path shape, and active-request ownership first so we only scan references for surviving candidates.
  const eligible: Array<{ row: (typeof rows)[number]; asset: MediaAsset; path: string; folded?: string }> = [];
  const wanted = new Set<string>();
  let hasNonStandard = false;
  for (const row of rows) {
    if (cutoffMs !== undefined) {
      const createdMs = Date.parse(row.createdAt);
      if (Number.isNaN(createdMs) || createdMs > cutoffMs) continue;
    }
    const asset = storageAsset(row);
    if (!asset.path || !singleFileName.test(asset.path) || basename(asset.path) !== asset.path) continue;
    if (asset.provenance?.taskId && unfinishedRequest(asset.provenance.taskId)) continue;
    if (generatedMediaId.test(row.id)) {
      const folded = foldAscii(row.id);
      wanted.add(folded);
      eligible.push({ row, asset, path: asset.path, folded });
    } else {
      hasNonStandard = true;
      eligible.push({ row, asset, path: asset.path });
    }
  }
  if (!eligible.length) return [];

  // Stream changes, notes (all states), and pending tasks at most once for all generated-ID candidates, stopping early
  // once every candidate has been accounted for.
  if (wanted.size) {
    const scanSources = [
      "SELECT json FROM changes WHERE project_id = ?",
      "SELECT json FROM notes WHERE project_id = ?",
      `SELECT json FROM tasks WHERE project_id = ? AND state IN ${PENDING_TASK_STATES}`,
    ];
    for (const sql of scanSources) {
      if (!wanted.size) break;
      for (const { json } of ctx.db.prepare(sql).iterate(id) as Iterable<{ json: unknown }>) {
        if (typeof json !== "string") continue;
        for (const match of json.matchAll(quotedGeneratedMediaId)) {
          if (wanted.delete("med_" + foldAscii(match[1]!)) && !wanted.size) break;
        }
        if (!wanted.size) break;
      }
    }
  }
  if (!wanted.size && !hasNonStandard) return [];

  const refChange = hasNonStandard ? ctx.db.prepare(`SELECT 1 FROM changes
    WHERE project_id = ? AND json LIKE ? LIMIT 1`) : undefined;
  const refNote = hasNonStandard ? ctx.db.prepare(`SELECT 1 FROM notes
    WHERE project_id = ? AND json LIKE ? LIMIT 1`) : undefined;
  const refPendingTask = hasNonStandard ? ctx.db.prepare(`SELECT 1 FROM tasks
    WHERE project_id = ? AND state IN ${PENDING_TASK_STATES} AND json LIKE ? LIMIT 1`) : undefined;
  const linkedTo = dependentMediaFiles(ctx);

  let packedOwners: { inProject: Map<string, string | typeof MANY>; global: Map<string, string | typeof MANY> } | undefined;
  const packedPathCollides = (ownerId: string, mediaFile: string, archive: string): boolean => {
    if (!packedOwners) {
      const inProject = new Map<string, string | typeof MANY>();
      const global = new Map<string, string | typeof MANY>();
      const record = (map: Map<string, string | typeof MANY>, key: string, entryId: string) => {
        const prev = map.get(key);
        if (prev === undefined) map.set(key, entryId);
        else if (prev !== entryId) map.set(key, MANY);
      };
      // Include all media rows (including soft-removed, non-ready, and trashed projects); packedGraphicPath always ends in .mov.zst.
      for (const entry of ctx.db.prepare(`SELECT id, project_id AS projectId, json_extract(json, '$.path') AS path
        FROM media
        WHERE json_type(json, '$.path') = 'text'
          AND json_extract(json, '$.path') LIKE '%.mov.zst'`).iterate() as
        Iterable<{ id: string | null; projectId: string; path: string }>) {
        if (entry.id === null) continue;
        const key = foldAscii(entry.path);
        if (entry.projectId === id) record(inProject, key, entry.id);
        record(global, key, entry.id);
      }
      packedOwners = { inProject, global };
    }
    const localOwner = packedOwners.inProject.get(foldAscii(mediaFile));
    if (localOwner !== undefined && localOwner !== ownerId) return true;
    const globalOwner = packedOwners.global.get(foldAscii(archive));
    return globalOwner !== undefined && globalOwner !== ownerId;
  };

  const out: UnusedGraphicFile[] = [];
  for (const { row, asset, path, folded } of eligible) {
    if (folded !== undefined) {
      if (!wanted.has(folded) || inTimeline(row.id)) continue;
    } else {
      const needle = `%"${row.id}"%`;
      if (refChange!.get(id, needle) || refNote!.get(id, needle) || refPendingTask!.get(id, needle) || inTimeline(row.id)) continue;
    }

    const movie = join(mediaDir, path);
    const original = lstatSync(movie, { throwIfNoEntry: false });
    const archive = packedGraphicPath(mediaDir, asset);
    const packed = archive ? lstatSync(archive, { throwIfNoEntry: false }) : undefined;
    // Only claim a single, unambiguous regular file. A restore may be publishing the movie right now.
    if (original && packed) continue;
    let mediaFile = path;
    if (!original) {
      if (!archive || !packed?.isFile() || !packed.size) continue;
      mediaFile = basename(archive);
      if (packedPathCollides(row.id, mediaFile, archive)) continue;
    } else if (!original.isFile() || linkedTo(movie)) continue;

    const match = asset.graphic?.source ? graphicSourcePath.exec(asset.graphic.source) : null;
    const graphicDir = match && graphicsDir && lstatSync(join(graphicsDir, match[1]!), { throwIfNoEntry: false })?.isDirectory()
      ? match[1]
      : undefined;
    out.push({ mediaId: row.id, mediaFile, ...(graphicDir && { graphicDir }) });
  }
  return out;
}

export async function storageProjects(ctx: Ctx): Promise<StorageProject[]> {
  const rows = ctx.db.prepare("SELECT id,name,updated_at AS updatedAt,deleted_at AS deletedAt FROM projects ORDER BY name COLLATE NOCASE,id").all() as (StorageSelection & { name: string; updatedAt: string })[];
  async function inspect(row: (typeof rows)[number]): Promise<StorageProject> {
    if (row.deletedAt) {
      return { ...row, segments: [], renders: [], proxies: [], unusedGraphics: [], busy: projectBusy(ctx, row.id), missingSource: false };
    }
    const [segments, outputs, proxies] = await Promise.all([
      listEntries(checkedSubdir(ctx, row.id, "segments"), name => segmentName.test(name)),
      listEntries(checkedSubdir(ctx, row.id, "renders"), name => renderFileName.test(name)),
      listEntries(checkedSubdir(ctx, row.id, "proxies"), name => proxyFileName.test(name), name => proxyDirName.test(name)),
    ]);
    // A project can retain years of render records even after its output folder was cleared.
    // Only look up protected names when the inventory actually found an output to check.
    const protectedRenders = outputs.length ? protectedRenderNames(ctx, row.id) : undefined;
    const renders = protectedRenders ? outputs.filter(name => !protectedRenders.has(name)) : outputs;
    const drafts = (await scanDrafts(ctx, row.id))?.files ?? [];
    const hasRebuildable = segments.length > 0 || renders.length > 0 || proxies.length > 0;
    return {
      ...row,
      segments,
      renders,
      proxies,
      unusedGraphics: drafts,
      busy: projectBusy(ctx, row.id),
      missingSource: hasRebuildable && await missingSource(ctx, row.id),
    };
  }

  // Overlap directory reads without opening the whole library at once. Promise.all
  // preserves the list order even when a linked source takes longer to answer.
  const result: StorageProject[] = [];
  const batchSize = 8;
  for (let i = 0; i < rows.length; i += batchSize) {
    result.push(...await Promise.all(rows.slice(i, i + batchSize).map(inspect)));
  }
  return result;
}

/** Permanent deletion would remove another project's source or the only confirmed copy of a move.
 * Trash cleanup also runs before device linking starts, including on libraries where it has never run. */
export function purgeBlockReason(ctx: Ctx, id: string, removing?: ReadonlySet<string>): string | undefined {
  if (ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_outgoing'").get() &&
      ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=? AND state='finishing'").get(id)) {
    return "The other computer hasn’t confirmed this move yet. Reconnect it before deleting the original.";
  }
  if (hasDependentMediaLinks(ctx, id, undefined, removing)) return "Another project still uses media in this folder. Relink that media before deleting the project.";
}

/** `sourceMissing` is what `missingSource` said of the project, asked before the transaction this check runs in. */
export function validateSelection(
  ctx: Ctx,
  selected: StorageSelection,
  sourceMissing = false,
  opts?: { allowBusy?: boolean; removing?: ReadonlySet<string> },
) {
  const current = ctx.db.prepare("SELECT deleted_at FROM projects WHERE id=?").get(selected.id) as { deleted_at: string | null } | undefined;
  if (!current || current.deleted_at !== selected.deletedAt) throw conflict("storage_changed", "The project changed. Rescan storage.");
  if (selected.deletedAt) {
    const reason = purgeBlockReason(ctx, selected.id, opts?.removing);
    if (reason) throw conflict("storage_protected", reason);
  }
  if (!(opts?.allowBusy && selected.deletedAt !== null) && projectBusy(ctx, selected.id)) {
    throw conflict("storage_busy", "Scarlet is working. Try again after the current jobs finish.");
  }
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
 * Claim the cached renders `clearClaimedCache` will delete, by renaming each out of the names renders look for. Called while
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
export function claimProjectCache(
  ctx: Ctx, id: string, scopes: readonly StorageCacheScope[] = ALL_CACHE_SCOPES, opts?: { automatic?: boolean },
): string[] {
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
    claimed.push(...claimFromDir(ctx, id, checkedSubdir(ctx, id, "proxies"), "the playback proxy",
      name => proxyFileName.test(name) && (!opts?.automatic || !requiredPlaybackProxy(ctx, id, name)), name => proxyDirName.test(name)));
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
  if (removed > 0) invalidateProjectSize(ctx, id);
  if (failed.length) ctx.log(`[storage] couldn't clear ${failed.length} cached ${failed.length === 1 ? "file" : "files"} of ${id}: ${failed[0]}`);
  return { removed, bytes };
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

/**
 * Measure the on-disk size of a trashed project folder without following symlinks and without double-counting
 * Unix hardlinks. Used by `GET /trash?sizes=1` so another linked computer (or a non-desktop caller) can show
 * how much space emptying Trash will free on this computer.
 */
export async function measureTrashedProjectSize(
  ctx: Ctx,
  id: string,
): Promise<{ bytes: number; files: number; estimated: boolean } | undefined> {
  let folder: string;
  try {
    folder = checkedProjectDir(ctx, id);
  } catch {
    return undefined;
  }
  const rootInfo = await lstatOf(folder);
  if (!rootInfo) return { bytes: 0, files: 0, estimated: false };
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return undefined;

  let bytes = 0;
  let files = 0;
  const links = new Map<string, bigint>();

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const info = await lstat(full, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (!info || info.isSymbolicLink() || !info.isFile()) continue;
        files += 1;
        if (info.nlink > 1n && info.ino !== 0n) {
          const key = `${info.dev}:${info.ino}`;
          const seen = (links.get(key) ?? 0n) + 1n;
          links.set(key, seen);
          if (seen < info.nlink) continue;
        }
        bytes += Number(info.size);
      }
    }
  };

  try {
    await walk(folder);
  } catch {
    return undefined;
  }
  // Logical file size does not account for APFS copy-on-write clones, so non-zero totals are estimated.
  return { bytes, files, estimated: bytes > 0 };
}

// ---------------------------------------------------------------------------
// Automatic safe cache pruning & pre-flight disk relief
// ---------------------------------------------------------------------------

export interface PruneOptions {
  nowMs?: number;
  /** Soft limit across the library's playback copies, sections and previews. */
  playbackBudgetBytes?: number;
  /** Target free bytes before stopping low-disk eviction. Defaults to `CRITICAL_DISK_BYTES` (4 GiB). */
  minFreeBytes?: number;
  /** Override current free bytes (for deterministic tests). */
  freeBytes?: number;
  /** Project currently starting a heavy operation (kept warm unless disk is still critically low). */
  activeProjectId?: string;
  reason?: "schedule" | "low_disk";
}

export interface PruneResult {
  removed: number;
  reclaimedBytes: number;
}

/** Keep the latest completed full preview of each of these heads (for SDR and HDR), so reopening stays instant. */
function keepCurrentPreviews(ctx: Ctx, projectId: string, heads: ReadonlyArray<string | null>, keep: Set<string>) {
  const rows = ctx.db.prepare(`SELECT id, key, version, json_extract(json, '$.path') AS path,
      COALESCE(json_extract(json, '$.hdrPreview'), 0) AS hdr
    FROM renders
    WHERE project_id = ? AND version IN (SELECT value FROM json_each(?)) AND kind = 'full' AND state = 'done'
      AND COALESCE(json_extract(json, '$.quality'), 'preview') = 'preview'
    ORDER BY created_at DESC`).all(projectId, JSON.stringify(heads)) as Array<{ id: string; key: string; version: string; path: string | null; hdr: number }>;
  const seen = new Set<string>();
  for (const row of rows) {
    const preview = `${row.hdr} ${row.version}`;
    if (seen.has(preview)) continue;
    seen.add(preview);
    keep.add(`${row.id}.mp4`);
    keep.add(`${row.key}.mp4`);
    if (row.path) keep.add(basename(row.path));
  }
}

function supersededFullPreviewNames(ctx: Ctx, projectId: string, head: string | null): string[] {
  const keep = protectedRenderNames(ctx, projectId, true);
  // Newer previews of the mix being edited supersede nothing of the others: each stands where it was left.
  const mixes = ctx.db.prepare("SELECT head FROM cut_branches WHERE project_id = ?").all(projectId) as { head: string | null }[];
  keepCurrentPreviews(ctx, projectId, [head, ...mixes.map(mix => mix.head)], keep);
  const rows = ctx.db.prepare(`SELECT id, key, json_extract(json, '$.path') AS path
    FROM renders
    WHERE project_id = ? AND kind = 'full' AND state = 'done'
      AND COALESCE(json_extract(json, '$.quality'), 'preview') = 'preview'
    ORDER BY created_at DESC, rowid DESC`).all(projectId) as Array<{ id: string; key: string; path: string | null }>;
  const keptSuperseded = new Set<string>();
  const candidates = new Set<string>();
  for (const row of rows) {
    const names = [`${row.id}.mp4`, `${row.key}.mp4`, ...(row.path ? [basename(row.path)] : [])];
    if (names.some(name => keep.has(name))) continue;
    const file = row.path ? basename(row.path) : `${row.id}.mp4`;
    if (!renderFileName.test(file) || keptSuperseded.has(file)) continue;
    if (keptSuperseded.size < KEEP_SUPERSEDED_FULL_PREVIEWS) {
      keptSuperseded.add(file);
      for (const name of names) keep.add(name);
      continue;
    }
    candidates.add(file);
  }
  return [...candidates];
}

/**
 * Remove completed full-timeline preview files superseded by newer versions during a long edit, even while an edit
 * task is active. Keeps the current preview of every mix (SDR and HDR), the newest superseded preview for quick undo,
 * any preview the editor played recently, and every protected/export/upload output.
 */
export async function trimSupersededFullPreviews(ctx: Ctx, id: string, nowMs = Date.now()): Promise<PruneResult> {
  const empty: PruneResult = { removed: 0, reclaimedBytes: 0 };
  if (pauseBudgetScan(ctx) || beingCopied(ctx, id) || activeProjectUpload(ctx, id)) return empty;
  const project = ctx.db.prepare("SELECT head FROM projects WHERE id = ? AND deleted_at IS NULL").get(id) as { head: string | null } | undefined;
  if (!project) return empty;
  const dir = checkedSubdir(ctx, id, "renders");
  if (!dir) return empty;
  const names = supersededFullPreviewNames(ctx, id, project.head);
  if (!names.length) return empty;
  const played = lastPlayed(ctx, nowMs);
  const recentCutoff = nowMs - SUPERSEDED_PREVIEW_GRACE_MS;
  const freshCutoff = nowMs - SUPERSEDED_PREVIEW_FRESH_MS;
  const isRecent = (info: Parameters<typeof played>[0]) => played(info) > recentCutoff || Number(info.mtimeMs) > freshCutoff;
  const existing: Array<{ name: string; bytes: number }> = [];
  for (let i = 0; i < names.length; i += CACHE_BATCH) {
    if (pauseBudgetScan(ctx)) return empty;
    await Promise.all(names.slice(i, i + CACHE_BATCH).map(async name => {
      const info = await lstat(join(dir, name), { bigint: true }).catch(unlessGone);
      if (!info?.isFile() || isRecent(info)) return;
      existing.push({ name, bytes: Number(info.size) });
    }));
  }
  if (!existing.length || !await sourcesAvailableForPruning(ctx, id)) return empty;
  const claimed = ctx.db.transaction(() => {
    const live = ctx.db.prepare("SELECT head FROM projects WHERE id = ? AND deleted_at IS NULL").get(id) as { head: string | null } | undefined;
    if (!live || beingCopied(ctx, id) || activeProjectUpload(ctx, id)) return [];
    const currentDir = checkedSubdir(ctx, id, "renders");
    if (!currentDir) return [];
    const eligible = new Set(supersededFullPreviewNames(ctx, id, live.head));
    const paths: string[] = [];
    for (const file of existing) {
      if (!eligible.has(file.name)) continue;
      const src = join(currentDir, file.name);
      const dst = join(currentDir, CLAIMED + file.name);
      try {
        const info = lstatSync(src, { bigint: true });
        if (!info.isFile() || Number(info.size) !== file.bytes || isRecent(info)) continue;
        renameSync(src, dst);
        paths.push(dst);
      } catch { /* Open on Windows, gone, or changed since the scan. */ }
    }
    return paths;
  }, "immediate")();
  if (!claimed.length) return empty;
  const cleared = await clearClaimedCache(ctx, id, claimed);
  if (cleared.removed > 0) {
    ctx.log(`[storage] trimmed superseded previews project=${id} files=${cleared.removed} reclaimed_mb=${(cleared.bytes / (1024 * 1024)).toFixed(1)}`);
  }
  return { removed: cleared.removed, reclaimedBytes: cleared.bytes };
}

const fullPreviewTrims = new WeakMap<Ctx, Set<string>>();
/** Background-trim older full previews after a new full preview finishes, without blocking the render queue. */
export function scheduleFullPreviewTrim(ctx: Ctx, projectId: string): void {
  if (pauseBudgetScan(ctx)) return;
  let pending = fullPreviewTrims.get(ctx);
  if (!pending) fullPreviewTrims.set(ctx, pending = new Set());
  if (pending.has(projectId)) return;
  pending.add(projectId);
  void ctx.track(trimSupersededFullPreviews(ctx, projectId).catch(error => {
    ctx.log(`[storage] trimming old previews of ${projectId} will retry: ${(error as Error).message}`);
  }).finally(() => {
    pending!.delete(projectId);
  }));
}

function renderRetention(ctx: Ctx, projectId: string, head: string | null) {
  const keep = protectedRenderNames(ctx, projectId);
  keepCurrentPreviews(ctx, projectId, [head], keep);

  // Track which render filenames belong to completed exports (kept up to 7 days, or 1 day if superseded by a newer export).
  const exportRows = ctx.db.prepare(`SELECT id, key, json_extract(json, '$.path') AS path,
      COALESCE(json_extract(json, '$.quality'), 'delivery') AS quality, created_at AS createdAt
    FROM renders
    WHERE project_id = ? AND kind = 'export' AND state = 'done'
      AND json_extract(json, '$.export.owner') IS NULL
    ORDER BY created_at DESC`).all(projectId) as
    Array<{ id: string; key: string; path: string | null; quality: string; createdAt: string }>;
  const newestByQuality = new Set<string>();
  const exportRetention = new Map<string, number>();
  for (const row of exportRows) {
    const isNewest = !newestByQuality.has(row.quality);
    newestByQuality.add(row.quality);
    const maxAge = isNewest ? 7 * DAY : 1 * DAY;
    for (const candidate of [`${row.id}.mp4`, `${row.key}.mp4`, ...(row.path ? [basename(row.path)] : [])]) {
      if (!exportRetention.has(candidate)) exportRetention.set(candidate, maxAge);
    }
  }

  return (name: string) => keep.has(name) ? Infinity : exportRetention.get(name) ?? 3 * DAY;
}

function databaseRevision(ctx: Ctx) {
  return (ctx.db.prepare("SELECT total_changes() || ':' || data_version AS revision FROM pragma_data_version").get() as { revision: string }).revision;
}

/** One pass over saved timelines for all candidate graphics, in small pages. */
function* draftPages(ctx: Ctx, id: string, age?: { olderThanMs?: number; nowMs?: number }): Generator<void, UnusedGraphicFile[]> {
  // Older, nonstandard IDs keep the original query. The common generated IDs share one scan.
  const drafts = graphicCandidates(ctx, id, age, key => !generatedMediaId.test(key) && timelineMentions(ctx, id, key));
  if (!drafts.length) return [];
  const remaining = new Set(drafts.filter(d => generatedMediaId.test(d.mediaId)).map(d => d.mediaId.toLowerCase()));
  let cursor = "";
  while (remaining.size) {
    // The extra row is the first key of the next page. The composite primary key serves both bounds.
    const page = ctx.db.prepare(`SELECT version, json FROM timeline_versions
      WHERE project_id = ? AND version >= ? ORDER BY version LIMIT 17`).all(id, cursor) as { version: string; json: string }[];
    const next = page.length === 17 ? page.pop() : undefined;
    for (const { json } of page) {
      // Match the existing SQL LIKE check, including its case folding and single-character underscore.
      for (const match of json.matchAll(/"med.([a-z0-9]+)"/gisu)) remaining.delete("med_" + match[1]!.toLowerCase());
      if (!remaining.size) break;
    }
    if (!next || !remaining.size) break;
    cursor = next.version;
    yield;
  }
  return drafts.filter(d => !generatedMediaId.test(d.mediaId) || remaining.has(d.mediaId.toLowerCase()));
}

/** Inventory and background pruning release the read lock between pages. Discard a scan interrupted by edits. */
async function scanDrafts(ctx: Ctx, id: string, age?: { olderThanMs: number; nowMs: number }) {
  const revision = databaseRevision(ctx);
  const pages = draftPages(ctx, id, age);
  while (!ctx.shutdown.aborted && databaseRevision(ctx) === revision) {
    const page = pages.next();
    if (page.done) return page.value.length ? { revision, files: page.value } : undefined;
    await yieldToEditor();
  }
}

/** Discover old files off the engine thread. Never walk the directory inside a write transaction. */
async function oldRenders(ctx: Ctx, id: string, nowMs: number) {
  const dir = checkedSubdir(ctx, id, "renders");
  const old: { name: string; mtimeMs: number }[] = [];
  if (!dir) return old;
  const names = await listEntries(dir, name => renderFileName.test(name));
  for (let i = 0; i < names.length; i += CACHE_BATCH) {
    if (ctx.shutdown.aborted) return [];
    await Promise.all(names.slice(i, i + CACHE_BATCH).map(async name => {
      const info = await lstatOf(join(dir, name));
      if (info?.isFile() && nowMs - info.mtimeMs >= DAY) old.push({ name, mtimeMs: info.mtimeMs });
    }));
  }
  return old;
}

const activePrunes = new WeakMap<Ctx, Promise<PruneResult>>();

/** A drive that cannot be checked may hold the only original. Keep this project's caches until it is available. */
async function sourcesAvailableForPruning(ctx: Ctx, id: string): Promise<boolean> {
  try {
    return !await missingSource(ctx, id);
  } catch (error) {
    ctx.log(`[storage] kept the cache of ${id}: couldn't check the originals: ${(error as Error).message}`);
    return false;
  }
}

type PlaybackFolder = "segments" | "renders" | "proxies";
type PlaybackFile = { name: string; used: number; bytes: number };

function pauseBudgetScan(ctx: Ctx) {
  return ctx.shutdown.aborted || editorFirst.editorActive();
}

/** A playback render can be a hard link to a section. Only the last link releases its bytes. */
function playbackBytes(info: BigIntStats, links: Map<string, number>) {
  if (info.nlink === 1n || !info.ino) return Number(info.size);
  const key = info.dev + ":" + info.ino;
  const remaining = (links.get(key) ?? Number(info.nlink)) - 1;
  links.set(key, remaining);
  return remaining === 0 ? Number(info.size) : 0;
}

/** Older recordings play this file directly. Without it the player can only try the original, which may not decode. */
function requiredPlaybackProxy(ctx: Ctx, id: string, name: string) {
  return name.startsWith("med_") && !!ctx.db.prepare(`SELECT 1 FROM media
    WHERE id = ? AND project_id = ? AND json_extract(json, '$.previewMode') IS NULL`).get(basename(name, ".mp4"), id);
}

/** Read recognized finished files only. Keep the working set to one folder, with bounded async disk reads. */
async function playbackFiles(ctx: Ctx, id: string, folder: PlaybackFolder, nowMs: number, played: (info: BigIntStats) => number, measure?: Map<string, number>) {
  const dir = checkedSubdir(ctx, id, folder);
  if (!dir) return;
  const pattern = folder === "segments" ? segmentName : folder === "renders" ? renderFileName : proxyFileName;
  const names = await listEntries(dir, name => pattern.test(name));
  if (!names.length) return;
  let previews: Set<string> | undefined;
  if (folder === "renders") {
    // A finished export can share an earlier preview's bytes. Exclude it even after the save has finished.
    const keep = protectedRenderNames(ctx, id, true);
    previews = new Set();
    // A project can have tens of thousands of finished previews. A few thousand at a time never hold the engine.
    let rows: { path: string }[], after = "";
    do {
      rows = ctx.db.indexed(`SELECT json_extract(json, '$.path') AS path FROM renders INDEXED BY renders_files
        WHERE project_id = ? AND state = 'done' AND kind IN ('full', 'segment', 'playback')
          AND json_extract(json, '$.quality') = 'preview' AND json_extract(json, '$.path') > ?
        ORDER BY json_extract(json, '$.path') LIMIT ${PREVIEW_PAGE}`, stmt => stmt.all(id, after)) as { path: string }[];
      for (const { path } of rows) if (!keep.has(path)) previews.add(path);
      after = rows.at(-1)?.path ?? after;
      await yieldToEditor();
    } while (rows.length === PREVIEW_PAGE);
  }
  const cutoff = nowMs - (folder === "proxies" ? DAY : HOUR);
  const cold: PlaybackFile[] = [];
  let bytes = 0;
  for (let i = 0; i < names.length; i += CACHE_BATCH) {
    if (pauseBudgetScan(ctx)) return;
    await Promise.all(names.slice(i, i + CACHE_BATCH).map(async name => {
      if (previews && !previews.has(name)) return;
      if (folder === "proxies" && requiredPlaybackProxy(ctx, id, name)) return;
      const info = await lstat(join(dir, name), { bigint: true }).catch(unlessGone);
      if (!info?.isFile() || !info.size) return;
      if (measure) bytes += playbackBytes(info, measure);
      const used = Math.max(Number(info.atimeMs), Number(info.mtimeMs), played(info));
      if (used <= cutoff && (!measure || !cold.length)) cold.push({ name, used, bytes: Number(info.size) });
    }));
  }
  return { bytes, cold };
}

/** Old projects first, and source playback copies last: those take the longest to rebuild. */
async function trimPlaybackCache(ctx: Ctx, projects: { id: string }[], nowMs: number, limit: number, shortfall: number, activeId?: string) {
  const result = { removed: 0, reclaimedBytes: 0 };
  const candidates: { id: string; folder: PlaybackFolder }[] = [];
  const played = lastPlayed(ctx, nowMs);
  let total = 0;
  for (const { id } of projects) {
    const links = new Map<string, number>();
    for (const folder of ["segments", "renders", "proxies"] as const) {
      if (pauseBudgetScan(ctx)) return result;
      const files = await playbackFiles(ctx, id, folder, nowMs, played, links).catch(() => undefined);
      if (!files) continue;
      total += files.bytes;
      if (files.cold.length && id !== activeId) candidates.push({ id, folder });
    }
  }
  if (total <= limit && !shortfall) return result;
  const target = Math.max(0, Math.min(total > limit ? Math.floor(limit * 0.8) : total, total - shortfall));
  const live = ctx.db.prepare("SELECT head FROM projects WHERE id = ? AND deleted_at IS NULL");
  candidates.sort((a, b) => Number(a.folder === "proxies") - Number(b.folder === "proxies"));
  for (const { id, folder } of candidates) {
    if (total <= target || pauseBudgetScan(ctx)) break;
    if (projectBusy(ctx, id) || activeProjectUpload(ctx, id)) continue;
    const files = await playbackFiles(ctx, id, folder, nowMs, played).catch(() => undefined);
    if (!files?.cold.length || !await sourcesAvailableForPruning(ctx, id)) continue;
    files.cold.sort((a, b) => a.used - b.used || a.name.localeCompare(b.name));
    let protectedRenders: { revision: string; names: Set<string> } | undefined;
    for (let i = 0; i < files.cold.length && total > target; i += CACHE_BATCH) {
      if (pauseBudgetScan(ctx)) return result;
      // Recheck ownership and age under the same write lock that starts renders. Never walk a folder under it.
      const claimed = ctx.db.transaction(() => {
        const project = live.get(id) as { head: string | null } | undefined;
        if (!project || projectBusy(ctx, id) || activeProjectUpload(ctx, id)) return;
        const dir = checkedSubdir(ctx, id, folder);
        if (!dir) return;
        if (folder === "renders") {
          // Re-read render ownership only after a change by this engine or another one on the same library.
          const revision = databaseRevision(ctx);
          if (revision !== protectedRenders?.revision) {
            protectedRenders = { revision, names: protectedRenderNames(ctx, id, true) };
            keepCurrentPreviews(ctx, id, [project.head], protectedRenders.names);
          }
        }
        const links = new Map<string, number>();
        let needed = total - target;
        let shared = 0;
        const paths: string[] = [];
        for (const file of files.cold.slice(i, i + CACHE_BATCH)) {
          if (needed <= 0) break;
          if (protectedRenders?.names.has(file.name)) continue;
          if (folder === "proxies" && requiredPlaybackProxy(ctx, id, file.name)) continue;
          const src = join(dir, file.name);
          const dst = join(dir, CLAIMED + file.name);
          try {
            const info = lstatSync(src, { bigint: true });
            if (!info.isFile() || Number(info.size) !== file.bytes || Math.max(Number(info.atimeMs), Number(info.mtimeMs), played(info)) > file.used) continue;
            renameSync(src, dst);
            paths.push(dst);
            const released = playbackBytes(info, links);
            needed -= released;
            shared += file.bytes - released;
          } catch { /* Open on Windows, gone, or changed since the scan. */ }
        }
        return { paths, shared };
      }, "immediate")();
      if (!claimed) break;
      const cleared = await clearClaimedCache(ctx, id, claimed.paths);
      const freed = Math.max(0, cleared.bytes - claimed.shared);
      total -= freed;
      result.removed += cleared.removed;
      result.reclaimedBytes += freed;
    }
  }
  return result;
}

/**
 * Safely prune stale temporary files, old previews/already-saved exports, and unreferenced graphic drafts.
 * When disk space is critically low (< `minFreeBytes`), also evicts rebuildable caches from least-recently-used
 * idle projects until enough space is free. Never touches source footage, active renders/exports, or projects with
 * missing linked media.
 */
export async function pruneCaches(ctx: Ctx, opts: PruneOptions = {}): Promise<PruneResult> {
  const existing = activePrunes.get(ctx);
  if (existing && opts.freeBytes === undefined && opts.nowMs === undefined) return existing;

  const job = (async (): Promise<PruneResult> => {
    const nowMs = opts.nowMs ?? Date.now();
    const minFree = opts.minFreeBytes ?? CRITICAL_DISK_BYTES;
    let removed = 0;
    let reclaimedBytes = 0;

    try {
      removed += await sweepLeftovers(ctx, nowMs);
    } catch { /* Non-fatal. */ }

    const projects = ctx.db.prepare("SELECT id FROM projects WHERE deleted_at IS NULL ORDER BY updated_at ASC").all() as { id: string }[];
    const liveProject = ctx.db.prepare("SELECT head FROM projects WHERE id = ? AND deleted_at IS NULL");

    // Phase 1: Routine age-based safe pruning (stale previews, old saved exports, unreferenced graphic drafts > 1h).
    for (const p of projects) {
      const busy = p.id === opts.activeProjectId ? activeProjectBusy : projectBusy;
      if (busy(ctx, p.id)) continue;
      try {
        const old = await oldRenders(ctx, p.id, nowMs);
        if (ctx.shutdown.aborted || busy(ctx, p.id)) continue;
        const draftAge = { olderThanMs: HOUR, nowMs };
        const drafts = await scanDrafts(ctx, p.id, draftAge);
        let revision = databaseRevision(ctx);
        const project = liveProject.get(p.id) as { head: string | null } | undefined;
        if (!project) continue;
        let retention = old.length ? renderRetention(ctx, p.id, project.head) : () => Infinity;
        const stale = old.filter(file => nowMs - file.mtimeMs >= retention(file.name));
        // Only wake external drives for a real candidate, then recheck both ownership and files under lock.
        if ((!stale.length && !drafts) || !await sourcesAvailableForPruning(ctx, p.id)) continue;
        for (let i = 0; i < Math.max(1, stale.length); i += CACHE_BATCH) {
          if (ctx.shutdown.aborted || (i > 0 && !await sourcesAvailableForPruning(ctx, p.id))) break;
          const claimed = ctx.db.transaction(() => {
            const current = liveProject.get(p.id) as { head: string | null } | undefined;
            if (!current || busy(ctx, p.id)) return;
            const paths: string[] = [];
            const dir = checkedSubdir(ctx, p.id, "renders");
            if (dir && stale.length) {
              // A new preview, owner or upload on either engine invalidates the earlier retention decisions.
              const latest = databaseRevision(ctx);
              if (revision !== latest || project.head !== current.head) {
                retention = renderRetention(ctx, p.id, current.head);
                revision = latest;
              }
              for (const { name, mtimeMs } of stale.slice(i, i + CACHE_BATCH)) {
                const src = join(dir, name);
                const dst = join(dir, CLAIMED + name);
                try {
                  const info = lstatSync(src, { throwIfNoEntry: false });
                  if (!info?.isFile() || info.mtimeMs !== mtimeMs || nowMs - info.mtimeMs < retention(name)) continue;
                  renameSync(src, dst);
                  paths.push(dst);
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                    ctx.log(`[storage] kept stale render ${name} of ${p.id}: ${(error as Error).message}`);
                }
              }
            }
            // Never trust a scan across a write by either engine. Recheck the surviving files and
            // ownership under lock, and leave changed history for the next cleanup.
            if (i === 0 && drafts && drafts.revision === databaseRevision(ctx)) {
              const ids = new Set(drafts.files.map(file => file.mediaId));
              const verified = graphicCandidates(ctx, p.id, draftAge, key => !ids.has(key));
              if (verified.length) paths.push(...claimUnusedGraphics(ctx, p.id, verified));
            }
            return paths;
          }, "immediate")();
          if (!claimed) break;
          const res = await clearClaimedCache(ctx, p.id, claimed);
          removed += res.removed;
          reclaimedBytes += res.bytes;
        }
      } catch {
        continue;
      }
    }

    // Keep the full library scan out of preflight checks on the path to a render or export.
    if (opts.reason !== "low_disk" && !pauseBudgetScan(ctx)) {
      // On a drive that is filling up, give back what brings it out of the warning, the longest unused first.
      const room = opts.freeBytes ?? (await libraryDisk(ctx))?.freeBytes ?? Infinity;
      const trimmed = await trimPlaybackCache(ctx, projects, nowMs, opts.playbackBudgetBytes ?? PLAYBACK_BUDGET,
        Math.max(0, LOW_DISK_BYTES - room), opts.activeProjectId);
      removed += trimmed.removed;
      reclaimedBytes += trimmed.reclaimedBytes;
    }

    // Phase 2: Low-disk LRU relief across idle projects (segments + renders + unused graphics, then proxies if still low).
    let free = opts.freeBytes ?? (await libraryDisk(ctx))?.freeBytes;
    const refreshFree = async (justFreed: number) => {
      if (opts.freeBytes !== undefined) {
        free = (free ?? 0) + justFreed;
      } else {
        free = (await libraryDisk(ctx))?.freeBytes;
      }
    };

    if (free !== undefined && free < minFree) {
      const idleOthers = projects.filter(p => p.id !== opts.activeProjectId);
      for (const pass of [["segments", "renders", "unusedGraphics"], ["proxies"]] as StorageCacheScope[][]) {
        if (free !== undefined && free >= minFree) break;
        for (const p of idleOthers) {
          if (free !== undefined && free >= minFree) break;
          if (projectBusy(ctx, p.id)) continue;
          if (!await sourcesAvailableForPruning(ctx, p.id)) continue;
          let claimed: string[] = [];
          try {
            claimed = ctx.db.transaction(() => {
              if (!liveProject.get(p.id) || projectBusy(ctx, p.id)) return [];
              return claimProjectCache(ctx, p.id, pass, { automatic: true });
            }, "immediate")();
          } catch {
            continue;
          }
          if (claimed.length) {
            const res = await clearClaimedCache(ctx, p.id, claimed);
            removed += res.removed;
            reclaimedBytes += res.bytes;
            await refreshFree(res.bytes);
          }
        }
      }

      // Still critically low: trim rebuildable segments and finished unowned renders of the active project if no render is running.
      if (free !== undefined && free < minFree && opts.activeProjectId) {
        const activeId = opts.activeProjectId;
        // A queued export may be waiting for this very cleanup. It has no open cache files.
        // Recheck running workers under the write lock and still protect every owned output.
        const busy = () => projectHasActiveMediaWork(ctx, activeId, opts.reason === "low_disk");
        if (!busy() && await sourcesAvailableForPruning(ctx, activeId)) {
          let claimed: string[] = [];
          try {
            claimed = ctx.db.transaction(() => {
              if (!liveProject.get(activeId) || busy()) return [];
              // A backup may have yet to copy the finished export.
              return claimProjectCache(ctx, activeId, ctx.projectWorkPending(activeId, ["backup"]) ? ["segments"] : ["segments", "renders"]);
            }, "immediate")();
          } catch {
            claimed = [];
          }
          if (claimed.length) {
            const res = await clearClaimedCache(ctx, activeId, claimed);
            removed += res.removed;
            reclaimedBytes += res.bytes;
            await refreshFree(res.bytes);
          }
        }
      }
    }

    if (removed > 0) {
      const mb = (reclaimedBytes / (1024 * 1024)).toFixed(1);
      ctx.log(`[storage] auto-pruned files=${removed} reclaimed_mb=${mb} reason=${opts.reason ?? "schedule"}`);
    }
    return { removed, reclaimedBytes };
  })();

  if (opts.freeBytes === undefined && opts.nowMs === undefined) {
    const tracked = job.finally(() => {
      if (activePrunes.get(ctx) === tracked) activePrunes.delete(ctx);
    });
    activePrunes.set(ctx, tracked);
    return tracked;
  }
  return job;
}

/** Whether the library volume currently has less than `CRITICAL_DISK_BYTES` (4 GiB) free. */
export function isLibraryDiskCritical(ctx: Ctx): boolean {
  const disk = libraryDiskSync(ctx);
  return !!disk && disk.freeBytes < CRITICAL_DISK_BYTES;
}

/**
 * Called right before space-heavy operations (drawing a graphic, running a full preview/export): if free disk space is
 * below `CRITICAL_DISK_BYTES` (4 GiB), automatically frees safe rebuildable caches first.
 */
export async function relieveDiskSpaceIfLow(ctx: Ctx, activeProjectId?: string): Promise<PruneResult | undefined> {
  const disk = await libraryDisk(ctx);
  if (!disk || disk.freeBytes >= CRITICAL_DISK_BYTES) return undefined;
  return pruneCaches(ctx, { activeProjectId, minFreeBytes: CRITICAL_DISK_BYTES, reason: "low_disk" });
}

const lowDiskTrims = new WeakMap<Ctx, number>();
/**
 * Scarlet's own work is filling a drive that is already low: trim what hasn't been used lately now, not at the next
 * scheduled pass, up to six hours away. At most every half hour, since one that finds nothing to trim reads every folder.
 */
export function trimForLowDisk(ctx: Ctx, freeBytes: number, nowMs = Date.now()) {
  if (nowMs - (lowDiskTrims.get(ctx) ?? -Infinity) < HOUR / 2 || pauseBudgetScan(ctx)) return;
  lowDiskTrims.set(ctx, nowMs);
  void ctx.track(pruneCaches(ctx, { reason: "schedule", freeBytes }).catch(error => {
    ctx.log(`[storage] trimming caches for a low drive will retry: ${(error as Error).message}`);
  }));
}

/**
 * After an edit finishes changing a project, run a throttled scheduled cleanup once the project is idle so long
 * edits trim excess playback cache promptly instead of waiting up to six hours.
 */
const postEditTrims = new WeakMap<Ctx, number>();
export function trimAfterEdit(ctx: Ctx, projectId: string, nowMs = Date.now()) {
  if (nowMs - (postEditTrims.get(ctx) ?? -Infinity) < HOUR / 2 || pauseBudgetScan(ctx) || activePrunes.has(ctx) || projectBusy(ctx, projectId)) return;
  postEditTrims.set(ctx, nowMs);
  void ctx.track(pruneCaches(ctx, { reason: "schedule" }).catch(error => {
    ctx.log(`[storage] automatic cache cleanup after edit will retry: ${(error as Error).message}`);
  }));
}

/** Run routine safe cache pruning shortly after startup and every 6 hours thereafter. */
export function scheduleCachePrune(ctx: Ctx): () => void {
  const run = () => {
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
