import type { Change, ChangeState } from "@scarlet/timeline";
import type { Render } from "./api.js";
import type { Task } from "./tasks.js";

export function beginRevision(change: Change, task: Task): Change {
  return { ...change, state: "revising", revisionFrom: change.state === "revising" ? change.revisionFrom :
    { state: change.state, error: change.error, taskId: task.id } };
}

/** Previews can finish while a proposal is rejected or being revised. */
export function restoredReviewState(change: Change, state: ChangeState | undefined, renderState: (id: string) => Render["state"] | undefined): ChangeState {
  if (state && state !== "rendering" && state !== "proposed") return state;
  const states = change.renders.flatMap(pair => [pair.before, pair.after]).filter((id): id is string => !!id).map(renderState);
  if (change.error || states.some(s => !s || s === "failed" || s === "cancelled")) return "failed";
  return states.every(s => s === "done") ? "ready" : "rendering";
}

/** Why a proposal is put away when ⌘Z takes back the revision or edge move that made it. */
export const TAKEN_BACK = "Taken back with Undo.";

type Withdrawal = Pick<Change, "id" | "state" | "rejectReason" | "replacedBy" | "taskId">;

/**
 * Whether ⌘Z withdrew this proposal, itself or through the later save of the same request that took its place. A
 * proposal the editor rejected is their decision and still stands in for the one it replaced. One that another
 * request replaced stands too: taking that request back reopens this one.
 */
export function takenBack<C extends Withdrawal>(change: C, find: (id: string) => C | null | undefined,
  sameRequest: (a: C, b: C) => boolean = (a, b) => !!a.taskId && a.taskId === b.taskId): boolean {
  const seen = new Set<string>();
  for (let at: C | null | undefined = change; at?.state === "rejected" && !seen.has(at.id);) {
    if (at.rejectReason === TAKEN_BACK) return true;
    seen.add(at.id);
    const next: C | null | undefined = at.replacedBy ? find(at.replacedBy) : undefined;
    if (!next || !sameRequest(at, next)) return false;
    at = next;
  }
  return false;
}
