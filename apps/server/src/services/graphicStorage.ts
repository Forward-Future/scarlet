import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setImmediate as yieldToEditor } from "node:timers/promises";
import { compactGraphicMovie, graphicFileStamp, hashFile, packSeekableGraphic, rememberGraphicStamp, seekableGraphicsSupported } from "@scarlet/render";
import { graphicsAreCold } from "./graphicArchive.js";
import type { Ctx } from "../context.js";
import { freeDiskBytes } from "./diskSpace.js";
import { editorFirst } from "./editorFirst.js";
import { invalidateProjectSize } from "./projectSize.js";
import { checkedProjectDir, CRITICAL_DISK_BYTES, projectBusy } from "./storage.js";

/** Both new draws and library maintenance stage in a private, disposable work folder. */
export async function prepareGraphicMovie(source: string, work: string, signal: AbortSignal, sourceHash?: string) {
  try {
    const info = await lstat(source);
    // Don't fill a nearly full drive while trying to make room. The original remains usable.
    if (!info.isFile() || (await freeDiskBytes(work) ?? 0) < info.size + CRITICAL_DISK_BYTES) return;
    const path = join(work, "compact.mov");
    let hash: string | undefined;
    if (await compactGraphicMovie(source, path, { signal, sourceHash, onHash: value => { hash = value; } }) && hash) {
      return { path, hash };
    }
    return null;
  } catch (error) {
    signal.throwIfAborted();
    if (sourceHash) throw error;
    // A newly drawn graphic is already complete. If storage optimization fails, import it as drawn.
  }
}

const MANY = Symbol("many");
type PathOwner = string | typeof MANY;
type PathIndex = { byProject: Map<string, PathOwner>; byPath: Map<string, PathOwner> };
type PassCache = { existingTables: Set<string>; paths?: PathIndex };

// Match SQLite's ASCII-only COLLATE NOCASE rather than Unicode case folding.
const foldAscii = (s: string) => s.replace(/[A-Z]/g, c => c.toLowerCase());

function recordPathOwner(map: Map<string, PathOwner>, key: string, id: string) {
  const existing = map.get(key);
  if (existing === undefined) map.set(key, id);
  else if (existing !== id) map.set(key, MANY);
}

function ownedByOther(map: Map<string, PathOwner>, key: string, id: string) {
  const existing = map.get(key);
  return existing !== undefined && existing !== id;
}

function loadPathIndex(ctx: Ctx): PathIndex {
  const byProject = new Map<string, PathOwner>();
  const byPath = new Map<string, PathOwner>();
  // Include every media row (non-ready, soft-removed, and deleted projects) to match the live SQL scan.
  const rows = ctx.db.prepare("SELECT id, project_id, json_extract(json, '$.path') AS path FROM media")
    .all() as { id: string; project_id: string; path: unknown }[];
  for (const row of rows) {
    if (typeof row.path !== "string") continue;
    const folded = foldAscii(row.path);
    recordPathOwner(byProject, `${row.project_id}\0${folded}`, row.id);
    recordPathOwner(byPath, folded, row.id);
  }
  return { byProject, byPath };
}

function hasPathCollision(ctx: Ctx, id: string, project: string, relPath: string, absPath: string, cache?: PassCache) {
  if (!cache) {
    return !!ctx.db.prepare(`SELECT 1 FROM media WHERE id<>? AND
      ((project_id=? AND json_extract(json,'$.path') COLLATE NOCASE IN (?,?))
        OR json_extract(json,'$.path') COLLATE NOCASE IN (?,?))`)
      .get(id, project, relPath, relPath + ".zst", absPath, absPath + ".zst");
  }
  const index = cache.paths ??= loadPathIndex(ctx);
  const rel = foldAscii(relPath);
  const abs = foldAscii(absPath);
  return ownedByOther(index.byProject, `${project}\0${rel}`, id) ||
    ownedByOther(index.byProject, `${project}\0${rel}.zst`, id) ||
    ownedByOther(index.byPath, abs, id) ||
    ownedByOther(index.byPath, `${abs}.zst`, id);
}

function tableExists(ctx: Ctx, name: string, cache?: PassCache) {
  if (cache?.existingTables.has(name)) return true;
  const exists = !!ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  // Only cache presence so tables created mid-pass during linking or hand-off are still noticed.
  if (exists) cache?.existingTables.add(name);
  return exists;
}

function idle(ctx: Ctx, project: string, cache?: PassCache) {
  if (ctx.shutdown.aborted || editorFirst.editorActive() || projectBusy(ctx, project)) return false;
  if (!ctx.db.prepare("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL AND media_paused = 0").get(project)) return false;
  // A paused move resumes against a snapshot of both the media rows and file sizes.
  return !tableExists(ctx, "linked_outgoing", cache) ||
    !ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=?").get(project);
}

function candidate(ctx: Ctx, id: string, cache?: PassCache) {
  const m = ctx.repos.projects.getMedia(id);
  if (!m || m.status !== "ready" || m.kind !== "graphic" || m.provenance?.by !== "agent" ||
      (m.storage !== undefined && m.storage !== "library") || m.hasAudio || !m.hash || !/^[a-f0-9]{64}$/.test(m.hash) ||
      !/^med_[a-zA-Z0-9]+$/.test(id) || m.path !== id + ".mov" ||
      !m.graphic?.source.match(/^graphics\/gfx_[a-zA-Z0-9]+\/index\.html$/)) return;
  const project = m.projectId;
  const dir = join(checkedProjectDir(ctx, project), "media");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const path = join(dir, m.path);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) return;
  if (hasPathCollision(ctx, id, project, m.path, path, cache)) return;
  if (tableExists(ctx, "linked_sends", cache) &&
      ctx.db.prepare("SELECT 1 FROM linked_sends s, json_each(s.job,'$.items') i WHERE json_extract(i.value,'$.source')=?")
        .get(path)) return;
  if (tableExists(ctx, "linked_handoff_graphics", cache) &&
      ctx.db.prepare("SELECT 1 FROM linked_handoff_graphics WHERE media_id=? AND until_ms>=?").get(id, Date.now())) return;
  return { project, id, path, info, hash: m.hash };
}

type Candidate = NonNullable<ReturnType<typeof candidate>>;

function sameFile(a: Stats, b: Stats) {
  return a.nlink === b.nlink && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function unchanged(ctx: Ctx, before: Candidate) {
  if (!idle(ctx, before.project)) return false;
  const current = candidate(ctx, before.id);
  return current && current.path === before.path && current.hash === before.hash && sameFile(before.info, current.info);
}

/** Change only the fingerprint. All versions, including rejected and superseded edits, still use the same media ID. */
function record(ctx: Ctx, asset: Candidate, hash: string) {
  // Unstamped uploads use local previews, including after a move to a different computer.
  const { size, mtimeMs, ctimeMs } = lstatSync(asset.path);
  const updated = ctx.db.prepare(`UPDATE media SET json = CASE WHEN json_extract(json, '$.fingerprintStamp') IS NULL
    THEN json_set(json, '$.hash', ?) ELSE json_set(json, '$.hash', ?, '$.fingerprintStamp', json(?)) END WHERE id = ?`)
    .run(hash, hash, JSON.stringify({ size, mtimeMs, ctimeMs }), asset.id);
  if (!updated.changes) throw new Error("The graphic is no longer in the project.");
  ctx.db.afterCommit(() => {
    invalidateProjectSize(ctx, asset.project);
    const media = ctx.repos.projects.getMedia(asset.id);
    if (media) ctx.bus.publish({ type: "media.updated", projectId: asset.project, media });
  });
}

/** Keep a link to the original until SQLite commits. Readers always see one complete movie at the original path. */
function install(ctx: Ctx, asset: Candidate, movie: { path: string; hash: string }) {
  const backup = join(ctx.paths.tmp, `original-${asset.id}-${movie.hash}.mov`);
  let linked = false, replaced = false;
  try {
    ctx.db.transaction(() => {
      if (!unchanged(ctx, asset)) return;
      linkSync(asset.path, backup);
      linked = true;
      renameSync(movie.path, asset.path);
      replaced = true;
      record(ctx, asset, movie.hash);
    }, "immediate")();
  } catch (error) {
    if (replaced) renameSync(backup, asset.path);
    else if (linked) unlinkSync(backup);
    // Don't repeat a full conversion every idle pass if this drive cannot install it.
    // A busy file or a failed database commit can still succeed next time.
    const { syscall, code } = error as NodeJS.ErrnoException;
    if (!replaced && (syscall === "link" || syscall === "rename")) {
      if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "ENOSYS" || code === "EXDEV") return "unsupported";
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") return "protected";
    }
    throw error;
  }
  if (linked) unlinkSync(backup);
  return replaced;
}

/** A quit between the atomic rename and COMMIT can leave a complete new movie with the old fingerprint. */
async function recover(ctx: Ctx) {
  for (const name of await readdir(ctx.paths.tmp)) {
    const match = /^original-(med_[a-zA-Z0-9]+)-([a-f0-9]{64})\.mov$/.exec(name);
    if (!match || ctx.shutdown.aborted) continue;
    try {
      const backup = join(ctx.paths.tmp, name);
      const hash = match[2]!;
      const asset = candidate(ctx, match[1]!);
      if (!asset || !idle(ctx, asset.project)) continue;
      const original = await lstat(backup);
      if (!original.isFile()) continue;
      const swapped = !sameFile(asset.info, original);
      if (swapped && await hashFile(asset.path, undefined, ctx.shutdown) !== hash) continue;
      const pending = swapped && asset.hash !== hash;
      if (pending && await hashFile(backup, undefined, ctx.shutdown) !== asset.hash) continue;
      ctx.db.transaction(() => {
        if (!unchanged(ctx, asset) || !sameFile(original, lstatSync(backup))) return;
        if (pending) record(ctx, asset, hash);
        ctx.db.afterCommit(() => unlinkSync(backup));
      }, "immediate")();
    } catch {
      if (!ctx.shutdown.aborted) ctx.log("[storage] kept an interrupted graphic conversion for the next pass");
    }
  }
}

/** Only the catalog snapshot is shared across turns. Recheck each file and its project before changing it. */
async function* storedGraphics(ctx: Ctx, inspected: Map<string, string>, order: "ASC" | "DESC") {
  if (ctx.shutdown.aborted || editorFirst.editorActive()) return;
  const rows = ctx.db.prepare(`SELECT m.id, m.project_id, json_extract(m.json, '$.hash') AS hash FROM media m JOIN projects p ON p.id=m.project_id
    WHERE p.deleted_at IS NULL AND p.media_paused=0 AND m.status='ready'
      AND json_extract(m.json, '$.graphic.source') IS NOT NULL AND json_extract(m.json, '$.path') LIKE '%.mov'
    ORDER BY p.updated_at ${order}, m.created_at`).all() as { id: string; project_id: string; hash: string | null }[];
  for (const row of rows) {
    if (row.hash && inspected.get(row.id) === row.hash) continue;
    // Already packed movies have no file left to read asynchronously. Even that pass must yield to playback.
    await yieldToEditor();
    if (ctx.shutdown.aborted || editorFirst.editorActive()) return;
    yield row;
  }
}

/** Visit the whole media catalog, including graphics that only occur in earlier versions. One file at a time. */
export async function compactStoredGraphics(ctx: Ctx, inspected = new Map<string, string>(), unsupportedVolumes = new Set<number>()) {
  await recover(ctx);
  let changed = 0;
  const cache: PassCache = { existingTables: new Set() };
  for await (const row of storedGraphics(ctx, inspected, "DESC")) {
    try {
      const asset = candidate(ctx, row.id, cache);
      if (!asset || asset.info.nlink !== 1 || unsupportedVolumes.has(asset.info.dev) || !idle(ctx, asset.project, cache)) continue;
      const work = join(ctx.paths.tmp, "graphic-" + randomUUID());
      const signal = ctx.mediaSignal(asset.project);
      await mkdir(work, { mode: 0o700 });
      try {
        const movie = await prepareGraphicMovie(asset.path, work, signal, asset.hash);
        if (movie === null) inspected.set(asset.id, asset.hash);
        if (!movie || signal.aborted) continue;
        const installed = install(ctx, asset, movie);
        if (installed === "unsupported") unsupportedVolumes.add(asset.info.dev);
        else if (installed === "protected") inspected.set(asset.id, asset.hash);
        else if (installed) {
          inspected.set(asset.id, movie.hash);
          changed++;
        }
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    } catch {
      if (!ctx.shutdown.aborted) ctx.log(`[storage] kept graphic ${row.id}, will retry when idle`);
    }
  }
  return changed;
}

/** A directory sync makes the new entry durable before removing the previous representation. */
function publishArchive(ctx: Ctx, asset: Candidate, staged: string, archive: string) {
  return ctx.db.transaction(() => {
    if (!unchanged(ctx, asset) || !graphicsAreCold(ctx, asset.project) || encoding(ctx)) return false;
    const original = graphicFileStamp(asset.path, { kind: "graphic", path: basename(asset.path), hash: asset.hash }, asset.info)!;
    // A hard link publishes exclusively, with no overwrite and no moment without a complete copy.
    const verified = lstatSync(staged);
    linkSync(staged, archive);
    unlinkSync(staged);
    if (process.platform !== "win32") {
      const fd = openSync(dirname(archive), "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    const stored = lstatSync(archive);
    if (!stored.isFile() || stored.dev !== verified.dev || stored.ino !== verified.ino || stored.size !== verified.size ||
        stored.mtimeMs !== verified.mtimeMs || !sameFile(asset.info, lstatSync(asset.path))) return false;
    rememberGraphicStamp(asset.path, asset.hash, original, stored, true);
    if (!sameFile(stored, lstatSync(archive)) || !sameFile(asset.info, lstatSync(asset.path))) return false;
    unlinkSync(asset.path);
    return true;
  }, "immediate")();
}

function encoding(ctx: Ctx) {
  return !!ctx.db.prepare("SELECT 1 FROM renders WHERE state IN ('queued','running') LIMIT 1").get();
}

/** No waiting on a project open, playback or export. Stop between blocks and recheck inside the publication lock. */
export async function archiveStoredGraphics(ctx: Ctx, skipped = new Map<string, string>(), unsupportedVolumes = new Set<number>()) {
  if (!seekableGraphicsSupported() || ctx.shutdown.aborted || editorFirst.editorActive() || encoding(ctx)) return 0;
  let changed = 0;
  const cold = new Map<string, boolean>();
  const cache: PassCache = { existingTables: new Set() };
  for await (const { id, project_id: project } of storedGraphics(ctx, skipped, "ASC")) {
    if (!cold.has(project)) cold.set(project, idle(ctx, project, cache) && graphicsAreCold(ctx, project));
    if (!cold.get(project)) continue;
    let volume: number | undefined;
    try {
      const asset = candidate(ctx, id, cache);
      if (!asset || asset.info.nlink !== 1 || asset.info.size < 1024 * 1024) continue;
      volume = asset.info.dev;
      if (unsupportedVolumes.has(volume)) continue;
      if (encoding(ctx)) break;
      if (!idle(ctx, project, cache) || !graphicsAreCold(ctx, project)) { cold.set(project, false); continue; }
      const archive = asset.path + ".zst";
      // Never replace an unexpected file. A crash between publication and unlink may leave both good copies.
      if (lstatSync(archive, { throwIfNoEntry: false })) continue;
      if ((await freeDiskBytes(ctx.paths.tmp) ?? 0) < asset.info.size + CRITICAL_DISK_BYTES) break;
      const work = join(ctx.paths.tmp, "graphic-" + randomUUID());
      const staged = join(work, "movie.zst");
      await mkdir(work, { mode: 0o700 });
      const stop = new AbortController();
      const signal = AbortSignal.any([ctx.shutdown, ctx.mediaSignal(project), stop.signal]);
      const check = setInterval(() => {
        try {
          if (editorFirst.editorActive() || encoding(ctx) || !graphicsAreCold(ctx, project)) stop.abort();
        } catch { stop.abort(); }
      }, 150).unref();
      try {
        const packed = await packSeekableGraphic(asset.path, staged, { signal, sourceHash: asset.hash });
        if (!packed) { skipped.set(id, asset.hash); continue; }
        if (!signal.aborted && publishArchive(ctx, asset, staged, archive)) {
          invalidateProjectSize(ctx, project);
          changed++;
        }
      } finally {
        clearInterval(check);
        await rm(work, { recursive: true, force: true });
      }
    } catch (error) {
      if (ctx.shutdown.aborted || editorFirst.editorActive() || encoding(ctx)) break;
      const code = (error as NodeJS.ErrnoException).code;
      if (["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EROFS", "EPERM", "EACCES"].includes(code ?? "")) {
        if (volume !== undefined && ["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(code ?? "")) unsupportedVolumes.add(volume);
        cold.set(project, false);
        skipped.set(id, ctx.repos.projects.getMedia(id)?.hash ?? "");
      }
    }
  }
  return changed;
}

export function scheduleGraphicCompaction(ctx: Ctx) {
  const skipped = new Map<string, string>();
  const inspected = new Map<string, string>();
  const unsupportedVolumes = new Set<number>();
  let timer: NodeJS.Timeout;
  const run = () => {
    // Don't scan the catalog during playback, or make a short editing session wait a full cycle afterward.
    if (editorFirst.editorActive()) {
      timer = setTimeout(run, 60_000).unref();
      return;
    }
    void ctx.track(compactStoredGraphics(ctx, inspected, unsupportedVolumes).then(async count => {
      if (count) ctx.log(`[storage] compacted ${count} graphics`);
      const stored = await archiveStoredGraphics(ctx, skipped, unsupportedVolumes);
      if (stored) ctx.log(`[storage] compressed ${stored} idle graphics`);
    }).catch(() => ctx.log("[storage] graphic cleanup will retry when idle")).finally(() => {
      if (!ctx.shutdown.aborted) timer = setTimeout(run, editorFirst.editorActive() ? 60_000 : 15 * 60_000).unref();
    }));
  };
  timer = setTimeout(run, 60_000).unref();
  return () => clearTimeout(timer);
}
