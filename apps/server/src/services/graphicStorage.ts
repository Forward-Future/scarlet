import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { compactGraphicMovie, hashFile } from "@scarlet/render";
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

function idle(ctx: Ctx, project: string) {
  if (ctx.shutdown.aborted || editorFirst.editorActive() || projectBusy(ctx, project)) return false;
  if (!ctx.db.prepare("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NULL AND media_paused = 0").get(project)) return false;
  // A paused move resumes against a snapshot of both the media rows and file sizes.
  return !ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_outgoing'").get() ||
    !ctx.db.prepare("SELECT 1 FROM linked_outgoing WHERE project=?").get(project);
}

function candidate(ctx: Ctx, id: string) {
  const m = ctx.repos.projects.getMedia(id);
  if (!m || m.status !== "ready" || m.kind !== "graphic" || m.provenance?.by !== "agent" ||
      m.storage === "linked" || m.hasAudio || !m.hash || !/^[a-f0-9]{64}$/.test(m.hash) ||
      !/^med_[a-zA-Z0-9]+$/.test(id) || m.path !== id + ".mov" ||
      !m.graphic?.source.match(/^graphics\/gfx_[a-zA-Z0-9]+\/index\.html$/)) return;
  const project = m.projectId;
  const dir = join(checkedProjectDir(ctx, project), "media");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  const path = join(dir, m.path);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isFile()) return;
  if (ctx.db.prepare(`SELECT 1 FROM media WHERE id<>? AND
      ((project_id=? AND json_extract(json,'$.path')=?) OR json_extract(json,'$.path')=? COLLATE NOCASE)`)
      .get(id, project, m.path, path)) return;
  if (ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_sends'").get() &&
      ctx.db.prepare("SELECT 1 FROM linked_sends s, json_each(s.job,'$.items') i WHERE json_extract(i.value,'$.source')=?")
        .get(path)) return;
  if (ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='linked_handoff_graphics'").get() &&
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

/** Visit the whole media catalog, including graphics that only occur in earlier versions. One file at a time. */
export async function compactStoredGraphics(ctx: Ctx, inspected = new Map<string, string>(), unsupportedVolumes = new Set<number>()) {
  await recover(ctx);
  const rows = ctx.db.prepare(`SELECT m.id, m.project_id, json_extract(m.json, '$.hash') AS hash FROM media m JOIN projects p ON p.id=m.project_id
    WHERE p.deleted_at IS NULL AND p.media_paused=0 AND m.status='ready'
      AND json_extract(m.json, '$.graphic.source') IS NOT NULL AND json_extract(m.json, '$.path') LIKE '%.mov'
    ORDER BY p.updated_at DESC, m.created_at`).all() as { id: string; project_id: string; hash: string | null }[];
  let changed = 0;
  for (const row of rows) {
    if (ctx.shutdown.aborted || editorFirst.editorActive()) break;
    if (row.hash && inspected.get(row.id) === row.hash) continue;
    try {
      if (!idle(ctx, row.project_id)) continue;
      const asset = candidate(ctx, row.id);
      if (!asset || asset.info.nlink !== 1 || unsupportedVolumes.has(asset.info.dev)) continue;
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

export function scheduleGraphicCompaction(ctx: Ctx) {
  const inspected = new Map<string, string>();
  const unsupportedVolumes = new Set<number>();
  let timer: NodeJS.Timeout;
  const run = () => {
    // Don't scan the catalog during playback, or make a short editing session wait a full cycle afterward.
    if (editorFirst.editorActive()) {
      timer = setTimeout(run, 60_000).unref();
      return;
    }
    void ctx.track(compactStoredGraphics(ctx, inspected, unsupportedVolumes).then(count => {
      if (count) ctx.log(`[storage] compacted ${count} graphics`);
    }).catch(() => ctx.log("[storage] graphic cleanup will retry when idle")).finally(() => {
      if (!ctx.shutdown.aborted) timer = setTimeout(run, editorFirst.editorActive() ? 60_000 : 15 * 60_000).unref();
    }));
  };
  timer = setTimeout(run, 60_000).unref();
  return () => clearTimeout(timer);
}
