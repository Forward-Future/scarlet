import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, parse, resolve } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import { handoffFileNames } from "@scarlet/timeline";
import type { FolderVideoItem, VideoFolderEntry, VideoFoldersResponse } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import type { ProbeResult } from "../render/adapter.js";
import { badRequest } from "../errors.js";
import { errorMessage } from "../util.js";
import { isInsideDir, insidePrivateLibrary, samePathKey, scanVideoFolder } from "./videoFolderScan.js";
import { isVideoFile } from "./folderMedia.js";
import { isEditorMedia } from "./libraryMedia.js";
import { cloneOrSteadyCopy, tryCloneFile } from "./steadyCopy.js";
import { assertDiskSpace, IMPORT_RESERVE_BYTES } from "./diskSpace.js";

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

export function hasFolderMetaTable(ctx: Ctx): boolean {
  return Boolean(ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'folder_video_meta'").get());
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

// Only mirror containers the local decoder recognized. Each row names the permitted extensions
// for an ffprobe demuxer, with the first used for recordings whose display name has no extension.
const videoExtensions = new Map<string, string[]>([
  ["mov", [".mp4", ".mov", ".m4v", ".3gp", ".3g2", ".f4v", ".insv"]],
  ["matroska", [".mkv", ".webm"]], ["avi", [".avi"]], ["asf", [".wmv", ".asf"]],
  ["mpegts", [".mts", ".m2ts"]], ["mpeg", [".mpg", ".mpeg", ".vob"]],
  ["mpegvideo", [".m2v"]], ["mxf", [".mxf"]], ["flv", [".flv"]], ["ogg", [".ogv"]], ["dv", [".dv"]],
]);

function transferredVideoName(rawName: string, probe: ProbeResult): string | undefined {
  const extensions = videoExtensions.get(probe.formatName?.split(",")[0] ?? "");
  if (!extensions || probe.kind !== "video" || !probe.width || !probe.height) return undefined;
  const base = handoffFileNames([basename(rawName).replace(/[\u202a-\u202e\u2066-\u2069]/g, "_")])[0]!;
  const suffix = extname(base);
  // Keep transport streams recognizable as video even on computers that open .ts as source code.
  const ext = suffix.toLowerCase() === ".ts" && probe.formatName === "mpegts" ? ".mts" : suffix || extensions[0]!;
  if (!extensions.includes(ext.toLowerCase())) return undefined;
  const stem = base.slice(0, Math.min(160, base.length - suffix.length)).trim() || "Video";
  return stem + ext;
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
  opts: { name: string; hash?: string; probe: ProbeResult; allowMove?: boolean; signal?: AbortSignal },
): Promise<SaveTransferredResult | undefined> {
  const dir = defaultVideoFolder(ctx);
  let partial: string | undefined;
  try {
    await mkdir(dir, { recursive: true });
    const dirReal = await realpath(dir);
    const srcInfo = await stat(sourcePath);
    if (!srcInfo.isFile()) return undefined;
    const cleanName = transferredVideoName(opts.name, opts.probe);
    if (!cleanName) {
      ctx.log("[media] kept a transfer in its project because the file and name could not be verified as a supported video");
      return undefined;
    }

    if (opts.hash) {
      const existing = await findExistingByHash(ctx, dirReal, srcInfo.size, opts.hash, cleanName, opts.signal);
      if (existing) {
        const info = await stat(existing).catch(() => null);
        if (info) writeFolderVideoMeta(ctx, existing, info.size, info.mtimeMs, { duration: opts.probe.duration, hash: opts.hash });
        return { path: existing, moved: false };
      }
    }

    partial = join(dirReal, `.scarlet-${randomUUID()}.part`);
    let moved = false;
    const cloned = await tryCloneFile(sourcePath, partial, opts.signal);
    if (!cloned) {
      const copy = {
        clone: async () => false, // Already tried above, before considering a move.
        checkSpace: (remaining: number) => assertDiskSpace(dirReal, remaining + IMPORT_RESERVE_BYTES, "save this video", ctx.options.env),
      };
      const shouldMove = opts.allowMove !== false && ctx.settings().mediaStorage !== "copy";
      if (shouldMove) {
        try {
          await rename(sourcePath, partial);
          moved = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
          await cloneOrSteadyCopy(sourcePath, partial, opts.signal, copy);
          moved = true;
        }
      } else {
        await cloneOrSteadyCopy(sourcePath, partial, opts.signal, copy);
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
      duration: opts.probe.duration,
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
export async function mirrorMovedProjectVideos(ctx: Ctx, projectId: string, hashes: ReadonlyMap<string, string>): Promise<void> {
  const signal = ctx.projectSignal(projectId);
  if (signal.aborted) return;
  const root = ctx.paths.media(projectId);
  const assets = ctx.repos.projects.listMedia(projectId).filter(m => isEditorMedia(m) && m.kind === "video");
  for (const media of assets) {
    if (signal.aborted) return;
    const resolved = await resolveMediaFileAsync(root, media);
    if (!resolved || signal.aborted) continue;
    // The sending computer supplies the kind, duration and hash. Trust only what we read here.
    const probe = await ctx.render.probeMedia(resolved, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (!probe) {
      ctx.log(`[media] kept ${media.id} in its project because the video could not be read`);
      continue;
    }
    await saveTransferredVideoToDefaultFolder(ctx, resolved, {
      name: media.name,
      hash: hashes.get("media/" + media.path),
      probe,
      allowMove: false,
      signal,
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
    for await (const { name, realPath, info } of scanVideoFolder(root.realPath, libraryReal, opts.signal)) {
      const key = samePathKey(realPath);
      if (seenFiles.has(key) || !(await isVideoFile(realPath))) continue;
      seenFiles.add(key);
      const cached = readMeta(ctx, realPath, info.size, info.mtimeMs);
      records.push({
        id: folderVideoId(realPath),
        path: realPath,
        name,
        folderName: root.name,
        isDefaultFolder: root.isDefaultFolder,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ...(cached?.duration !== undefined && cached.duration >= 0 && { duration: cached.duration }),
        ...(cached?.hash && { hash: cached.hash }),
      });
      if (records.length >= MAX_VIDEOS) break;
    }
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
  const libraryReal = await realpath(ctx.paths.root).catch(() => ctx.paths.root);
  const matchedRoot = roots.find(r => isInsideDir(r.realPath, realPath) && !insidePrivateLibrary(r.realPath, libraryReal, realPath));
  if (!matchedRoot) return undefined;

  return {
    ...rec,
    path: realPath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    folderName: matchedRoot.name,
    isDefaultFolder: matchedRoot.isDefaultFolder,
  };
}
