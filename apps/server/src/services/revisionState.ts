import type { Change, ChangeState } from "@scarlet/timeline";
import { restoredReviewState, takenBack, type Task } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { now } from "../db.js";

/** Renders can finish while a proposal is rejected or being revised. */
export function resumeReviewState(ctx: Ctx, change: Change, state?: ChangeState): ChangeState {
  return restoredReviewState(change, state, id => ctx.repos.renders.get(id)?.state);
}

type Made = Pick<Change, "id" | "state"> & { rejectReason?: string; replacedBy?: string; taskId?: string };

/** The saves of one revision: those of a task and of the attempts that retried or resumed it. */
function sameRevision(revisions: readonly { id: string; retry: string | null }[]) {
  const run = new Map<string, string>();
  for (const { id, retry } of revisions) {
    const root = run.get(id) ?? id;
    run.set(id, root);
    if (retry) run.set(retry, root);
  }
  return (a: Made, b: Made) => !!a.taskId && !!b.taskId && (a.taskId === b.taskId || run.has(a.taskId) && run.get(a.taskId) === run.get(b.taskId));
}

const withdrawn = (ctx: Ctx, change: Made, same: (a: Made, b: Made) => boolean) =>
  takenBack<Made>(change, id => ctx.repos.changes.get(id), same);

/**
 * Caller holds the write lock. Old revisions did not record a reliable prior state.
 * What ⌘Z took back replaced nothing, so the proposal returns to the state it was in. A pass that an edge move or
 * another request replaced meanwhile (`replacedBy`) stays replaced for as long as that version stands.
 */
export function proposalAfterRevisions(ctx: Ctx, change: Change): Change {
  if (change.state !== "revising" || !change.revisionFrom && !change.replacedBy) return change;
  const revisions = !change.revisionFrom ? [] : ctx.db.prepare(`SELECT id, state, json_extract(json, '$.retryTaskId') AS retry FROM tasks
    WHERE project_id = ? AND kind = 'revise' AND json_extract(json, '$.context.changeId') = ?
      AND rowid >= (SELECT rowid FROM tasks WHERE id = ?) ORDER BY rowid`).all(change.projectId, change.id, change.revisionFrom.taskId) as
    { id: string; state: string; retry: string | null }[];
  const same = sameRevision(revisions);
  const next = change.replacedBy ? ctx.repos.changes.get(change.replacedBy) : null;
  if (next && !withdrawn(ctx, next, same)) return change;
  const unlinked = next ? { ...change, replacedBy: undefined, updatedAt: now() } : change;
  if (!change.revisionFrom) return unlinked;
  const { state, error } = change.revisionFrom;
  if (revisions.some(r => ["queued", "claimed", "running", "waiting_for_user"].includes(r.state))) return unlinked;
  const made = revisions.length ? ctx.db.prepare(`SELECT id, state, json_extract(json, '$.taskId') AS taskId,
      json_extract(json, '$.rejectReason') AS rejectReason, json_extract(json, '$.replacedBy') AS replacedBy
    FROM changes WHERE project_id = ? AND json_extract(json, '$.taskId') IN (SELECT value FROM json_each(?))`)
    .all(change.projectId, JSON.stringify(revisions.map(r => r.id))) as Made[] : [];
  if (made.some(c => !withdrawn(ctx, c, same))) return unlinked;
  const restored = { ...unlinked, error, revisionFrom: undefined, replacedBy: undefined, updatedAt: now() };
  return { ...restored, state: resumeReviewState(ctx, restored, state) };
}

function settle(ctx: Ctx, change: Change) {
  const restored = proposalAfterRevisions(ctx, change);
  if (restored === change) return;
  const saved = ctx.repos.changes.put(restored);
  ctx.bus.publish({ type: "change.updated", projectId: saved.projectId, change: saved });
}

export function restoreUnreplacedProposal(ctx: Ctx, task: Task) {
  const change = task.context.changeId && ctx.repos.changes.get(task.context.changeId);
  if (!change || change.projectId !== task.projectId) return;
  settle(ctx, change);
}

/**
 * ⌘Z withdrew `change`, which is saved as taken back. The proposal its revision was sent about, or the pass an edge
 * move replaced while a revision ran, is the one that waits again. One put away as rejected is reopened by the window.
 */
export function restoreWithdrawnFrom(ctx: Ctx, change: Change) {
  const task = change.taskId ? ctx.repos.tasks.get(change.taskId) : null;
  if (task?.kind === "revise" && task.projectId === change.projectId) restoreUnreplacedProposal(ctx, task);
  if (!change.cutReasons?.length) return;
  for (const pass of ctx.repos.changes.select(`project_id = ? AND state = 'revising' AND json_extract(json, '$.replacedBy') IS NOT NULL`, [change.projectId])) {
    const seen = new Set<string>();
    for (let id = pass.replacedBy; id && !seen.has(id); id = ctx.repos.changes.get(id)?.replacedBy) {
      if (id === change.id) { settle(ctx, pass); break; }
      seen.add(id);
    }
  }
}
