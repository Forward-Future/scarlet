import { editMarkerIds, isAddRequest, unlistedTodos, type ProposeChangeRequest, type Task } from "@scarlet/shared";
import type { Change, Timeline } from "@scarlet/timeline";
import type { Ctx } from "../../context.js";
import { runAttemptIds, runRoot } from "../runAttempts.js";

type Named = NonNullable<ProposeChangeRequest["timelineEdits"]>[number];
type Ref = { changeId: string; spot: number };

const MARKER_OPS = new Set(["addMarker", "updateMarker", "removeMarker"]);
const names = (edit: Named, ref: Ref) => edit.replaces?.changeId === ref.changeId && edit.replaces.spot === ref.spot;

/** The to-do marker that the edit at `spot` of a change stands for, when the change left one there. */
export function todoMarkerOf(ctx: Ctx, change: Change, spot: number): string | undefined {
  const ops = change.ops ?? [];
  const todos = ops.flatMap(op => {
    const marker = op.op === "addMarker" ? op.marker as { id?: unknown; kind?: unknown; time?: unknown; end?: unknown } | undefined : undefined;
    return marker && marker.kind === "todo" && typeof marker.id === "string" && typeof marker.time === "number"
      ? [{ id: marker.id, start: marker.time, end: typeof marker.end === "number" && marker.end > marker.time ? marker.end : marker.time }] : [];
  });
  // A save of to-dos alone lists one edit a to-do, in the order it left them (propose.ts).
  if (todos.length && todos.length === ops.length) return todos[spot]?.id;
  const unlisted = unlistedTodos(change, version => ctx.repos.versions.get(change.projectId, version)?.timeline).find(t => t.spot === spot);
  if (unlisted) return unlisted.id;
  const named = change.timelineEdits;
  const range = named?.[spot]?.range;
  if (!range) return undefined;
  const ids = editMarkerIds(change, named.map(e => e.range))[spot] ?? [];
  const matching = todos.filter(t => ids.includes(t.id));
  if (matching.length === 1) return matching[0]!.id;
  const on = todos.filter(m => m.start <= range.end + 1e-6 && m.end >= range.start - 1e-6);
  return on.length === 1 ? on[0]!.id : undefined;
}

/** The approved save of this run, a hand-off's included, that already stands in the to-do's place. */
function filledBy(ctx: Ctx, task: Task, ref: Ref): Change | undefined {
  const attempts = runAttemptIds(task.projectId, runRoot(task));
  return ctx.repos.changes.select(`project_id = ? AND state = 'approved' AND json_extract(json, '$.taskId') IN (${attempts.sql})`,
    [task.projectId, ...attempts.params]).find(change => change.timelineEdits?.some(edit => names(edit, ref)));
}

/**
 * Add on a to-do's card asks Scarlet to make what the to-do says and put it in the video there. Which edit fills the
 * to-do, and that the to-do is done, is bookkeeping the engine knows: the request names the to-do. Left to the models,
 * three of four graphics handed off from six B-roll to-dos didn't tick theirs off, the request's model then saved
 * "Resolved the … to-do" edits that change nothing, and one of those took the to-do's place in the editor's list while
 * the graphic it asked for stood apart (2026-11-30). So the first save of such a request that changes the picture or
 * sound stands in the to-do's place, and ticks the to-do off, unless it names that already. A later save that only
 * ticks markers doesn't take the to-do's place from the edit that filled it.
 */
export function fillTodo(ctx: Ctx, task: Task | null, body: ProposeChangeRequest, base: Timeline): ProposeChangeRequest {
  if (!task || !isAddRequest(task) || !task.context.changeId || task.context.editIndex === undefined) return body;
  const ref: Ref = { changeId: task.context.changeId, spot: task.context.editIndex };
  const named = body.timelineEdits ?? [];
  const visible = body.ops?.length ? body.ops.some(op => !MARKER_OPS.has(op.op)) : !!body.timeline;
  if (filledBy(ctx, task, ref)) {
    if (visible || !named.some(edit => names(edit, ref))) return body;
    return { ...body, timelineEdits: named.map(edit => names(edit, ref) ? (({ replaces: _, ...rest }) => rest)(edit) : edit) };
  }
  if (!visible || body.intent !== "requested" || !body.ops?.length) return body;
  let edits = named;
  if (!named.some(edit => names(edit, ref))) {
    const free = named.filter(edit => !edit.replaces);
    if (!free.length) return body;
    const start = task.context.time ?? 0;
    const end = Math.max(start, task.context.end ?? start);
    const distance = (edit: Named) => Math.max(0, edit.range.start - end, start - edit.range.end);
    const nearest = free.reduce((best, edit) => distance(edit) < distance(best) ? edit : best);
    edits = named.map(edit => edit === nearest ? { ...edit, replaces: ref } : edit);
  }
  const target = ctx.repos.changes.get(ref.changeId);
  const markerId = target && todoMarkerOf(ctx, target, ref.spot);
  const marker = markerId ? base.markers.find(m => m.id === markerId) : undefined;
  // A save that ticks the to-do itself, or takes its marker off, settles it: ticking a marker that's gone would refuse the save.
  const ticked = body.ops.some(op => op.op === "updateMarker" && op.markerId === markerId && op.patch.resolved !== undefined
    || op.op === "removeMarker" && op.markerId === markerId);
  const ops = marker && marker.kind === "todo" && !marker.resolved && !ticked
    ? [...body.ops, { op: "updateMarker" as const, markerId: marker.id, patch: { resolved: true } }] : body.ops;
  return { ...body, ops, timelineEdits: edits };
}
