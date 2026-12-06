import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import type { FolderVideoItem, VideoFolderEntry, VideoFoldersResponse } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { errorMessage } from "../util.js";
import { isVideoFile } from "./folderMedia.js";
import { isEditorMedia } from "./libraryMedia.js";
import { cloneOrSteadyCopy, tryCloneFile } from "./steadyCopy.js";

const IGNORED_DIRS = new Set([
  "__macosx",
  "$recycle.bin",
  "system volume information",
  "node_modules",
  ".git",
  ".trash",
  ".trashes",
]);
const BUNDLE_DIR_EXTS = new Set([
  ".app",
  ".photoslibrary",
  ".fcpbundle",
  ".imovielibrary",
  ".logicx",
  ".pkg",
  ".framework",
  ".bundle",
  ".xcodeproj",
  ".xcworkspace",
]);

const MAX_DEPTH = 6;
const MAX_ENTRIES_PER_FOLDER = 5_000;
const MAX_VIDEOS = 500;
const PROBE_BUDGET_MS = 1_500;
const PROBE_MAX_NEW = 24;
const PROBE_CONCURRENCY = 4;

interface FolderVideoRecord {
  id: string;
  path: string;
  name: string;
  folderName: string;
  isDefaultFolder: boolean;
  size: number;
  mtimeMs: number;
  duration?: number;
  hash?: string;
}

export interface AllowedVideoFolderRoot {
  path: string;
  realPath: string;
  name: string;
  isDefaultFolder: boolean;
}

const registries = new WeakMap<Ctx, Map<string, FolderVideoRecord>>();
const metaTablesReady = new WeakSet<Ctx>();

function registryFor(ctx: Ctx): Map<string, FolderVideoRecord> {
  let map = registries.get(ctx);
  if (!map) registries.set(ctx, map = new Map());
  return map;
}

function ensureMetaTable(ctx: Ctx) {
  if (metaTablesReady.has(ctx)) return;
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS folder_video_meta (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    duration REAL,
    hash TEXT
  )`);
  metaTablesReady.add(ctx);
}

/** Whether `candidate` is equal to or strictly inside `root` (both canonicalized paths). */
export function isInsideDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function samePathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = resolve(p);
  return platform === "darwin" || platform === "win32" ? normalized.toLowerCase() : normalized;
}

function folderVideoId(realPath: string): string {
  return "fv_" + createHash("sha256").update(realPath).digest("hex").slice(0, 24);
}

export function resolveHomeDir(ctx: Pick<Ctx, "options" | "paths">): string {
  const env = ctx.options.env;
  if (env?.HOME) return resolve(env.HOME);
  if (env?.USERPROFILE) return resolve(env.USERPROFILE);
  // Keep Vitest runs isolated from the developer's real home folders unless explicitly configured.
  if (process.env.VITEST) return join(ctx.paths.root, "home");
  return homedir();
}

/** Scarlet's default video folder for a given home directory and OS platform. */
export function defaultVideoFolderFor(home: string, platform: NodeJS.Platform = process.platform): string {
  return join(home, platform === "darwin" ? "Movies" : "Videos", "Scarlet");
}

/** Standard user folders offered as quick toggles in Settings › Media › Video folders. */
export function standardVideoFoldersFor(home: string, platform: NodeJS.Platform = process.platform): Array<{ name: string; path: string }> {
  const videosName = platform === "darwin" ? "Movies" : "Videos";
  return [
    { name: videosName, path: join(home, videosName) },
    { name: "Downloads", path: join(home, "Downloads") },
    { name: "Desktop", path: join(home, "Desktop") },
  ];
}

/** Where Scarlet saves transferred videos on this computer, and always looks first for remote video selection. */
export function defaultVideoFolder(ctx: Pick<Ctx, "options" | "paths">): string {
  if (ctx.options.videoDir) return resolve(ctx.options.videoDir);
  if (ctx.options.env?.SCARLET_VIDEO_DIR) return resolve(ctx.options.env.SCARLET_VIDEO_DIR);
  if (ctx.options.env?.HOME || ctx.options.env?.USERPROFILE) {
    return defaultVideoFolderFor(resolveHomeDir(ctx));
  }
  if (process.env.VITEST) return join(ctx.paths.root, "video-folder");
  return defaultVideoFolderFor(homedir());
}

/** Clean, validate, and deduplicate user-configured extra video folders before saving in Settings. */
export function normalizeRemoteVideoFolders(ctx: Pick<Ctx, "options" | "paths">, folders: readonly string[]): string[] {
  const defaultKey = samePathKey(defaultVideoFolder(ctx));
  const seen = new Set<string>([defaultKey]);
  const out: string[] = [];
  for (const raw of folders) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes("\0") || !isAbsolute(trimmed)) {
      throw badRequest("invalid_video_folder", "Choose a valid folder on this computer.");
    }
    const resolved = resolve(trimmed);
    if (parse(resolved).root === resolved) {
      throw badRequest("invalid_video_folder", "Choose a specific folder rather than the whole drive.");
    }
    const key = samePathKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

async function folderExists(path: string): Promise<boolean> {
  return stat(path).then(s => s.isDirectory(), () => false);
}

/** Local-only view for Settings › Media › Video folders (contains local paths; never served across peer links). */
export async function videoFoldersInfo(ctx: Ctx): Promise<VideoFoldersResponse> {
  const home = resolveHomeDir(ctx);
  const defPath = defaultVideoFolder(ctx);
  const configured = ctx.settings().remoteVideoFolders ?? [];
  const enabledKeys = new Set(configured.map(p => samePathKey(p)));

  const standards = standardVideoFoldersFor(home);
  const standardKeys = new Set(standards.map(s => samePathKey(s.path)));
  const defaultKey = samePathKey(defPath);

  const [defExists, standardFolders, customFolders] = await Promise.all([
    folderExists(defPath),
    Promise.all(standards.map(async (s): Promise<VideoFolderEntry> => ({
      path: s.path,
      name: s.name,
      exists: await folderExists(s.path),
      enabled: enabledKeys.has(samePathKey(s.path)),
    }))),
    Promise.all(
      configured
        .filter(p => {
          const key = samePathKey(p);
          return key !== defaultKey && !standardKeys.has(key);
        })
        .map(async (p): Promise<VideoFolderEntry> => ({
          path: p,
          name: basename(p) || p,
          exists: await folderExists(p),
          enabled: true,
        })),
    ),
  ]);

  return {
    homeDir: home,
    defaultFolder: { path: defPath, name: "Scarlet", exists: defExists },
    standardFolders,
    customFolders,
  };
}

function sanitizeVideoFileName(rawName: string): string {
  const base = basename(rawName).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^\.+/, "").trim();
  const ext = extname(base).slice(0, 12);
  const stem = (ext ? base.slice(0, -ext.length) : base).slice(0, 160).trim() || "Video";
  return stem + (ext || ".mp4");
}

async function hashFileSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath, { signal })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function readMeta(ctx: Ctx, realPath: string, size: number, mtimeMs: number): { duration?: number; hash?: string } | undefined {
  ensureMetaTable(ctx);
  const row = ctx.db.prepare("SELECT size, mtime_ms, duration, hash FROM folder_video_meta WHERE path = ?").get(realPath) as
    { size: number; mtime_ms: number; duration: number | null; hash: string | null } | undefined;
  if (!row || row.size !== size || Math.abs(row.mtime_ms - mtimeMs) > 1) return undefined;
  return {
    ...(row.duration !== null && { duration: row.duration }),
    ...(row.hash && { hash: row.hash }),
  };
}

export function writeFolderVideoMeta(ctx: Ctx, realPath: string, size: number, mtimeMs: number, meta: { duration?: number; hash?: string }) {
  ensureMetaTable(ctx);
  ctx.db.prepare(`INSERT INTO folder_video_meta (path, size, mtime_ms, duration, hash)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      duration = COALESCE(excluded.duration, folder_video_meta.duration),
      hash = COALESCE(excluded.hash, folder_video_meta.hash)`)
    .run(realPath, size, mtimeMs, meta.duration ?? null, meta.hash ?? null);
}

async function findExistingByHash(ctx: Ctx, dirReal: string, size: number, hash: string, preferredName: string, signal?: AbortSignal): Promise<string | undefined> {
  ensureMetaTable(ctx);
  const cachedRows = ctx.db.prepare("SELECT path, size, mtime_ms FROM folder_video_meta WHERE hash = ?").all(hash) as
    Array<{ path: string; size: number; mtime_ms: number }>;
  for (const row of cachedRows) {
    if (!isInsideDir(dirReal, row.path)) continue;
    const info = await stat(row.path).catch(() => null);
    if (info?.isFile() && info.size === size && Math.abs(info.mtimeMs - row.mtime_ms) <= 1) {
      return row.path;
    }
  }
  // Check the direct target name in case the video was placed there manually before caching.
  const direct = join(dirReal, preferredName);
  const directInfo = await stat(direct).catch(() => null);
  if (directInfo?.isFile() && directInfo.size === size) {
    const directReal = await realpath(direct).catch(() => direct);
    if (isInsideDir(dirReal, directReal)) {
      const actualHash = await hashFileSha256(directReal, signal).catch(() => undefined);
      if (actualHash === hash) {
        writeFolderVideoMeta(ctx, directReal, directInfo.size, directInfo.mtimeMs, { hash });
        return directReal;
      }
    }
  }
  return undefined;
}

async function claimUniqueTarget(dir: string, cleanName: string, partial: string): Promise<string> {
  const ext = extname(cleanName);
  const stem = ext ? cleanName.slice(0, -ext.length) : cleanName;
  for (let n = 1; n <= 10_000; n++) {
    const candidate = join(dir, n === 1 ? cleanName : `${stem} (${n})${ext}`);
    try {
      await link(partial, candidate);
      await rm(partial, { force: true });
      return candidate;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") continue;
      if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV" || code === "ENOSYS") {
        // Filesystem doesn't support hard links; fall back to non-existing rename.
        if (await lstat(candidate).then(() => true, () => false)) continue;
        await rename(partial, candidate);
        return candidate;
      }
      throw error;
    }
  }
  throw new Error("Could not pick a unique filename in Scarlet's video folder.");
}

export interface SaveTransferredResult {
  path: string;
  /** True when the source file itself was moved into the default video folder (non-CoW, non-copy storage mode). */
  moved: boolean;
}

/**
 * Save a video transferred from another computer into Scarlet's default video folder
 * (`~/Movies/Scarlet` on macOS, `~/Videos/Scarlet` on Windows/Linux).
 *
 * Uses an instant zero-extra-space clone where supported (APFS/reflink). On drives without clones,
 * moves the file into the default folder when `allowMove` is enabled and `mediaStorage !== "copy"`
 * so the project links to it without doubling disk usage. Never fails the upload if the folder is unwritable.
 */
export async function saveTransferredVideoToDefaultFolder(
  ctx: Ctx,
  sourcePath: string,
  opts: { name: string; hash?: string; duration?: number; allowMove?: boolean; signal?: AbortSignal },
): Promise<SaveTransferredResult | undefined> {
  const dir = defaultVideoFolder(ctx);
  let partial: string | undefined;
  try {
    await mkdir(dir, { recursive: true });
    const dirReal = await realpath(dir);
    const srcInfo = await stat(sourcePath);
    if (!srcInfo.isFile()) return undefined;
    const cleanName = sanitizeVideoFileName(opts.name);

    if (opts.hash) {
      const existing = await findExistingByHash(ctx, dirReal, srcInfo.size, opts.hash, cleanName, opts.signal);
      if (existing) {
        if (opts.duration !== undefined) {
          const info = await stat(existing).catch(() => null);
          if (info) writeFolderVideoMeta(ctx, existing, info.size, info.mtimeMs, { duration: opts.duration, hash: opts.hash });
        }
        return { path: existing, moved: false };
      }
    }

    partial = join(dirReal, `.scarlet-${randomUUID()}.part`);
    let moved = false;
    const cloned = await tryCloneFile(sourcePath, partial, opts.signal);
    if (!cloned) {
      const shouldMove = opts.allowMove !== false && ctx.settings().mediaStorage !== "copy";
      if (shouldMove) {
        try {
          await rename(sourcePath, partial);
          moved = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          await cloneOrSteadyCopy(sourcePath, partial, opts.signal);
          moved = true;
        }
      } else {
        await cloneOrSteadyCopy(sourcePath, partial, opts.signal);
      }
    }

    const savedPath = await claimUniqueTarget(dirReal, cleanName, partial);
    partial = undefined;
    if (moved) {
      // Cross-device move copied into partial first; remove the staging copy inside the project folder now that target is committed.
      await rm(sourcePath, { force: true }).catch(() => {});
    }
    const savedReal = await realpath(savedPath).catch(() => savedPath);
    const savedInfo = await stat(savedReal);
    writeFolderVideoMeta(ctx, savedReal, savedInfo.size, savedInfo.mtimeMs, {
      duration: opts.duration,
      hash: opts.hash,
    });
    return { path: savedReal, moved };
  } catch (error) {
    if (partial) await rm(partial, { force: true }).catch(() => {});
    if (!opts.signal?.aborted) {
      const code = (error as NodeJS.ErrnoException)?.code;
      ctx.log(`[media] couldn’t save transferred video to Scarlet’s video folder${code ? ` (${code})` : ""}: ${errorMessage(error)}`);
    }
    return undefined;
  }
}

/** Best-effort mirror of human videos in a project moved from another computer into Scarlet's default video folder. */
export async function mirrorMovedProjectVideos(ctx: Ctx, projectId: string): Promise<void> {
  const root = ctx.paths.media(projectId);
  const assets = ctx.repos.projects.listMedia(projectId).filter(m => isEditorMedia(m) && m.kind === "video");
  for (const media of assets) {
    if (ctx.shutdown.aborted) return;
    const resolved = await resolveMediaFileAsync(root, media);
    if (!resolved) continue;
    await saveTransferredVideoToDefaultFolder(ctx, resolved, {
      name: media.name,
      hash: media.hash,
      duration: media.duration,
      allowMove: false,
      signal: ctx.shutdown,
    });
  }
}

export async function allowedVideoFolderRoots(ctx: Ctx): Promise<AllowedVideoFolderRoot[]> {
  const home = resolveHomeDir(ctx);
  const standards = new Map(standardVideoFoldersFor(home).map(s => [samePathKey(s.path), s.name]));
  const defPath = defaultVideoFolder(ctx);
  const candidates: Array<{ path: string; name: string; isDefaultFolder: boolean }> = [
    { path: defPath, name: "Scarlet", isDefaultFolder: true },
    ...(ctx.settings().remoteVideoFolders ?? []).map(p => ({
      path: p,
      name: standards.get(samePathKey(p)) ?? (basename(p) || p),
      isDefaultFolder: false,
    })),
  ];

  const roots: AllowedVideoFolderRoot[] = [];
  const seenReal = new Set<string>();
  for (const c of candidates) {
    if (!isAbsolute(c.path) || c.path.includes("\0")) continue;
    const info = await stat(c.path).catch(() => null);
    if (!info?.isDirectory()) continue;
    const realPath = await realpath(c.path).catch(() => null);
    if (!realPath) continue;
    const key = samePathKey(realPath);
    if (seenReal.has(key)) continue;
    seenReal.add(key);
    roots.push({ path: c.path, realPath, name: c.name, isDefaultFolder: c.isDefaultFolder });
  }
  return roots;
}

/**
 * List video files inside Scarlet's default video folder and any additional folders enabled in Settings.
 * Never returns filesystem paths; each file receives an opaque id (`fv_...`) validated on access.
 */
export async function listFolderVideos(
  ctx: Ctx,
  opts: { signal?: AbortSignal; probeMissing?: boolean } = {},
): Promise<FolderVideoItem[]> {
  const roots = await allowedVideoFolderRoots(ctx);
  const libraryReal = await realpath(ctx.paths.root).catch(() => ctx.paths.root);
  const seenFiles = new Set<string>();
  const records: FolderVideoRecord[] = [];

  for (const root of roots) {
    opts.signal?.throwIfAborted();
    if (records.length >= MAX_VIDEOS) break;
    const visitedDirs = new Set<string>();
    const skipLibrary = !isInsideDir(libraryReal, root.realPath);
    let scannedEntries = 0;

    const walk = async (dir: string, depth: number): Promise<void> => {
      opts.signal?.throwIfAborted();
      if (depth > MAX_DEPTH || scannedEntries >= MAX_ENTRIES_PER_FOLDER || records.length >= MAX_VIDEOS) return;
      const dirReal = await realpath(dir).catch(() => null);
      if (!dirReal || !isInsideDir(root.realPath, dirReal)) return;
      // Never walk inside Scarlet's own private library data directory if a user adds a parent folder.
      if (skipLibrary && isInsideDir(libraryReal, dirReal)) return;
      const dirKey = samePathKey(dirReal);
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);

      let entries: Dirent[];
      try {
        entries = await readdir(dirReal, { withFileTypes: true });
      } catch {
        return;
      }

      const subdirs: string[] = [];
      for (const entry of entries) {
        opts.signal?.throwIfAborted();
        if (scannedEntries >= MAX_ENTRIES_PER_FOLDER || records.length >= MAX_VIDEOS) break;
        scannedEntries++;
        if (entry.name.startsWith(".")) continue;
        const lower = entry.name.toLowerCase();
        const full = join(dirReal, entry.name);

        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(lower) || BUNDLE_DIR_EXTS.has(extname(lower))) continue;
          subdirs.push(full);
          continue;
        }

        let fileReal: string | null = null;
        let info: Awaited<ReturnType<typeof stat>> | null = null;
        if (entry.isFile()) {
          fileReal = full;
          info = await stat(full).catch(() => null);
        } else if (entry.isSymbolicLink()) {
          const target = await realpath(full).catch(() => null);
          if (!target || !isInsideDir(root.realPath, target)) continue;
          const targetInfo = await stat(target).catch(() => null);
          if (!targetInfo) continue;
          if (targetInfo.isDirectory()) {
            if (!IGNORED_DIRS.has(lower) && !BUNDLE_DIR_EXTS.has(extname(lower))) subdirs.push(target);
            continue;
          }
          if (targetInfo.isFile()) {
            fileReal = target;
            info = targetInfo;
          }
        }

        if (!fileReal || !info?.isFile()) continue;
        const fileKey = samePathKey(fileReal);
        if (seenFiles.has(fileKey)) continue;
        if (!(await isVideoFile(fileReal))) continue;

        seenFiles.add(fileKey);
        const cached = readMeta(ctx, fileReal, info.size, info.mtimeMs);
        records.push({
          id: folderVideoId(fileReal),
          path: fileReal,
          name: entry.name,
          folderName: root.name,
          isDefaultFolder: root.isDefaultFolder,
          size: info.size,
          mtimeMs: info.mtimeMs,
          ...(cached?.duration !== undefined && cached.duration >= 0 && { duration: cached.duration }),
          ...(cached?.hash && { hash: cached.hash }),
        });
      }

      for (const sub of subdirs) {
        if (scannedEntries >= MAX_ENTRIES_PER_FOLDER || records.length >= MAX_VIDEOS) break;
        await walk(sub, depth + 1);
      }
    };

    await walk(root.realPath, 0);
  }

  // Newest modified videos first, with Scarlet's default folder winning ties.
  records.sort((a, b) => (b.mtimeMs - a.mtimeMs) || Number(b.isDefaultFolder) - Number(a.isDefaultFolder) || a.name.localeCompare(b.name));

  // Probe durations for a bounded batch of uncached videos so listings stay snappy.
  if (opts.probeMissing !== false) {
    const deadline = Date.now() + PROBE_BUDGET_MS;
    const uncached = records.filter(r => readMeta(ctx, r.path, r.size, r.mtimeMs)?.duration === undefined).slice(0, PROBE_MAX_NEW);
    let cursor = 0;
    const worker = async () => {
      while (cursor < uncached.length && Date.now() < deadline && !opts.signal?.aborted) {
        const rec = uncached[cursor++]!;
        try {
          const probed = await ctx.render.probeMedia(rec.path, opts.signal);
          const dur = probed.duration > 0 ? probed.duration : -1;
          writeFolderVideoMeta(ctx, rec.path, rec.size, rec.mtimeMs, { duration: dur });
          if (dur > 0) rec.duration = dur;
        } catch {
          if (opts.signal?.aborted) return;
          writeFolderVideoMeta(ctx, rec.path, rec.size, rec.mtimeMs, { duration: -1 });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, uncached.length) }, () => worker()));
  }

  const registry = registryFor(ctx);
  registry.clear();
  for (const rec of records) registry.set(rec.id, rec);

  return records.map(rec => ({
    id: rec.id,
    name: rec.name,
    folderName: rec.folderName,
    ...(rec.isDefaultFolder && { isDefaultFolder: true }),
    ...(rec.duration !== undefined && { duration: rec.duration }),
    size: rec.size,
    modifiedAt: new Date(rec.mtimeMs).toISOString(),
    ...(rec.hash && { hash: rec.hash }),
  }));
}

/**
 * Resolve an opaque folder video id (`fv_...`) back to a verified local video file inside a currently allowed folder.
 * Re-validates the allowed-folder boundary on every call so disabling a folder immediately revokes access.
 */
export async function resolveFolderVideo(ctx: Ctx, id: string, signal?: AbortSignal): Promise<FolderVideoRecord | undefined> {
  if (!/^fv_[0-9a-f]{24}$/.test(id)) return undefined;
  let rec = registryFor(ctx).get(id);
  if (!rec) {
    await listFolderVideos(ctx, { signal, probeMissing: false });
    rec = registryFor(ctx).get(id);
  }
  if (!rec) return undefined;

  const realPath = await realpath(rec.path).catch(() => null);
  if (!realPath) return undefined;
  const info = await stat(realPath).catch(() => null);
  if (!info?.isFile()) return undefined;
  if (!(await isVideoFile(realPath))) return undefined;

  const roots = await allowedVideoFolderRoots(ctx);
  const matchedRoot = roots.find(r => isInsideDir(r.realPath, realPath));
  if (!matchedRoot) return undefined;

  const libraryReal = await realpath(ctx.paths.root).catch(() => ctx.paths.root);
  if (!isInsideDir(libraryReal, matchedRoot.realPath) && isInsideDir(libraryReal, realPath)) return undefined;

  return {
    ...rec,
    path: realPath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    folderName: matchedRoot.name,
    isDefaultFolder: matchedRoot.isDefaultFolder,
  };
}
