import { lstatSync, readdirSync, renameSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import type { StorageProject, StorageSelection } from "@scarlet/shared";
import { engineIsAlive, type Ctx } from "../context.js";
import { conflict } from "../errors.js";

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

function cacheDir(ctx: Ctx, id: string): string | undefined {
  const dir = join(checkedProjectDir(ctx, id), "segments");
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return dir;
}

export function projectBusy(ctx: Ctx, id: string): boolean {
  // Other engine instances also publish their jobs to this database.
  // Trashed projects cannot claim queued work. Preserve it for Restore, but
  // only an actual worker needs to delay permanently removing the project.
  if (ctx.projectWorkPending(id) || ctx.db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM renders WHERE project_id=? AND state IN ('queued','running')) OR
    EXISTS (SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.project_id=?
      AND (t.state IN ('claimed','running') OR (p.deleted_at IS NULL AND t.state IN ('queued','waiting_for_user')))) OR
    EXISTS (SELECT 1 FROM media m JOIN projects p ON p.id=m.project_id
      WHERE m.project_id=? AND m.status NOT IN ('ready','failed')
      AND (m.ingest_pid IS NOT NULL OR (p.deleted_at IS NULL AND p.media_paused=0)))`).get(id, id, id)) return true;
  const cacheWorkers = ctx.db.prepare(`SELECT DISTINCT r.worker_pid FROM source_cache_requests r
    JOIN media m ON m.id=r.media_id WHERE m.project_id=? AND r.worker_pid IS NOT NULL`).all(id) as { worker_pid: number }[];
  return cacheWorkers.some(({ worker_pid }) => engineIsAlive(ctx, worker_pid));
}

const lstatOf = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined;
  throw error;
});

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

export async function storageProjects(ctx: Ctx): Promise<StorageProject[]> {
  const rows = ctx.db.prepare("SELECT id,name,deleted_at AS deletedAt FROM projects ORDER BY name COLLATE NOCASE,id").all() as (StorageSelection & { name: string })[];
  const result: StorageProject[] = [];
  for (const row of rows) {
    const dir = !row.deletedAt && cacheDir(ctx, row.id);
    const files = dir ? await readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    }) : [];
    const segments = files.filter(f => f.isFile() && segmentName.test(f.name)).map(f => f.name);
    result.push({ ...row, segments, busy: projectBusy(ctx, row.id), missingSource: segments.length > 0 && await missingSource(ctx, row.id) });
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

/** A cached render claimed for deletion: no render looks for it under this name. */
const CLAIMED = ".clearing-";

/**
 * Claim the cached renders `clearSegments` will delete, by renaming each out of the names renders look for. Called while
 * the selection is checked, in the same transaction: a render that starts after it finds nothing to reuse and makes
 * its segment again, instead of reusing one that is then deleted under it. A file that can't be renamed, such as one in
 * use on Windows, isn't claimed and stays. Claims an earlier clear couldn't delete are picked up again.
 */
export function segmentFiles(ctx: Ctx, id: string): string[] {
  const dir = cacheDir(ctx, id);
  if (!dir) return [];
  const claimed: string[] = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile()) continue;
    if (file.name.startsWith(CLAIMED) && segmentName.test(file.name.slice(CLAIMED.length))) claimed.push(join(dir, file.name));
    else if (segmentName.test(file.name)) {
      const target = join(dir, CLAIMED + file.name);
      try {
        renameSync(join(dir, file.name), target);
        claimed.push(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") ctx.log(`[storage] kept the cached render ${file.name} of ${id}: ${(error as Error).message}`);
      }
    }
  }
  return claimed;
}

/**
 * Delete a project's cached renders, claimed by `segmentFiles`, outside any transaction and without blocking the engine.
 * A file that can't be deleted, such as one in use on Windows, stays for the next clear and stops no other.
 */
export async function clearSegments(ctx: Ctx, id: string, files = segmentFiles(ctx, id)): Promise<void> {
  const failed: string[] = [];
  await Promise.all(files.map(file => unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") failed.push(`${basename(file)}: ${error.message}`);
  })));
  if (failed.length) ctx.log(`[storage] couldn't clear ${failed.length} cached ${failed.length === 1 ? "render" : "renders"} of ${id}: ${failed[0]}`);
}
