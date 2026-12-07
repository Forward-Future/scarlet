import { cutInPass, originalEditRef, type Task } from "@scarlet/shared";
import { mergeRanges, type Change } from "@scarlet/timeline";
import type { Ctx } from "../context.js";

/** One request can make many rows in the same thread. Only a reply aimed at a row has its own conversation. */
export function isEditReply(c?: Task["context"]): boolean {
  return !!c?.changeId && (c.editIndex !== undefined || c.cutIndex !== undefined);
}

/** Older queued replies saved the shared thread inline. Recover the request itself, including app-worded actions. */
export function requestInstruction(task: Task): string {
  return isEditReply(task.context) && task.instruction.startsWith("This continues an earlier request in the same thread.\n")
    ? task.context.asked ?? task.context.message ?? task.instruction
    : task.instruction;
}

/** Earlier turns about this edit, following the same replacements and staged cut numbering as the review queue. */
export function editReplies(ctx: Ctx, task: Task, earlier: Task[]): Task[] {
  const c = task.context;
  const replies = earlier.filter(t => isEditReply(t.context)
    && (t.context.branch ?? "main") === (c.branch ?? "main")
    && (!t.context.branchId || !c.branchId || t.context.branchId === c.branchId));
  if (!replies.length) return [];
  // A revision may have a new save and spot. Walk only the changes these replies name.
  const changes = new Map<string, Change | undefined>();
  const lookup = (id: string) => {
    if (!changes.has(id)) {
      const change = ctx.repos.changes.get(id);
      changes.set(id, change?.projectId === task.projectId ? change : undefined);
    }
    return changes.get(id);
  };
  const edits = (target: Task["context"]) => target.changeId && target.editIndex !== undefined
    ? [originalEditRef(target.changeId, target.editIndex, lookup),
      ...(target.momentEdits ?? []).map(e => originalEditRef(e.changeId, e.spot, lookup))]
    : [];
  const selected = edits(c);
  const calls: { changeId: string; index: number }[] = [];
  if (c.changeId && c.cutIndex !== undefined) calls.push({ changeId: c.changeId, index: c.cutIndex });
  // Keeping only some staged cuts can change their numbering. Follow the original call through approval.
  for (const { changeId, spot } of selected) {
    const pass = lookup(changeId);
    const join = pass?.appliedReview?.joins[spot];
    if (!join) continue;
    const index = join.reviewIndex ?? mergeRanges(pass?.cutReasons ?? [])
      .findIndex(r => r.start === join.removed.start && r.end === join.removed.end);
    if (index >= 0) calls.push({ changeId, index });
  }
  let passes: Change[] | undefined;
  return replies.filter(({ context }) => {
    if (context.cutIndex !== undefined) return calls.some(({ changeId, index }) => {
      if (context.changeId === changeId) return context.cutIndex === index;
      const pass = lookup(changeId);
      if (!pass) return false;
      passes ??= ctx.repos.changes.select("project_id = ? AND json_extract(json, '$.threadId') = ? AND json_type(json, '$.cutReasons') = 'array'",
        [task.projectId, c.threadId]);
      return cutInPass(pass, context, passes, earlier) === index;
    });
    // A grouped row may change order. Don't bring a wider discussion into a reply about one member.
    return edits(context).every(ref => selected.some(e => e.changeId === ref.changeId && e.spot === ref.spot));
  });
}
