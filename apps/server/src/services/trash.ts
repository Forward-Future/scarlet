import { rm } from "node:fs/promises";
import { setImmediate as yieldToEditor, setTimeout as delay } from "node:timers/promises";
import { removeWithRetry } from "@scarlet/render";
import type { StorageSelection } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { syncLinkedMediaAllowlist } from "./mediaPath.js";
import { checkedProjectDir, projectBusy, purgeBlockReason, validateSelection } from "./storage.js";
import { cancelTask } from "./tasks.js";

const TRASH_DAYS = 30;
const DAY = 24 * 60 * 60 * 1000;
const FORCE_WORK_SETTLE_MS = 1000;
const FORCE_PURGE_RETRY_MS = 5000;
/** The window has opened and read its project by then, and startup's own recovery has had its turn. */
const LEFTOVER_EVENTS_AFTER_MS = 45_000;
const LEFTOVER_EVENTS_AT_ONCE = 100;
const LEFTOVER_EVENTS_TURN_MS = 8;

/** When a project moved to the Trash at `deletedAt` is removed for good. */
export const purgeDate = (deletedAt: string) => new Date(Date.parse(deletedAt) + TRASH_DAYS * DAY).toISOString();

/**
 * Keep a durable removal intent so an interruption can never erase a restorable project. The projects' rows go at once;
 * the returned promise settles once their folders have been deleted, or have failed to and wait for the next try.
 */
export function removeTrashed(ctx: Ctx, selected: StorageSelection[], expired = false, opts?: { force?: boolean }): Promise<void> {
  const force = Boolean(opts?.force);
  const settling: string[] = [];
  // Links inside this batch disappear atomically with their sources, regardless of selection order.
  const removing = new Set(selected.map(p => p.id));
  ctx.db.transaction(() => {
    for (const project of selected) {
      if (!project.deletedAt) throw new Error("Expected a trashed project");
      validateSelection(ctx, project, false, { allowBusy: force, removing });
      // What nobody asked for doesn't keep a project from being removed, but can still be letting go of a file.
      if (projectBusy(ctx, project.id) || ctx.projectWorkPending(project.id)) settling.push(project.id);
      if (force) {
        for (const task of ctx.repos.tasks.select("project_id = ? AND state IN ('claimed','running')", [project.id])) {
          cancelTask(ctx, task);
        }
        ctx.db.afterCommit(() => {
          ctx.stopMedia(project.id, true);
          ctx.renders.stopProject(project.id);
        });
      }
      removeRows(ctx, project.id);
    }
  }, "immediate")();
  if (selected.length) {
    syncLinkedMediaAllowlist(ctx);
    ctx.log(`[trash] removed ${selected.length} ${selected.length === 1 ? "project" : "projects"} for good${expired ? ` after ${TRASH_DAYS} days in the trash` : ""}: ${selected.map(p => p.id).join(", ")}`);
  }
  return finishPurges(ctx, settling.length ? new Set(settling) : undefined);
}

/** A project's rows, and a purge row so its folder is deleted after them. Run inside a transaction. */
function removeRows(ctx: Ctx, id: string) {
  ctx.db.prepare("INSERT OR IGNORE INTO storage_purges VALUES (?)").run(id);
  ctx.db.prepare("DELETE FROM task_events WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)").run(id);
  ctx.db.prepare("DELETE FROM notifications WHERE json_extract(json, '$.projectId') = ?").run(id);
  for (const table of ["changes", "notes", "renders", "tasks", "task_usage", "transcripts", "timeline_versions", "activity"]) {
    ctx.db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(id);
  }
  ctx.repos.projects.remove(id);
}

/** Folders being deleted now, so two sweeps never delete the same one at once. */
const deleting = new Map<string, Promise<void>>();

/** Give aborted background jobs a brief moment to release open files before removing their project's folder. */
async function waitForProjectWorkToSettle(ctx: Ctx, id: string): Promise<void> {
  const deadline = Date.now() + FORCE_WORK_SETTLE_MS;
  while (ctx.projectWorkPending(id) && !ctx.shutdown.aborted && Date.now() < deadline) {
    await delay(25, undefined, { signal: ctx.shutdown }).catch(() => undefined);
  }
}

function schedulePurgeRetry(ctx: Ctx) {
  if (ctx.shutdown.aborted) return;
  const timer = setTimeout(() => {
    if (!ctx.shutdown.aborted) void finishPurges(ctx);
  }, FORCE_PURGE_RETRY_MS);
  timer.unref();
  ctx.shutdown.addEventListener("abort", () => clearTimeout(timer), { once: true });
}

/**
 * Delete the folders of projects removed for good. Which ones is decided in the database; the deleting happens outside
 * any transaction and without blocking the engine. Each folder goes on its own: one that can't be deleted yet, such as
 * a file in use on Windows, keeps its purge row for the next try and holds up no other.
 */
function finishPurges(ctx: Ctx, waitForWork?: Set<string>): Promise<void> {
  const pending = ctx.db.prepare("SELECT project_id FROM storage_purges").all() as {project_id: string}[];
  let purged = 0;
  let retryForced = false;
  return ctx.track(Promise.all(pending.map(({ project_id: id }) => {
    let folder: string;
    try {
      // A project still in the library keeps its folder; only the purge row was left.
      if (ctx.db.prepare("SELECT 1 FROM projects WHERE id=?").get(id)) {
        ctx.db.prepare("DELETE FROM storage_purges WHERE project_id=?").run(id);
        return;
      }
      // A previous engine may already have queued this folder for removal before the protections existed.
      if (purgeBlockReason(ctx, id)) return;
      folder = checkedProjectDir(ctx, id);
    } catch (error) {
      ctx.log(`[trash] couldn't remove the folder of ${id} yet and will try again: ${(error as Error).message}`);
      return;
    }
    const running = deleting.get(folder);
    if (running) return running;
    const forced = Boolean(waitForWork?.has(id));
    const job = (async () => {
      try {
        if (forced) await waitForProjectWorkToSettle(ctx, id);
        await (forced ? removeWithRetry(folder) : rm(folder, { recursive: true, force: true }));
        ctx.db.prepare("DELETE FROM storage_purges WHERE project_id=?").run(id);
        purged++;
      } catch (error) {
        if (forced) retryForced = true;
        ctx.log(`[trash] couldn't remove the folder of ${id} yet and will try again: ${(error as Error).message}`);
      } finally {
        deleting.delete(folder);
      }
    })();
    deleting.set(folder, job);
    return job;
  })).then(() => {
    if (purged) ctx.log(`[trash] purged count=${purged}`);
    if (retryForced) schedulePurgeRetry(ctx);
  }));
}

/** How many projects were removed for good. Their folders are deleted in the background (`ctx.pending`). */
export function purgeTrash(ctx: Ctx, nowMs = Date.now()): number {
  const cutoff = new Date(nowMs - TRASH_DAYS * DAY).toISOString();
  const expired = ctx.repos.projects.listDeleted().filter(p =>
    p.deletedAt < cutoff && !projectBusy(ctx, p.id) && !purgeBlockReason(ctx, p.id));
  void removeTrashed(ctx, expired, true);
  return expired.length;
}

/**
 * Remove what was said in requests that are no longer in the library, a little at a time so the engine keeps serving
 * the window. It usually finds none. Each request is looked up through the index on task_id, without reading its events
 * or holding the library's write lock. Every delete checks again that the request is missing, so one saved meanwhile
 * keeps its events. A quit part way loses nothing: the next start looks again. Returns how many events went.
 */
export async function removeLeftoverEvents(ctx: Ctx): Promise<number> {
  const next = ctx.db.prepare(`SELECT task_id AS id, EXISTS (SELECT 1 FROM tasks WHERE id = event.task_id) AS kept
    FROM task_events event WHERE task_id > ? ORDER BY task_id LIMIT 1`);
  const remove = ctx.db.prepare(`DELETE FROM task_events WHERE rowid IN (SELECT rowid FROM task_events
    WHERE task_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = task_events.task_id) LIMIT ?)`);
  let removed = 0;
  let after = "";
  let missing: string[] = [];
  let deadline = performance.now() + LEFTOVER_EVENTS_TURN_MS;
  const rest = async () => {
    await yieldToEditor();
    deadline = performance.now() + LEFTOVER_EVENTS_TURN_MS;
  };
  while (!ctx.shutdown.aborted) {
    const request = next.get(after) as { id: string; kept: number } | undefined;
    if (request) {
      after = request.id;
      if (!request.kept) missing.push(request.id);
    }
    // Missing requests are gathered, since each save can wait for the drive.
    if (missing.length >= LEFTOVER_EVENTS_AT_ONCE || !request) {
      const ids = JSON.stringify(missing);
      while (missing.length && !ctx.shutdown.aborted) {
        const changes = Number(withoutWaiting(ctx, () => remove.run(ids, LEFTOVER_EVENTS_AT_ONCE)).changes);
        removed += changes;
        await rest();
        if (changes < LEFTOVER_EVENTS_AT_ONCE) missing = [];
      }
    }
    if (!request) break;
    if (performance.now() >= deadline) await rest();
  }
  if (removed) ctx.log(`[trash] removed ${removed} ${removed === 1 ? "event" : "events"} of requests no longer in the library`);
  return removed;
}

/** A write that can be left for later: it fails at once while another engine is saving, and doesn't wait for the drive. */
function withoutWaiting<T>(ctx: Ctx, write: () => T): T {
  const wait = ctx.db.pragma("busy_timeout", { simple: true });
  ctx.db.pragma("busy_timeout = 0");
  try { return ctx.db.unsynced(write); }
  finally { ctx.db.pragma(`busy_timeout = ${wait}`); }
}

export function scheduleTrashPurge(ctx: Ctx): () => void {
  const leftovers = setTimeout(() => {
    void ctx.track(removeLeftoverEvents(ctx)).catch(error =>
      ctx.log(`[trash] couldn’t remove events of missing requests and will try at the next start: ${(error as Error).message}`));
  }, LEFTOVER_EVENTS_AFTER_MS);
  leftovers.unref();
  const run = () => {
    try { purgeTrash(ctx); } catch (error) { ctx.log(`[trash] cleanup will retry: ${error}`); }
  };
  run();
  const timer = setInterval(run, 6 * 60 * 60 * 1000);
  timer.unref();
  return () => {
    clearTimeout(leftovers);
    clearInterval(timer);
  };
}
