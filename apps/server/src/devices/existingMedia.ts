import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { createReadStream } from "node:fs";
import { open, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { conflict } from "../errors.js";
import {
  allowedVideoFolderRoots,
  isInsideDir,
  resolveHomeDir,
  samePathKey,
  type AllowedVideoFolderRoot,
} from "../services/videoFolders.js";

export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
export const QuickHashHex = z.string().regex(/^[a-f0-9]{64}$/);

export const FileMatchQuerySchema = z.object({
  size: z.number().int().positive().safe(),
  quickHash: QuickHashHex,
  sha256: Sha256Hex.optional(),
  name: z.string().min(1).max(255).optional(),
});
export type FileMatchQuery = z.infer<typeof FileMatchQuerySchema>;

export interface QuickFingerprint {
  realPath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  quickHash: string;
}

export interface LocalFileInspection extends QuickFingerprint {
  sha256?: string;
}

export type LocalFileMatchResult =
  | {
    status: "matched";
    path: string;
    sha256: string;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    ownedByProject: boolean;
    inDefaultFolder: boolean;
  }
  | { status: "need_hash" }
  | { status: "missing" };

const QUICK_PREFIX = Buffer.from("scarlet-quick-v1", "ascii");
const SAMPLE_BYTES = 64 * 1024;
const FULL_QUICK_THRESHOLD = SAMPLE_BYTES * 4;
const MAX_CANDIDATES_PER_QUERY = 32;
const MAX_LINKED_DIRS = 64;
const MAX_DEPTH = 6;
const MAX_ENTRIES_PER_FOLDER = 5_000;
const MAX_WARM_CONCURRENCY = 2;
const WARM_TIMEOUT_MS = 10 * 60_000;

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

const fingerprintTablesReady = new WeakSet<Ctx>();
const warmStateByCtx = new WeakMap<Ctx, { active: number; inFlight: Map<string, Promise<string | undefined>> }>();

const fileChangedError = () =>
  conflict("file_changed", "The file changed while it was being sent. Try again once it has finished saving.");

function warmStateFor(ctx: Ctx) {
  let state = warmStateByCtx.get(ctx);
  if (!state) warmStateByCtx.set(ctx, state = { active: 0, inFlight: new Map() });
  return state;
}

function ensureFingerprintTable(ctx: Ctx) {
  if (fingerprintTablesReady.has(ctx)) return;
  ctx.db.exec(`CREATE TABLE IF NOT EXISTS file_fingerprints (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    ctime_ms REAL NOT NULL,
    quick_hash TEXT NOT NULL,
    sha256 TEXT
  );
  CREATE INDEX IF NOT EXISTS file_fingerprints_size_quick ON file_fingerprints(size, quick_hash);
  CREATE INDEX IF NOT EXISTS file_fingerprints_sha256 ON file_fingerprints(sha256) WHERE sha256 IS NOT NULL;`);
  fingerprintTablesReady.add(ctx);
}

function hasFolderMetaTable(ctx: Ctx): boolean {
  return Boolean(
    ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'folder_video_meta'").get(),
  );
}

function sameMtime(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1;
}

function sameFileStamp(
  info: { size: number; mtimeMs: number; ctimeMs: number },
  stamp: { size: number; mtimeMs: number; ctimeMs: number },
): boolean {
  return info.size === stamp.size && sameMtime(info.mtimeMs, stamp.mtimeMs) && sameMtime(info.ctimeMs, stamp.ctimeMs);
}

function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function sanitizeBasename(name: string | undefined): string | undefined {
  if (!name) return undefined;
  if (name.length > 255 || name === "." || name === ".." || /[\\/\x00-\x1f]/.test(name)) return undefined;
  return name;
}

/** True only when `candidateReal` is strictly inside `<library>/projects/<projectId>/media/...`. */
function isInsideProjectMediaDir(libraryReal: string, candidateReal: string): boolean {
  const rel = relative(libraryReal, candidateReal);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const parts = rel.split(sep);
  return parts.length >= 4 && parts[0] === "projects" && parts[2] === "media";
}

function isAllowedCandidatePath(
  libraryReal: string,
  candidateReal: string,
  opts: { inAllowedRoot: boolean; inHomeMovies?: boolean; fromMediaRow?: boolean },
): boolean {
  if (opts.inAllowedRoot || opts.inHomeMovies) return true;
  if (!isInsideDir(libraryReal, candidateReal)) return true;
  if (isInsideProjectMediaDir(libraryReal, candidateReal)) return true;
  // A linked media row explicitly registered in SQLite may point anywhere readable,
  // except Scarlet's own database / token / transfer control files.
  if (opts.fromMediaRow) {
    const rel = relative(libraryReal, candidateReal);
    const top = rel.split(sep)[0] ?? "";
    if (!["scarlet.db", "scarlet.db-wal", "scarlet.db-shm", "access-token", "device-transfers", "tmp"].includes(top)) {
      return true;
    }
  }
  return false;
}

async function readExact(handle: FileHandle, offset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
  const out = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(out, total, length - total, offset + total);
    if (bytesRead <= 0) throw fileChangedError();
    total += bytesRead;
  }
  return out;
}

/**
 * Compute a fast, deterministic content fingerprint for any regular file in ~1 ms by sampling 4 fixed 64 KiB
 * windows (start, 1/3, 2/3, end) along with the exact byte size. Files <= 256 KiB are hashed in full.
 */
export async function quickFingerprint(filePath: string, signal?: AbortSignal): Promise<QuickFingerprint> {
  signal?.throwIfAborted();
  const realPath = await realpath(filePath);
  const handle = await open(realPath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Expected a regular file.");
    const { size, mtimeMs, ctimeMs } = info;
    const hash = createHash("sha256");
    const header = Buffer.alloc(24);
    QUICK_PREFIX.copy(header, 0);
    header.writeBigUInt64BE(BigInt(size), 16);
    hash.update(header);

    if (size <= FULL_QUICK_THRESHOLD) {
      if (size > 0) hash.update(await readExact(handle, 0, size, signal));
    } else {
      const offsets = [
        0,
        Math.floor(size / 3),
        Math.floor((2 * size) / 3),
        size - SAMPLE_BYTES,
      ];
      const offsetBuf = Buffer.allocUnsafe(8);
      for (const offset of offsets) {
        offsetBuf.writeBigUInt64BE(BigInt(offset), 0);
        hash.update(offsetBuf);
        hash.update(await readExact(handle, offset, SAMPLE_BYTES, signal));
      }
    }

    const after = await handle.stat();
    if (!sameFileStamp(after, { size, mtimeMs, ctimeMs })) throw fileChangedError();
    return { realPath, size, mtimeMs, ctimeMs, quickHash: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

export function readCachedFingerprint(
  ctx: Ctx,
  realPath: string,
  info: { size: number; mtimeMs: number; ctimeMs: number },
): { quickHash: string; sha256?: string } | undefined {
  ensureFingerprintTable(ctx);
  const row = ctx.db.prepare("SELECT size, mtime_ms, ctime_ms, quick_hash, sha256 FROM file_fingerprints WHERE path = ?").get(realPath) as
    { size: number; mtime_ms: number; ctime_ms: number; quick_hash: string; sha256: string | null } | undefined;
  if (!row || !sameFileStamp(info, { size: row.size, mtimeMs: row.mtime_ms, ctimeMs: row.ctime_ms })) return undefined;
  return {
    quickHash: row.quick_hash,
    ...(isValidSha256(row.sha256) && { sha256: row.sha256 }),
  };
}

export function writeCachedFingerprint(
  ctx: Ctx,
  entry: { realPath: string; size: number; mtimeMs: number; ctimeMs: number; quickHash: string; sha256?: string },
) {
  ensureFingerprintTable(ctx);
  ctx.db.prepare(`INSERT INTO file_fingerprints (path, size, mtime_ms, ctime_ms, quick_hash, sha256)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET
      size = excluded.size,
      mtime_ms = excluded.mtime_ms,
      ctime_ms = excluded.ctime_ms,
      quick_hash = excluded.quick_hash,
      sha256 = CASE
        WHEN excluded.sha256 IS NOT NULL THEN excluded.sha256
        WHEN file_fingerprints.size = excluded.size
          AND abs(file_fingerprints.mtime_ms - excluded.mtime_ms) <= 1
          AND abs(file_fingerprints.ctime_ms - excluded.ctime_ms) <= 1
        THEN file_fingerprints.sha256
        ELSE NULL
      END`)
    .run(entry.realPath, entry.size, entry.mtimeMs, entry.ctimeMs, entry.quickHash, entry.sha256 ?? null);
}

/** Check local SQLite caches (`file_fingerprints`, `folder_video_meta`, and `media`) for an already-verified SHA-256. */
export function readKnownLocalSha256(
  ctx: Ctx,
  realPath: string,
  info: { size: number; mtimeMs: number; ctimeMs: number },
  originalPath?: string,
): string | undefined {
  const cached = readCachedFingerprint(ctx, realPath, info);
  if (cached?.sha256) return cached.sha256;

  if (hasFolderMetaTable(ctx)) {
    const folderRow = ctx.db.prepare("SELECT size, mtime_ms, hash FROM folder_video_meta WHERE path = ?").get(realPath) as
      { size: number; mtime_ms: number; hash: string | null } | undefined;
    if (folderRow && folderRow.size === info.size && sameMtime(folderRow.mtime_ms, info.mtimeMs) && isValidSha256(folderRow.hash)) {
      return folderRow.hash;
    }
  }

  // Check if this exact local file is already a fingerprinted linked asset in any local project.
  const pathsToCheck = originalPath && originalPath !== realPath ? [realPath, originalPath] : [realPath];
  for (const p of pathsToCheck) {
    const mediaRow = ctx.db.prepare(
      "SELECT json FROM media WHERE json_extract(json, '$.storage') = 'linked' AND json_extract(json, '$.path') = ? LIMIT 1",
    ).get(p) as { json: string } | undefined;
    if (!mediaRow) continue;
    try {
      const asset = JSON.parse(mediaRow.json) as { hash?: unknown; fingerprintStamp?: { size: number; mtimeMs: number; ctimeMs: number } };
      if (isValidSha256(asset.hash) && asset.fingerprintStamp && sameFileStamp(info, asset.fingerprintStamp)) {
        return asset.hash;
      }
    } catch { /* ignore malformed row */ }
  }
  return undefined;
}

/** Fast (~1 ms) local file inspection returning exact size, quickHash, and any already-verified SHA-256. */
export async function inspectLocalFile(
  ctx: Ctx,
  filePath: string,
  opts: { knownSha256?: string; signal?: AbortSignal } = {},
): Promise<LocalFileInspection> {
  opts.signal?.throwIfAborted();
  const realPath = await realpath(filePath);
  const info = await stat(realPath);
  if (!info.isFile()) throw new Error("Expected a regular file.");
  const stamp = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
  const cached = readCachedFingerprint(ctx, realPath, stamp);
  const quickHash = cached ? cached.quickHash : (await quickFingerprint(realPath, opts.signal)).quickHash;
  const sha256 = (opts.knownSha256 && isValidSha256(opts.knownSha256) ? opts.knownSha256 : undefined)
    ?? cached?.sha256
    ?? readKnownLocalSha256(ctx, realPath, stamp, filePath);
  writeCachedFingerprint(ctx, { realPath, ...stamp, quickHash, sha256 });
  return { realPath, ...stamp, quickHash, ...(sha256 && { sha256 }) };
}

/** Stream-hash a local file to SHA-256, pausing/aborting cleanly, verifying no mid-read mutation, and caching the result. */
export async function computeLocalSha256(
  ctx: Ctx,
  filePath: string,
  expected: QuickFingerprint,
  opts: { signal?: AbortSignal; beforeChunk?: () => Promise<void> } = {},
): Promise<string> {
  const known = readKnownLocalSha256(ctx, expected.realPath, expected, filePath);
  if (known) {
    const current = await stat(expected.realPath);
    if (!sameFileStamp(current, expected)) throw fileChangedError();
    writeCachedFingerprint(ctx, { ...expected, sha256: known });
    return known;
  }

  const hash = createHash("sha256");
  let bytesRead = 0;
  const stream = createReadStream(expected.realPath, { highWaterMark: 1024 * 1024, signal: opts.signal });
  try {
    for await (const chunk of stream) {
      if (opts.beforeChunk) await opts.beforeChunk();
      opts.signal?.throwIfAborted();
      const buf = chunk as Buffer;
      bytesRead += buf.byteLength;
      if (bytesRead > expected.size) throw fileChangedError();
      hash.update(buf);
    }
  } finally {
    stream.destroy();
  }
  if (bytesRead !== expected.size) throw fileChangedError();
  const after = await stat(expected.realPath);
  if (!sameFileStamp(after, expected)) throw fileChangedError();

  const sha256 = hash.digest("hex");
  writeCachedFingerprint(ctx, { ...expected, sha256 });
  return sha256;
}

interface Candidate {
  realPath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ownedByProject: boolean;
  inDefaultFolder: boolean;
  knownSha256?: string;
}

function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      err => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

function warmKey(c: Pick<Candidate, "realPath" | "size" | "mtimeMs" | "ctimeMs">): string {
  return `${c.realPath}\0${c.size}\0${c.mtimeMs}\0${c.ctimeMs}`;
}

async function hashCandidateNow(ctx: Ctx, c: Candidate, quickHash: string, signal?: AbortSignal): Promise<string | undefined> {
  const hash = createHash("sha256");
  let bytesRead = 0;
  const stream = createReadStream(c.realPath, { highWaterMark: 1024 * 1024, signal });
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buf = chunk as Buffer;
      bytesRead += buf.byteLength;
      if (bytesRead > c.size) return undefined;
      hash.update(buf);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  } finally {
    stream.destroy();
  }
  if (bytesRead !== c.size) return undefined;
  const after = await stat(c.realPath).catch(() => null);
  if (!after?.isFile() || !sameFileStamp(after, c)) return undefined;
  const sha256 = hash.digest("hex");
  writeCachedFingerprint(ctx, {
    realPath: c.realPath,
    size: c.size,
    mtimeMs: c.mtimeMs,
    ctimeMs: c.ctimeMs,
    quickHash,
    sha256,
  });
  return sha256;
}

/** Kick off bounded background SHA-256 warming for a `(size, quickHash)` candidate while the sender hashes in parallel. */
function warmCandidateSha256(ctx: Ctx, c: Candidate, quickHash: string) {
  if (ctx.shutdown.aborted) return;
  if (c.knownSha256) return;
  if (readCachedFingerprint(ctx, c.realPath, c)?.sha256) return;
  const state = warmStateFor(ctx);
  const key = warmKey(c);
  if (state.inFlight.has(key) || state.active >= MAX_WARM_CONCURRENCY) return;
  state.active++;
  const signal = AbortSignal.any([ctx.shutdown, AbortSignal.timeout(WARM_TIMEOUT_MS)]);
  const job = hashCandidateNow(ctx, c, quickHash, signal)
    .catch(() => undefined)
    .finally(() => {
      state.active = Math.max(0, state.active - 1);
      state.inFlight.delete(key);
    });
  state.inFlight.set(key, job);
}

async function resolveCandidateQuickHash(ctx: Ctx, c: Candidate, signal?: AbortSignal): Promise<string | undefined> {
  const cached = readCachedFingerprint(ctx, c.realPath, c);
  if (cached) return cached.quickHash;
  try {
    const fp = await quickFingerprint(c.realPath, signal);
    if (!sameFileStamp(fp, c)) return undefined;
    writeCachedFingerprint(ctx, { ...fp, sha256: c.knownSha256 });
    return fp.quickHash;
  } catch (error) {
    if (signal?.aborted) throw error;
    return undefined;
  }
}

async function resolveCandidateSha256(
  ctx: Ctx,
  c: Candidate,
  quickHash: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const cached = readCachedFingerprint(ctx, c.realPath, c);
  if (cached?.sha256) return cached.sha256;
  if (c.knownSha256) {
    const current = await stat(c.realPath).catch(() => null);
    if (!current?.isFile() || !sameFileStamp(current, c)) return undefined;
    writeCachedFingerprint(ctx, {
      realPath: c.realPath,
      size: c.size,
      mtimeMs: c.mtimeMs,
      ctimeMs: c.ctimeMs,
      quickHash,
      sha256: c.knownSha256,
    });
    return c.knownSha256;
  }

  const key = warmKey(c);
  const inFlight = warmStateFor(ctx).inFlight.get(key);
  if (inFlight) {
    const warmed = await waitWithAbort(inFlight, signal);
    if (warmed) {
      const current = await stat(c.realPath).catch(() => null);
      if (current?.isFile() && sameFileStamp(current, c)) return warmed;
    }
  }

  return hashCandidateNow(ctx, c, quickHash, signal);
}

/**
 * Search this computer for local files matching a batch of transfer queries.
 * Checks (in priority order):
 *   1. Cached entries in `folder_video_meta` inside currently allowed video folders
 *   2. Every readable media asset in active and trashed Scarlet projects (library copies and linked originals)
 *   3. Scarlet's default video folder and any enabled video folders (`remoteVideoFolders`)
 *   4. Direct O(1) filename lookup in standard `~/Movies` (`~/Videos`) and parent folders of existing linked media
 *
 * Guarantees zero false positives: exact byte size + 256 KiB multi-offset quickHash + full cryptographic SHA-256.
 * Never returns filesystem paths to callers outside this computer.
 */
export async function findLocalMatches(
  ctx: Ctx,
  queries: readonly FileMatchQuery[],
  signal?: AbortSignal,
): Promise<LocalFileMatchResult[]> {
  if (queries.length === 0) return [];
  signal?.throwIfAborted();

  const results: Array<LocalFileMatchResult | undefined> = Array.from({ length: queries.length }, () => undefined);
  const wantedSizes = new Set(queries.map(q => q.size));
  const libraryReal = await realpath(ctx.paths.root).catch(() => ctx.paths.root);
  const roots = await allowedVideoFolderRoots(ctx);
  const candidatesBySize = new Map<number, Candidate[]>();
  const seenKeys = new Map<string, Candidate>();

  const rootMatchFor = (realPath: string): AllowedVideoFolderRoot | undefined =>
    roots.find(r => isInsideDir(r.realPath, realPath));

  const addCandidate = (
    realPath: string,
    info: { size: number; mtimeMs: number; ctimeMs: number },
    meta: { ownedByProject: boolean; inDefaultFolder: boolean; knownSha256?: string; inAllowedRoot?: boolean; inHomeMovies?: boolean; fromMediaRow?: boolean },
  ) => {
    if (!wantedSizes.has(info.size)) return;
    if (!isAllowedCandidatePath(libraryReal, realPath, {
      inAllowedRoot: Boolean(meta.inAllowedRoot || rootMatchFor(realPath)),
      inHomeMovies: meta.inHomeMovies,
      fromMediaRow: meta.fromMediaRow,
    })) return;
    const key = samePathKey(realPath);
    const existing = seenKeys.get(key);
    if (existing) {
      if (!meta.ownedByProject) existing.ownedByProject = false;
      if (meta.inDefaultFolder) existing.inDefaultFolder = true;
      if (!existing.knownSha256 && meta.knownSha256) existing.knownSha256 = meta.knownSha256;
      return;
    }
    const candidate: Candidate = {
      realPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      ownedByProject: meta.ownedByProject,
      inDefaultFolder: meta.inDefaultFolder,
      ...(meta.knownSha256 && { knownSha256: meta.knownSha256 }),
    };
    seenKeys.set(key, candidate);
    let bucket = candidatesBySize.get(info.size);
    if (!bucket) candidatesBySize.set(info.size, bucket = []);
    bucket.push(candidate);
  };

  // Helper that evaluates still-unresolved queries against the currently collected candidate pool.
  const evaluateUnresolved = async (checkedPerQuery: Array<Set<string>>) => {
    for (let i = 0; i < queries.length; i++) {
      signal?.throwIfAborted();
      if (results[i]?.status === "matched") continue;
      const query = queries[i]!;
      const bucket = candidatesBySize.get(query.size);
      if (!bucket?.length) continue;

      const sorted = [...bucket].sort((a, b) => {
        const aExact = Number(Boolean(query.sha256 && a.knownSha256 === query.sha256));
        const bExact = Number(Boolean(query.sha256 && b.knownSha256 === query.sha256));
        if (aExact !== bExact) return bExact - aExact;
        if (a.ownedByProject !== b.ownedByProject) return Number(a.ownedByProject) - Number(b.ownedByProject);
        return Number(b.inDefaultFolder) - Number(a.inDefaultFolder);
      });

      const tried = checkedPerQuery[i]!;
      for (const candidate of sorted) {
        signal?.throwIfAborted();
        if (tried.size >= MAX_CANDIDATES_PER_QUERY) break;
        const cKey = samePathKey(candidate.realPath);
        if (tried.has(cKey)) continue;
        tried.add(cKey);

        // If both sides already have a verified SHA-256 and they differ, skip even reading quickHash.
        if (query.sha256 && candidate.knownSha256 && candidate.knownSha256 !== query.sha256) continue;

        const qh = await resolveCandidateQuickHash(ctx, candidate, signal);
        if (qh !== query.quickHash) continue;

        if (!query.sha256) {
          warmCandidateSha256(ctx, candidate, qh);
          results[i] = { status: "need_hash" };
          break;
        }

        const sha = await resolveCandidateSha256(ctx, candidate, qh, signal);
        if (sha === query.sha256) {
          // Verify file still exists with matching stamp right before reporting a match.
          const latest = await stat(candidate.realPath).catch(() => null);
          if (latest?.isFile() && sameFileStamp(latest, candidate)) {
            results[i] = {
              status: "matched",
              path: candidate.realPath,
              sha256: sha,
              size: candidate.size,
              mtimeMs: candidate.mtimeMs,
              ctimeMs: candidate.ctimeMs,
              ownedByProject: candidate.ownedByProject,
              inDefaultFolder: candidate.inDefaultFolder,
            };
            break;
          }
        }
      }
    }
  };

  const checkedPerQuery = queries.map(() => new Set<string>());
  const allResolved = () => results.every(r => r?.status === "matched" || r?.status === "need_hash");

  // 1. Instant SQLite lookup in `folder_video_meta` (bounded to currently allowed video folder roots).
  if (hasFolderMetaTable(ctx) && wantedSizes.size > 0 && roots.length > 0) {
    const sizeList = [...wantedSizes];
    const placeholders = sizeList.map(() => "?").join(",");
    const rows = ctx.db.prepare(
      `SELECT path, size, mtime_ms, hash FROM folder_video_meta WHERE size IN (${placeholders})`,
    ).all(...sizeList) as Array<{ path: string; size: number; mtime_ms: number; hash: string | null }>;
    for (const row of rows) {
      signal?.throwIfAborted();
      const real = await realpath(row.path).catch(() => null);
      if (!real) continue;
      const root = rootMatchFor(real);
      if (!root) continue;
      if (!isInsideDir(libraryReal, root.realPath) && isInsideDir(libraryReal, real)) continue;
      const info = await stat(real).catch(() => null);
      if (!info?.isFile() || info.size !== row.size) continue;
      const knownSha256 = isValidSha256(row.hash) && sameMtime(info.mtimeMs, row.mtime_ms) ? row.hash : undefined;
      addCandidate(real, info, {
        ownedByProject: false,
        inDefaultFolder: root.isDefaultFolder,
        knownSha256,
      });
    }
  }

  // 2. All Scarlet projects (active projects first, then trashed projects — supports instant back-and-forth moves).
  const knownLinkedDirs = new Set<string>();
  const mediaRows = ctx.db.prepare(`SELECT m.project_id, m.json
    FROM media m JOIN projects p ON p.id = m.project_id
    WHERE m.status <> 'failed'
    ORDER BY (p.deleted_at IS NOT NULL), p.updated_at DESC`)
    .all() as Array<{ project_id: string; json: string }>;

  for (const row of mediaRows) {
    signal?.throwIfAborted();
    let asset: {
      path?: string;
      storage?: string;
      hash?: unknown;
      fingerprintStamp?: { size: number; mtimeMs: number; ctimeMs: number };
    };
    try {
      asset = JSON.parse(row.json);
    } catch {
      continue;
    }
    const isLinked = asset.storage === "linked";
    // Fast skip for library-owned files whose recorded fingerprint size doesn't match any query.
    if (!isLinked && asset.fingerprintStamp && !wantedSizes.has(asset.fingerprintStamp.size)) continue;
    const resolved = await resolveMediaFileAsync(ctx.paths.media(row.project_id), asset as never).catch(() => null);
    if (!resolved) continue;
    if (isLinked && knownLinkedDirs.size < MAX_LINKED_DIRS) {
      knownLinkedDirs.add(dirname(resolved));
    }
    if (asset.fingerprintStamp && !wantedSizes.has(asset.fingerprintStamp.size)) continue;
    const info = await stat(resolved).catch(() => null);
    if (!info?.isFile() || !wantedSizes.has(info.size)) continue;
    const real = await realpath(resolved).catch(() => null);
    if (!real) continue;
    const root = rootMatchFor(real);
    const knownSha256 = isValidSha256(asset.hash) && asset.fingerprintStamp && sameFileStamp(info, asset.fingerprintStamp)
      ? asset.hash
      : undefined;
    addCandidate(real, info, {
      ownedByProject: !isLinked || isInsideProjectMediaDir(libraryReal, real),
      inDefaultFolder: Boolean(root?.isDefaultFolder),
      inAllowedRoot: Boolean(root),
      fromMediaRow: true,
      knownSha256,
    });
  }

  await evaluateUnresolved(checkedPerQuery);
  if (allResolved()) {
    return results.map(r => r ?? { status: "missing" });
  }

  // 3. Walk allowed video folders (Scarlet default video folder + enabled Settings › Media › Video folders).
  for (const root of roots) {
    signal?.throwIfAborted();
    const visitedDirs = new Set<string>();
    const skipLibrary = !isInsideDir(libraryReal, root.realPath);
    let scannedEntries = 0;

    const walk = async (dir: string, depth: number): Promise<void> => {
      signal?.throwIfAborted();
      if (depth > MAX_DEPTH || scannedEntries >= MAX_ENTRIES_PER_FOLDER) return;
      const dirReal = await realpath(dir).catch(() => null);
      if (!dirReal || !isInsideDir(root.realPath, dirReal)) return;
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
        signal?.throwIfAborted();
        if (scannedEntries >= MAX_ENTRIES_PER_FOLDER) break;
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

        if (!fileReal || !info?.isFile() || !wantedSizes.has(info.size)) continue;
        addCandidate(fileReal, info, {
          ownedByProject: false,
          inDefaultFolder: root.isDefaultFolder,
          inAllowedRoot: true,
        });
      }

      for (const sub of subdirs) {
        if (scannedEntries >= MAX_ENTRIES_PER_FOLDER) break;
        await walk(sub, depth + 1);
      }
    };

    await walk(root.realPath, 0);
  }

  await evaluateUnresolved(checkedPerQuery);
  if (allResolved()) {
    return results.map(r => r ?? { status: "missing" });
  }

  // 4. Direct O(1) filename lookups (no directory listing) in standard ~/Movies (~/Videos) and known linked media dirs.
  const unresolvedNames = new Set<string>();
  for (let i = 0; i < queries.length; i++) {
    if (results[i]) continue;
    const clean = sanitizeBasename(queries[i]!.name);
    if (clean) unresolvedNames.add(clean);
  }

  if (unresolvedNames.size > 0) {
    const moviesDir = join(resolveHomeDir(ctx), process.platform === "darwin" ? "Movies" : "Videos");
    const moviesDirReal = await realpath(moviesDir).catch(() => null);
    const directTargets: Array<{ dir: string; isHomeMovies: boolean }> = [];
    if (moviesDirReal) directTargets.push({ dir: moviesDirReal, isHomeMovies: true });
    for (const dir of knownLinkedDirs) {
      const dirReal = await realpath(dir).catch(() => null);
      if (!dirReal || (moviesDirReal && samePathKey(dirReal) === samePathKey(moviesDirReal))) continue;
      if (isInsideDir(libraryReal, dirReal)) continue;
      directTargets.push({ dir: dirReal, isHomeMovies: false });
    }

    for (const target of directTargets) {
      signal?.throwIfAborted();
      for (const safeName of unresolvedNames) {
        signal?.throwIfAborted();
        const candidatePath = join(target.dir, safeName);
        const info = await stat(candidatePath).catch(() => null);
        if (!info?.isFile() || !wantedSizes.has(info.size)) continue;
        const real = await realpath(candidatePath).catch(() => null);
        if (!real) continue;
        if (!target.isHomeMovies && isInsideDir(libraryReal, real)) continue;
        if (target.isHomeMovies && !isInsideDir(target.dir, real)) continue;
        const root = rootMatchFor(real);
        addCandidate(real, info, {
          ownedByProject: false,
          inDefaultFolder: Boolean(root?.isDefaultFolder),
          inAllowedRoot: Boolean(root),
          inHomeMovies: target.isHomeMovies,
        });
      }
    }

    await evaluateUnresolved(checkedPerQuery);
  }

  return results.map(r => r ?? { status: "missing" });
}
