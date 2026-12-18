import { editMarkerIds, matchesEdit, reviewGroupKey, threadTimeline, unlistedTodos, type EditRef, type ThreadEdit } from "@scarlet/shared";
import { historyLineage, mergeSave, planApply, TimelineOp, type Change, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import type { RejectedEdit } from "./cutHistory.js";
import { conflict } from "../errors.js";

/** Only the application's own active version history can grant ownership of another save. */
function decisionChanges(ctx: Ctx, change: Change, head: Timeline) {
  const key = reviewGroupKey(change);
  if (!key) return [];
  const { lineage, undone } = historyLineage(ctx.repos.versions.links(change.projectId), head.version);
  const candidates = change.taskId ? ctx.repos.changes.select(
    "project_id = ? AND state = 'approved' AND json_extract(json, '$.taskId') = ? AND json_extract(json, '$.reviewGroup') = ?",
    [change.projectId, change.taskId, change.reviewGroup!], "created_at ASC, rowid ASC",
  ) : [change];
  return candidates.filter(c => {
    const version = c.appliedVersion ?? c.toVersion;
    return reviewGroupKey(c) === key && lineage.has(version) && !undone.has(version);
  });
}

/**
 * Whether all an edit took the place of is a to-do, however often that was reworded. A to-do is no earlier version of
 * the edit: with the edit out it is open again. Anything else, even behind a to-do, would be back in the video.
 */
export function replacedTodo(ctx: Ctx, project: Pick<Project, "id" | "settings">, ref: EditRef): boolean {
  const change = ctx.repos.changes.get(ref.changeId);
  if (!change || change.approvedSpots || change.appliedReview) return false;
  const read = (version: string) => ctx.repos.versions.get(project.id, version)?.timeline;
  const clocks = { before: read(change.appliedOnto ?? change.fromVersion), after: read(change.appliedVersion ?? change.toVersion), fps: project.settings.fps };
  const named = change.timelineEdits ?? [];
  const ids = [...unlistedTodos(change, read, clocks.fps).flatMap(t => t.spot === ref.spot ? [t.id] : []),
    ...editMarkerIds(change, named.map(e => e.range), clocks)[ref.spot] ?? []];
  // A note it left in the video asks the editor for nothing, so it goes with the edit.
  if (!ids.length || !ids.every(id => clocks.after?.markers.some(m => m.id === id && m.kind === "todo"))) return false;
  const earlier = named[ref.spot]?.replaces;
  // A save can reword a to-do without naming the edit that left it, and that one may have taken a shot's place.
  return earlier ? replacedTodo(ctx, project, earlier) : clocks.before?.markers.every(m => !ids.includes(m.id)) ?? false;
}

/** Expand a single displayed decision before the ordinary atomic history replay. */
export function expandDecisions(ctx: Ctx, project: Pick<Project, "id" | "settings">, head: Timeline, requested: RejectedEdit[]): RejectedEdit[] {
  const seen = new Set<string>(), read = (version: string) => ctx.repos.versions.get(project.id, version)?.timeline;
  return requested.flatMap(edit => {
    const change = ctx.repos.changes.get(edit.changeId);
    const replaces = change?.timelineEdits?.[edit.spot]?.replaces;
    if (!change?.reviewGroup || change.projectId !== project.id) {
      // A cut puts back its own footage, and what the edit was before it was a cut goes with it.
      if (replaces && (edit.at === undefined || !edit.before) && !replacedTodo(ctx, project, replaces)) {
        throw conflict("needs_scarlet", "This edit can’t be put back as it was.");
      }
      return [edit];
    }
    const key = reviewGroupKey(change)!;
    if (seen.has(key)) return [];
    seen.add(key);
    const saves = decisionChanges(ctx, change, head);
    const ids = new Set(saves.map(c => c.id));
    // A correction inside the decision can come out with the original. Never
    // silently take ownership of a separate edit that a later save revised.
    if (!ids.has(change.id) || (edit.revised && !(replaces && ids.has(replaces.changeId))) ||
        saves.some(c => c.approvedSpots || c.appliedReview || c.timelineEdits?.some(e =>
          e.replaces && !ids.has(e.replaces.changeId) && !replacedTodo(ctx, project, e.replaces)))) {
      throw conflict("needs_scarlet", "This edit can’t be put back as it was.");
    }
    const expanded = saves.flatMap(c => {
      const parts = c.timelineEdits?.length ? c.timelineEdits : c.ranges;
      const spots = [...parts.map((_, spot) => spot), ...unlistedTodos(c, read, project.settings.fps).map(t => t.spot)];
      return spots.map(spot => ({ changeId: c.id, spot, label: edit.label, range: edit.range }));
    });
    if (!expanded.some(e => e.changeId === edit.changeId && e.spot === edit.spot)) {
      throw conflict("needs_scarlet", "This edit can’t be put back as it was.");
    }
    return expanded;
  });
}

/**
 * A request can save different parts of one edit separately. Project its surviving edits onto
 * the current cut, just as review does. Overlap is evidence to inspect, never permission to
 * revert another edit. In particular, a single supporting change can span many other edits.
 * One Reject can ask about hundreds of saves, and a request's list takes a while to read on a
 * long video, so each list is read once.
 */
export function rejectionPeers(ctx: Ctx, project: Project, head: Timeline) {
  const threads = ctx.repos.projects.threads(project.id);
  const changes = threads.flatMap(t => t.changes);
  const byId = new Map(changes.map(c => [c.id, c]));
  const lists = new Map<string, ThreadEdit[]>();
  const run = (c?: Change) => c?.handedOff?.taskId ?? c?.taskId;
  return (change: Change, spots: ReadonlySet<number>) => {
    const thread = threads.find(t => t.changes.some(c => c.id === change.id));
    if (!thread) return [];
    let edits = lists.get(thread.id);
    if (!edits) lists.set(thread.id, edits = threadTimeline({ ...thread, flagged: undefined }, head, ctx.repos.versions.links(project.id),
      version => ctx.repos.versions.get(project.id, version)?.timeline, project.settings.fps, project.media, changes));
    const refs = [...spots].map(spot => ({ changeId: change.id, spot }));
    const targets = edits.filter(e => !e.rejected && refs.some(ref => matchesEdit(e, ref)));
    // With the edit out, a to-do it was for is open again: what the request that left it changed isn't there for the edit.
    const own = (e: ThreadEdit) => [e, ...e.previous.filter((ref, i) => i >= (e.priorMarkers ?? 0) || !replacedTodo(ctx, project, ref))];
    const origins = new Set(targets.flatMap(own).map(ref => run(byId.get(ref.changeId))));
    origins.delete(undefined);
    return edits.flatMap(edit => {
      if (targets.includes(edit) || edit.rejected || edit.onlyCheck || edit.marker || edit.at !== undefined) return [];
      if (!targets.some(t => edit.range.start < t.range.end && edit.range.end > t.range.start)) return [];
      const saved = byId.get(edit.changeId);
      if (!saved) return [];
      return [{ edit, saved, sameRun: origins.has(run(saved)) }];
    }).sort((a, b) => Number(b.sameRun) - Number(a.sameRun));
  };
}

export function rejectionContext(ctx: Ctx, project: Project, head: Timeline, change: Change, spot: number) {
  const peers = rejectionPeers(ctx, project, head)(change, new Set([spot]));
  const decision = decisionChanges(ctx, change, head);
  // The change diff alone doesn't say which other parts of a shared move still have a use.
  const siblings = change.timelineEdits?.flatMap((edit, i) => i === spot ? [] : [{ spot: i, label: edit.label, range: edit.range }]);
  const lines = peers.slice(0, 12).map(({ edit, saved, sameRun }) => {
    const why = edit.reason ?? saved.reason;
    return JSON.stringify({
      changeId: saved.id, spot: edit.spot, label: edit.label, reason: why, sameRun, kept: saved.kept?.some(k => k.spot === edit.spot),
      rangeNow: edit.range, before: saved.appliedOnto ?? saved.fromVersion, after: saved.appliedVersion ?? saved.toVersion,
    });
  });
  return [
    "The rejected edit includes work done solely to support it, even if saved separately. Compare the original and current versions. Restore only the affected portion, including any lead-in or return. Preserve other uses of shared work, kept decisions and independent edits. Verify the result in context.",
    ...(decision.length ? [`These saves belong to the rejected decision. Undo them together, preserving later independent work: ${JSON.stringify(decision.map(c => ({
      changeId: c.id, before: c.appliedOnto ?? c.fromVersion, after: c.appliedVersion ?? c.toVersion, description: c.description,
    })))}`] : siblings?.length ? [`Other entries in this save on version ${change.toVersion} (check which still play): ${JSON.stringify(siblings.slice(0, 12))}`] : []),
    ...(lines.length ? ["Other edits from this request playing here (overlap alone does not establish a dependency):", ...lines] : []),
  ].join("\n");
}

/**
 * A review row isn't a diff index. Only invert a part of a batch when the actual changes
 * and named rows correspond one-to-one and selective replay proves the remainder stands
 * on its own. Merge that inverse onto today's video so later work survives.
 */
export function putBackBundle(head: Timeline, before: Timeline, after: Timeline, change: Change, spot: number, fps: number) {
  const named = change.timelineEdits;
  const assignment = change.spotAssignment;
  const owners = assignment?.owners;
  if (!named || named.length < 2 || named.length !== change.ranges.length || !named[spot] ||
      !owners || assignment.fps !== fps || change.approvedSpots ||
      before.version !== change.fromVersion || after.version !== change.toVersion) return;
  const ops = TimelineOp.array().safeParse(change.ops);
  if (!ops.success || ops.data.length !== owners.length || !ops.data.every(op => op.op === "addClip" || op.op === "updateClip" || op.op === "splitClip")) return;
  const rowsByRange = change.ranges.map(range => named.flatMap((edit, i) =>
    range.start < edit.range.end && range.end > edit.range.start ? [i] : []));
  if (rowsByRange.some(rows => rows.length !== 1) || new Set(rowsByRange.flat()).size !== named.length) return;
  const index = rowsByRange.findIndex(rows => rows[0] === spot);
  const own = ops.data.filter((_, i) => owners[i] === index);
  if (!own.some(op => op.op === "addClip") || !own.some(op => op.op === "updateClip")) return;
  const spots = change.ranges.flatMap((_, i) => i === index ? [] : [i]);
  const plan = planApply({ from: before, to: after, head: before, ops: ops.data, changeRanges: change.ranges, spots, fps }, owners);
  if (plan.kind !== "partial") return;
  return mergeSave(after, plan.timeline, head, fps) ?? undefined;
}
