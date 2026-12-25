import { lstat, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ProjectSummary } from "@scarlet/shared";
import type { Ctx } from "../context.js";

export const IDLE_TTL_MS = 5 * 60_000;
export const ACTIVE_TTL_MS = 5_000;
const MAX_CONCURRENT = 6;
// Keep a large folder moving without filling the filesystem queue during simultaneous library and detail reads.
const FILE_BATCH_SIZE = 6;
const MAX_FILE_BATCHES = 3;
let activeBatches = 0;
const waitingBatches: Array<() => void> = [];
const SAFE_PROJECT_ID = /^[a-zA-Z0-9_-]+$/;
const CACHE_DIRS = new Set(["proxies", "segments", "renders", "waveforms"]);

export interface ProjectSizeMeasurement {
  sizeBytes: number;
  cacheBytes: number;
}

interface SizeRevision {
  updatedAt?: string;
  mediaCount: number;
}

function sameRevision(a: SizeRevision, b: SizeRevision) {
  return a.updatedAt === b.updatedAt && a.mediaCount === b.mediaCount;
}

interface CachedEntry extends ProjectSizeMeasurement, SizeRevision {
  measuredAt: number;
}

interface SizeJob extends SizeRevision {
  generation: number;
  result: Promise<ProjectSizeMeasurement>;
}

interface CacheState {
  entries: Map<string, CachedEntry>;
  inflight: Map<string, SizeJob>;
  generation: number;
  refreshing?: Promise<void>;
}

interface LinkedMediaRow {
  project_id: string;
  path: string | null;
  stamped_size: number | null;
}

const caches = new WeakMap<Ctx, CacheState>();

function cacheFor(ctx: Ctx): CacheState {
  let state = caches.get(ctx);
  if (!state) {
    state = { entries: new Map(), inflight: new Map(), generation: 0 };
    caches.set(ctx, state);
  }
  return state;
}

/** Drop cached size figures after storage cleanup or pruning so the next project list reads fresh disk totals. */
export function invalidateProjectSize(ctx: Ctx, projectId?: string): void {
  const state = caches.get(ctx);
  if (!state) return;
  state.generation += 1;
  if (projectId === undefined) {
    state.entries.clear();
    state.inflight.clear();
  } else {
    state.entries.delete(projectId);
    state.inflight.delete(projectId);
  }
}

const lstatBig = (path: string) =>
  lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

/**
 * Measure one project's logical size on disk: everything inside `projects/<id>/` (without following symlinks
 * and deduplicating hardlinks within the project) plus any linked external media files.
 * Rebuildable cache subfolders (`proxies`, `segments`, `renders`, `waveforms`) are tracked separately in `cacheBytes`.
 */
export async function measureProjectSize(
  ctx: Ctx,
  projectId: string,
  linkedRows?: readonly LinkedMediaRow[],
): Promise<ProjectSizeMeasurement> {
  let sizeBytes = 0;
  let cacheBytes = 0;
  const seenInodes = new Set<string>();
  let resolvedFolder: string | undefined;

  const countFile = async (fullPath: string, isCache: boolean): Promise<void> => {
    const info = await lstatBig(fullPath).catch(() => undefined);
    if (!info || info.isSymbolicLink() || !info.isFile()) return;
    if (info.nlink > 1n && info.ino !== 0n) {
      const key = `${info.dev}:${info.ino}`;
      if (seenInodes.has(key)) return;
      seenInodes.add(key);
    }
    const bytes = Number(info.size);
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    sizeBytes += bytes;
    if (isCache) cacheBytes += bytes;
  };

  const countBatch = async (files: readonly string[], isCache: boolean): Promise<void> => {
    if (activeBatches >= MAX_FILE_BATCHES) await new Promise<void>(resolve => waitingBatches.push(resolve));
    else activeBatches++;
    try {
      await Promise.all(files.map(file => countFile(file, isCache)));
    } finally {
      const next = waitingBatches.shift();
      if (next) next();
      else activeBatches--;
    }
  };

  const walk = async (dir: string, isCache: boolean): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".clearing-")) continue;
      const full = join(dir, entry.name);
      if (entry.isFile()) files.push(full);
      // Drain before descending so an unreadable subdirectory cannot discard files already visited.
      if (files.length === FILE_BATCH_SIZE || (files.length && entry.isDirectory())) {
        await countBatch(files, isCache);
        files.length = 0;
      }
      if (entry.isDirectory()) {
        await walk(full, isCache);
      }
    }
    if (files.length) await countBatch(files, isCache);
  };

  if (SAFE_PROJECT_ID.test(projectId)) {
    const folder = ctx.paths.project(projectId);
    const rootInfo = await lstatBig(folder).catch(() => undefined);
    if (rootInfo && !rootInfo.isSymbolicLink() && rootInfo.isDirectory()) {
      resolvedFolder = resolve(folder);
      const topEntries = await readdir(folder, { withFileTypes: true }).catch(() => []);
      // Measure non-cache entries before cache entries so any file hardlinked across both counts as project media.
      const nonCache = topEntries.filter(e => !e.isDirectory() || !CACHE_DIRS.has(e.name));
      const cache = topEntries.filter(e => e.isDirectory() && CACHE_DIRS.has(e.name));
      for (const entry of [...nonCache, ...cache]) {
        if (entry.isSymbolicLink() || entry.name.startsWith(".clearing-")) continue;
        const full = join(folder, entry.name);
        if (entry.isDirectory()) {
          await walk(full, CACHE_DIRS.has(entry.name)).catch(() => {});
        } else if (entry.isFile()) {
          await countBatch([full], false);
        }
      }
    }
  }

  const linked = linkedRows ?? (ctx.db
    .prepare(
      `SELECT project_id, json_extract(json, '$.path') AS path, json_extract(json, '$.fingerprintStamp.size') AS stamped_size
       FROM media
       WHERE project_id = ? AND json_extract(json, '$.storage') = 'linked'`,
    )
    .all(projectId) as LinkedMediaRow[]);

  const seenLinkedPaths = new Set<string>();
  const normKey = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const folderPrefix = resolvedFolder ? normKey(resolvedFolder + sep) : undefined;
  for (const row of linked) {
    if (!row.path) continue;
    const normalized = isAbsolute(row.path) ? resolve(row.path) : row.path;
    const key = normKey(normalized);
    if (seenLinkedPaths.has(key)) continue;
    seenLinkedPaths.add(key);
    if (folderPrefix && key.startsWith(folderPrefix)) continue;

    // Prefer the recorded fingerprint size so polling never wakes sleeping external drives or network shares.
    if (typeof row.stamped_size === "number" && Number.isFinite(row.stamped_size) && row.stamped_size >= 0) {
      sizeBytes += Math.trunc(row.stamped_size);
      continue;
    }
    if (!isAbsolute(row.path)) continue;
    const info = await stat(row.path, { bigint: true }).catch(() => undefined);
    if (!info || !info.isFile()) continue;
    if (info.nlink > 1n && info.ino !== 0n) {
      const key = `${info.dev}:${info.ino}`;
      if (seenInodes.has(key)) continue;
      seenInodes.add(key);
    }
    const bytes = Number(info.size);
    if (Number.isFinite(bytes) && bytes > 0) sizeBytes += bytes;
  }

  return { sizeBytes: Math.max(0, Math.trunc(sizeBytes)), cacheBytes: Math.max(0, Math.trunc(cacheBytes)) };
}

/**
 * Attach `sizeBytes` and `cacheBytes` to project summaries for `GET /projects` and `GET /projects/:id`.
 * Results are cached briefly per engine context (5 min idle, 5 s while active) and refreshed immediately
 * whenever a project's `updatedAt` or `mediaCount` changes or storage cleanup invalidates it.
 * The library can show the last known totals for unchanged projects during a background refresh.
 * A first measurement, an explicit invalidation or a detail request still waits for current figures.
 */
export async function withProjectSizes(
  ctx: Ctx, summaries: ProjectSummary[], mode: "current" | "library" = "current",
): Promise<ProjectSummary[]> {
  if (!summaries.length) return summaries;
  const state = cacheFor(ctx);
  const now = Date.now();
  const stale: ProjectSummary[] = [];
  const expired: ProjectSummary[] = [];
  const results = new Map<string, ProjectSizeMeasurement>();

  for (const s of summaries) {
    const cached = state.entries.get(s.id);
    const ttl = s.activity?.length ? ACTIVE_TTL_MS : IDLE_TTL_MS;
    if (!cached || !sameRevision(cached, s)) {
      stale.push(s);
    } else if (now - cached.measuredAt < ttl) {
      results.set(s.id, cached);
    } else if (mode === "library") {
      results.set(s.id, cached);
      expired.push(s);
    } else {
      stale.push(s);
    }
  }

  if (expired.length && !state.refreshing) {
    // Defer the linked-media query as well as the directory walks. A later poll picks up the totals.
    const generation = state.generation;
    const refresh = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (generation === state.generation) await withProjectSizes(ctx, expired);
    }).catch(() => ctx.log("[storage] Could not refresh project sizes. Will retry on the next library update."))
      .finally(() => { state.refreshing = undefined; });
    state.refreshing = ctx.track(refresh);
  }

  if (stale.length) {
    const linkedByProject = new Map<string, LinkedMediaRow[]>();
    const allLinked = stale.length === 1
      ? (ctx.db
          .prepare(
            `SELECT project_id, json_extract(json, '$.path') AS path, json_extract(json, '$.fingerprintStamp.size') AS stamped_size
             FROM media
             WHERE project_id = ? AND json_extract(json, '$.storage') = 'linked'`,
          )
          .all(stale[0]!.id) as LinkedMediaRow[])
      : (ctx.db
          .prepare(
            `SELECT project_id, json_extract(json, '$.path') AS path, json_extract(json, '$.fingerprintStamp.size') AS stamped_size
             FROM media
             WHERE project_id IN (SELECT value FROM json_each(?)) AND json_extract(json, '$.storage') = 'linked'`,
          )
          .all(JSON.stringify([...new Set(stale.map(s => s.id))])) as LinkedMediaRow[]);

    for (const row of allLinked) {
      let bucket = linkedByProject.get(row.project_id);
      if (!bucket) linkedByProject.set(row.project_id, bucket = []);
      bucket.push(row);
    }

    const gen = state.generation;
    let cursor = 0;
    const worker = async () => {
      while (cursor < stale.length) {
        const s = stale[cursor++]!;
        const active = state.inflight.get(s.id);
        if (active?.generation === gen && sameRevision(active, s)) {
          results.set(s.id, await active.result);
          continue;
        }
        // Linked media was read before the walk. A newer revision must get its own measurement.
        const revision = { updatedAt: s.updatedAt, mediaCount: s.mediaCount };
        const result = measureProjectSize(ctx, s.id, linkedByProject.get(s.id) ?? []);
        const job = { ...revision, generation: gen, result };
        if (state.generation === gen) state.inflight.set(s.id, job);
        try {
          const measured = await result;
          results.set(s.id, measured);
          if (state.generation === gen && state.inflight.get(s.id) === job) {
            state.entries.set(s.id, { ...measured, ...revision, measuredAt: Date.now() });
          }
        } finally {
          if (state.inflight.get(s.id) === job) state.inflight.delete(s.id);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT, stale.length) }, worker));
  }

  return summaries.map(s => {
    const size = results.get(s.id);
    return size ? { ...s, sizeBytes: size.sizeBytes, cacheBytes: size.cacheBytes } : s;
  });
}
