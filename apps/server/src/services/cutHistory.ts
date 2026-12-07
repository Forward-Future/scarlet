import { collapsedSweep, unlistedTodoMarkers, type User } from "@scarlet/shared";
import { adjustCut, adjustEdit, clipEnd, cutAdjustBounds, diffTimelines, editAdjustmentClipIds, frameAligned, HistoryConflict, makeTimeMap, newId, planRevert, putBackCut, putBackLooks, putBackMarkers, putBackSplit, timelineDuration, type Change, type CutNeighbours, type TimeRange, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { conflict, notFound } from "../errors.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { ensureBranchHead, publishBranches, updateBranchHead } from "./branches.js";
import { expandDecisions, putBackBundle, rejectionPeers } from "./rejection.js";
import { ensureProjectHead, resolveTimeline, storeVersion } from "./timeline.js";

export function checkoutVersion(ctx: Ctx, user: User, projectId: string, target: string) {
  return ctx.db.transaction(() => {
    const project = ensureProjectHead(ctx, projectId);
    const { head } = project;
    if (!ctx.repos.versions.exists(project.id, target)) throw notFound(`version ${target}`);
    if (target === head) throw conflict("already_head", "that version is already the head");
    const change: Change = {
      id: newId("chg"),
      projectId: project.id,
      branch: project.branch,
      branchId: project.branchId,
      fromVersion: head,
      toVersion: target,
      description: `Checked out version ${target}`,
      author: actorFor(user),
      noteIds: [],
      ranges: [],
      state: "approved",
      renders: [],
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.repos.changes.put(change);
    const updated = ctx.repos.projects.update(project.id, { head: target });
    ctx.bus.publish({ type: "change.updated", projectId: project.id, change });
    ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
    const previous = ctx.repos.versions.get(project.id, head);
    const restored = ctx.repos.versions.get(project.id, target);
    logActivity(ctx, {
      projectId: project.id,
      actor: actorFor(user),
      type: "version.restored",
      summary: `${user.name} restored an earlier version of the edit${restored?.description ? `: ${quote(restored.description)}` : ""}`,
      data: {
        changeId: change.id,
        branch: project.branch,
        version: target,
        from: head,
        ...(previous && { durationBefore: timelineDuration(previous.timeline) }),
        ...(restored && { durationAfter: timelineDuration(restored.timeline) }),
      },
    });
    return { project: updated };
  }, "immediate")();
}

export function recordHistoryEdit(ctx: Ctx, user: User, projectId: string, target: string,
  action: "revert" | "restore", expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.transaction(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const selected = ctx.repos.versions.get(projectId, target);
    if (!selected) throw notFound("version");
    let result = selected.timeline;
    if (action === "revert") {
      try {
        result = planRevert(ctx.repos.versions.links(projectId), head, target, project.settings.fps,
          id => resolveTimeline(ctx, project, id), id => ctx.repos.changes.get(id));
      } catch (e) {
        if (e instanceof HistoryConflict) throw conflict("revert_conflict", e.message);
        throw e;
      }
    } else if (head === target) throw conflict("already_head", "The video is already on this version.");
    const description = `${action === "revert" ? "Undo" : "Restore"} · ${selected.description ?? target}`;
    const author = actorFor(user);
    const id = newId("chg");
    const saved = storeVersion(ctx, projectId, result, { parent: head, author, description, changeId: id });
    const change: Change = { id, projectId, branch: project.branch, branchId: project.branchId, description, author, decidedBy: author, state: "approved",
      fromVersion: head, toVersion: saved.version, appliedOnto: head, appliedVersion: saved.version,
      revertsVersion: action === "revert" ? target : undefined, noteIds: [], renders: [],
      ranges: diffTimelines(timeline, saved, project.settings.fps).ranges, createdAt: now(), updatedAt: now() };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, { projectId, actor: author, type: action === "revert" ? "change.undone" : "version.restored",
      summary: description, data: {
        changeId: id, target, from: head, version: saved.version, branch: project.branch,
        durationBefore: timelineDuration(timeline), durationAfter: timelineDuration(saved), rangesCount: change.ranges.length,
      } });
    // The new timeline comes back with the answer, so the window shows it without reading it again.
    return { project: updated, change, timeline: saved };
  }, "immediate")();
}

/**
 * An edit the editor rejected, as their list has it on the video now. A cut says where its join is and the footage it
 * took out; any other edit says the stretch it plays in. `revised` is an edit that has had a revision: only what its
 * latest version changed is known here.
 */
export interface RejectedEdit {
  changeId: string; spot: number; label: string; range: TimeRange; revised?: boolean;
  /** All the edit did was leave a marker for the editor, such as a to-do: rejecting it takes that marker off. */
  marker?: boolean;
  at?: number; before?: { version: string; removed: TimeRange };
}

/**
 * Reject applied edits with no model, wherever the engine knows exactly what they changed. A cut's footage goes back at
 * its join. An edit of a change that only set how clips look or sound goes back to how those clips were. A split edit's
 * sound cuts with its picture again. A to-do's marker comes off. A change whose
 * every edit is rejected comes out whole, as History's Undo takes it out. Every other edit stays as it is.
 *
 * It is refused (`needs_scarlet`) where the engine can't tell what an edit changed, where a later edit changed it
 * since, or where the result doesn't play a cut's footage whole: the editor's × asks Scarlet then.
 */
export function rejectEdits(ctx: Ctx, user: User, projectId: string, threadId: string, rejected: RejectedEdit[], expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.savepoint(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const fps = project.settings.fps;
    const unclear = () => conflict("needs_scarlet", "This edit can’t be put back as it was.");
    const expanded = expandDecisions(ctx, projectId, timeline, rejected);
    const cuts = expanded.filter((e): e is RejectedEdit & { at: number; before: NonNullable<RejectedEdit["before"]> } => e.at !== undefined && !!e.before);
    const others = expanded.filter(e => e.at === undefined || !e.before);
    let result = timeline;
    const byChange = new Map<string, RejectedEdit[]>();
    for (const edit of others) byChange.set(edit.changeId, [...byChange.get(edit.changeId) ?? [], edit]);
    const found = [...byChange].map(([changeId, edits]) => {
      const change = ctx.repos.changes.get(changeId);
      const version = change?.appliedVersion ?? change?.toVersion;
      if (!change || change.projectId !== projectId || change.state !== "approved" || !version || edits.some(e => e.revised)) throw unclear();
      const named = change.timelineEdits;
      const unlistedTodos = unlistedTodoMarkers(change);
      const activeUnlisted = unlistedTodos.filter(t => timeline.markers.some(m => m.id === t.id && !m.resolved));
      const spots = new Set(edits.map(e => e.spot));
      // The footage a built video left out is the change's too, a cut of its own on each row after the named edits:
      // while those stand, the named edits aren't every edit, and taking the change out would put their footage back.
      // Same for any still-open unlisted to-do markers left by a mixed save: rejecting only the clip edit must not drop them.
      const totalNamed = (named?.length ?? 0) + activeUnlisted.length;
      let everyEdit = !!named?.length && totalNamed === spots.size
        && [...spots].every(spot => spot < named.length || activeUnlisted.some(t => t.spot === spot))
        && !change.leftOut?.joins.length;
      // A whole-video sweep saved before sweeps were saved as one edit stored an edit for each clip, and the list shows
      // it as one row at spot 0 while none of its spots stands apart (`collapsedSweep`): rejecting that row takes the
      // whole sweep out. Once the list shows its spots as rows of their own, spot 0 is only its own clip.
      if (!everyEdit && !activeUnlisted.length && named && named.length >= 3 && spots.size === 1 && spots.has(0)) {
        const before = ctx.repos.versions.get(projectId, change.appliedOnto ?? change.fromVersion)?.timeline;
        const after = ctx.repos.versions.get(projectId, version)?.timeline;
        // The edits that replace one of its spots since. `json_each` has a `json` column of its own, so the table's is named.
        const replacing = ctx.repos.changes.select(`project_id = ? AND EXISTS (SELECT 1 FROM json_each(changes.json, '$.timelineEdits') AS e
          WHERE json_extract(e.value, '$.replaces.changeId') = ?)`, [projectId, change.id]);
        if (before && after && collapsedSweep(change, named, { before, after }, replacing)) everyEdit = true;
      }
      // A placement saved alone can still have supporting edits on the underlying clips.
      // When the same run changed those separately, reversing just the placement is ambiguous.
      if (change.reviewGroup) everyEdit = true;
      if (everyEdit && !change.reviewGroup && !change.framedVisualId && change.taskId && change.ops?.some(op => op.op === "addClip")) {
        const full = ctx.repos.projects.withMedia(project);
        if (rejectionPeers(ctx, full, timeline, change, spots).some(({ edit, saved, sameRun }) =>
          sameRun && !byChange.get(saved.id)?.some(e => e.spot === edit.spot) && saved.ops?.some(op => op.op === "updateClip"))) throw unclear();
      }
      return { change, version, edits, everyEdit, unlistedTodos };
    });
    let reverted = false;
    if (!cuts.length && found.length && found.every(f => f.everyEdit)) {
      // Every edit each change made is rejected and nothing else is: the changes come out, with what was made on them
      // kept. A section two requests made comes out whole too. History is read with all but the last change already out,
      // so no change is replayed onto another that is going.
      const versions = [...new Set(found.map(f => f.version))];
      const links = [...ctx.repos.versions.links(projectId)];
      let from = head;
      versions.slice(0, -1).forEach((version, i) => {
        const pending = `pending-reject-${i}`;
        links.push({ version: pending, parent: from, revertsVersion: version, changeId: null, createdAt: now() });
        from = pending;
      });
      try {
        result = planRevert(links, from, versions.at(-1)!, fps, id => resolveTimeline(ctx, project, id), id => ctx.repos.changes.get(id));
        reverted = true;
      } catch (e) {
        if (!(e instanceof HistoryConflict)) throw e;
        // Several changes that can't come out together still go back edit by edit where the engine can tell how.
        if (found.length === 1 || found.some(f => f.change.reviewGroup)) throw unclear();
      }
    }
    if (!reverted) {
      for (const { change, version, edits, unlistedTodos } of found) {
        const named = change.timelineEdits;
        const before = ctx.repos.versions.get(projectId, change.appliedOnto ?? change.fromVersion)?.timeline;
        const after = ctx.repos.versions.get(projectId, version)?.timeline;
        if (!before || !after || !change.ops?.length) throw unclear();
        for (const edit of edits) {
          const range = named?.[edit.spot]?.range ?? (edit.marker ? unlistedTodos.find(t => t.spot === edit.spot)?.range : undefined);
          const next = range && (edit.marker ? putBackMarkers(result, before, after, range, fps)
            : named ? putBackLooks(result, before, after, change.ops, range, named.map(item => item.range), fps)
              ?? putBackSplit(result, before, after, change.ops, range)
              ?? putBackBundle(result, before, after, change, edit.spot, fps) : undefined);
          if (!next) throw unclear();
          result = next;
        }
      }
    }
    // Last first, so the joins before each one are still where the editor saw them.
    const placed = [...cuts].sort((a, b) => b.at - a.at);
    for (const cut of placed) {
      const next = putBackCut(result, cut.at, cut.before.removed.end - cut.before.removed.start, fps);
      if (!next) throw unclear();
      result = next;
    }
    // Each stretch of footage must play again, whole and in one piece, where its cut was.
    const edits: NonNullable<Change["timelineEdits"]> = [];
    let moved = 0;
    for (const cut of [...placed].reverse()) {
      const before = ctx.repos.versions.get(projectId, cut.before.version)?.timeline;
      if (!before) throw unclear();
      const { removed } = cut.before, length = removed.end - removed.start;
      const map = makeTimeMap(before, result, fps);
      const start = map(removed.start, "right"), end = map(removed.end, "left");
      if (start === null || end === null || Math.abs(start - (cut.at + moved)) > 1 / fps || Math.abs(end - start - length) > 1 / fps) throw unclear();
      edits.push({ label: cut.label.slice(0, 180), range: { start, end }, replaces: { changeId: cut.changeId, spot: cut.spot } });
      moved += length;
    }
    if (cuts.length && Math.abs(timelineDuration(result) - timelineDuration(timeline) - moved) > 1 / fps) throw unclear();
    // Any other edit is listed where it played, on the video as it runs with the cuts' footage back.
    const toResult = cuts.length ? makeTimeMap(timeline, result, fps) : undefined;
    const end = timelineDuration(result);
    for (const edit of others) {
      const start = toResult ? toResult(edit.range.start, "right") ?? toResult(edit.range.start, "left") : edit.range.start;
      const stop = toResult ? toResult(edit.range.end, "left") ?? toResult(edit.range.end, "right") : edit.range.end;
      const from = Math.min(end, Math.max(0, start ?? edit.range.start));
      edits.push({ label: edit.label.slice(0, 180), range: { start: from, end: Math.min(end, Math.max(from, stop ?? edit.range.end)) },
        replaces: { changeId: edit.changeId, spot: edit.spot } });
    }
    const description = rejected.length > 1 ? `Rejected ${rejected.length} edits` : `Rejected · ${rejected[0]!.label}`;
    const author = actorFor(user);
    const id = newId("chg");
    const saved = storeVersion(ctx, projectId, result, { parent: head, author, description, changeId: id });
    const change: Change = { id, projectId, branch: project.branch, branchId: project.branchId, description, author, decidedBy: author, state: "approved", threadId, rejects: true,
      fromVersion: head, toVersion: saved.version, appliedOnto: head, appliedVersion: saved.version, timelineEdits: edits,
      noteIds: [], renders: [], ranges: diffTimelines(timeline, saved, fps).ranges, createdAt: now(), updatedAt: now() };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, { projectId, actor: author, type: "change.undone",
      summary: description, data: {
        changeId: id, threadId,
        rejected: rejected.map(c => ({ changeId: c.changeId, spot: c.spot, label: c.label, range: c.range })),
        from: head, version: saved.version, branch: project.branch,
        durationBefore: timelineDuration(timeline), durationAfter: timelineDuration(saved),
      } });
    return { project: updated, change, timeline: saved };
  });
}

/** Align only the edge(s) that actually moved so an unmoved non-frame-aligned boundary (e.g. a recording end) never drifts. */
function alignMovedEdges(oldRange: TimeRange, nextRange: TimeRange, fps: number): TimeRange {
  const half = 0.5 / fps;
  if (nextRange.end - nextRange.start <= half) return { start: nextRange.start, end: nextRange.start };
  const startMoved = Math.abs(nextRange.start - oldRange.start) >= half;
  const endMoved = Math.abs(nextRange.end - oldRange.end) >= half;
  const aligned = frameAligned(nextRange, fps);
  const start = startMoved ? aligned.start : oldRange.start;
  const end = endMoved ? aligned.end : oldRange.end;
  return end > start ? { start, end } : { start, end: start };
}

/**
 * Exact video-track join edges near `approx`. When adjacent clips have a sub-millisecond overlap or gap before
 * `adjustCut` snaps them together, probing `min(leftEnd, rightStart)` for `"left"` and `max(leftEnd, rightStart)` for
 * `"right"` guarantees each `makeTimeMap` probe lands on its own side of the join.
 */
function findVideoJoinEdges(tl: Timeline, approx: number, fps: number): { at: number; leftAt: number; rightAt: number } {
  const tol = 1.5 / fps;
  let leftEnd: number | undefined, leftDist = Infinity;
  let rightStart: number | undefined, rightDist = Infinity;
  for (const track of tl.tracks) {
    if (track.kind !== "video") continue;
    for (const clip of track.clips) {
      const end = clipEnd(clip);
      const de = Math.abs(end - approx);
      if (de <= tol && de < leftDist) { leftEnd = end; leftDist = de; }
      const ds = Math.abs(clip.timelineIn - approx);
      if (ds <= tol && ds < rightDist) { rightStart = clip.timelineIn; rightDist = ds; }
    }
  }
  const L = leftEnd ?? rightStart ?? approx;
  const R = rightStart ?? leftEnd ?? approx;
  return { at: leftEnd ?? rightStart ?? approx, leftAt: Math.min(L, R), rightAt: Math.max(L, R) };
}

/** An applied cut whose edges the editor dragged directly on the timeline. */
export interface AdjustedCutTarget {
  changeId: string;
  spot: number;
  label: string;
  range: TimeRange;
  at: number;
  before: { version: string; removed: TimeRange };
}

/**
 * Adjust an applied cut's edges directly with no model, moving only the clips meeting at its join and shifting
 * everything after it. If both edges are pulled together to zero, delegates to `rejectEdits` to put the cut back whole.
 * Refuses (`needs_scarlet`) when another edit spans the join or the footage no longer matches cleanly.
 */
export function adjustAppliedCut(ctx: Ctx, user: User, projectId: string, threadId: string, cut: AdjustedCutTarget,
  nextRemoved: TimeRange, expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.savepoint(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const rate = project.settings.fps;
    const unclear = () => conflict("needs_scarlet", "This cut can’t be adjusted directly. Use Revise instead.");
    const before = ctx.repos.versions.get(projectId, cut.before.version)?.timeline;
    if (!before) throw unclear();
    const oldRemoved = cut.before.removed;
    const oldLength = oldRemoved.end - oldRemoved.start;
    if (oldLength <= 0.5 / rate) throw unclear();
    let target = alignMovedEdges(oldRemoved, nextRemoved, rate);
    const pullsToZero = target.end - target.start <= 0.5 / rate;
    let deltaStart = target.start - oldRemoved.start;
    let deltaEnd = target.end - oldRemoved.end;
    if (!pullsToZero && Math.abs(deltaStart) < 0.5 / rate && Math.abs(deltaEnd) < 0.5 / rate) throw conflict("unchanged", "Cut edges did not move.");
    const media = ctx.repos.projects.get(projectId)?.media;
    const dur = timelineDuration(timeline);
    const isOpening = cut.at <= 0.5 / rate;
    // A rearranged interior cut that mapped to 0:00 is not an opening cut: its `before` footage doesn't start at 0:00.
    if (isOpening && oldRemoved.start > 1 / rate) throw unclear();
    const isClosing = !isOpening && dur > 0.5 / rate && !timeline.tracks.some(t => t.clips.some(c => c.timelineIn >= cut.at - 0.5 / rate))
      && Math.abs(oldRemoved.end - timelineDuration(before)) <= 1.5 / rate;
    // Where the join's edges were on `before`'s clock. Footage missing there besides this cut's is another cut's that
    // meets it at this join, before it (`lead`) or after it (`trail`).
    const beforeDur = timelineDuration(before);
    const oldJoin = isOpening ? { at: 0, leftAt: 0, rightAt: 0 } : findVideoJoinEdges(timeline, cut.at, rate);
    const original = { timeline: before, start: oldRemoved.start };
    const plain = cutAdjustBounds(timeline, cut.at, oldLength, rate, media, { original });
    // A staggered screen recording plays straight through the dialogue join. Verify both edges on
    // the aligned recording that identified the cut, regardless of which layer is drawn first.
    const anchors = plain?.anchorTrackIds;
    const aligned = (tl: Timeline) => anchors ? { ...tl, tracks: tl.tracks.filter(t => anchors.includes(t.id)) } : tl;
    const backBefore = makeTimeMap(aligned(timeline), before, rate);
    const oldLeft = !isOpening && oldJoin.leftAt > 0.5 / rate ? backBefore(oldJoin.leftAt, "left") : 0;
    const oldRight = !isClosing && oldJoin.rightAt < dur - 0.5 / rate ? backBefore(oldJoin.rightAt, "right") : beforeDur;
    const beside = (gap: number) => gap > 1.5 / rate ? gap : 0;
    // Only a join that doesn't match this cut alone is taken to hold another's footage too.
    const neighbours: CutNeighbours = plain ? {} : { lead: oldLeft === null ? 0 : beside(oldRemoved.start - oldLeft), trail: oldRight === null ? 0 : beside(oldRight - oldRemoved.end) };
    // An edge dragged where it would leave a sliver of footage before the next cut along meets that cut instead.
    const reach = pullsToZero ? undefined : plain ?? cutAdjustBounds(timeline, cut.at, oldLength, rate, media, { original, ...neighbours });
    const connectsStart = !!reach?.connectStart && deltaStart < reach.connectStart.short - 1e-4 && deltaStart >= reach.connectStart.delta - 0.5 / rate;
    const connectsEnd = !!reach?.connectEnd && deltaEnd > reach.connectEnd.short + 1e-4 && deltaEnd <= reach.connectEnd.delta + 0.5 / rate;
    if (connectsStart) deltaStart = reach!.connectStart!.delta;
    if (connectsEnd) deltaEnd = reach!.connectEnd!.delta;
    if (connectsStart || connectsEnd) target = { start: oldRemoved.start + deltaStart, end: oldRemoved.end + deltaEnd };
    const fullDelta = isOpening
      ? { ds: 0, de: -oldLength }
      : isClosing
        ? { ds: oldLength, de: 0 }
        : { ds: deltaStart, de: deltaEnd };
    const besideNone = !neighbours.lead && !neighbours.trail;
    const result = pullsToZero
      ? ((besideNone ? putBackCut(timeline, cut.at, oldLength, rate) : undefined) ?? adjustCut(timeline, cut.at, oldLength, fullDelta.ds, fullDelta.de, rate, media, { original, ...neighbours }))
      : adjustCut(timeline, cut.at, oldLength, deltaStart, deltaEnd, rate, media, { original, ...neighbours });
    if (!result) throw unclear();
    const approxJoin = Math.max(0, cut.at + deltaStart);
    const newJoin = pullsToZero || isOpening ? { at: isOpening ? 0 : approxJoin, leftAt: 0, rightAt: 0 } : findVideoJoinEdges(result, approxJoin, rate);
    const newJoinAt = newJoin.at;
    const newLength = pullsToZero ? 0 : target.end - target.start;
    const expectedDuration = timelineDuration(timeline) + (oldLength - newLength);
    if (Math.abs(timelineDuration(result) - expectedDuration) > 1 / rate) throw unclear();
    if (!pullsToZero) {
      // Verify the footage still plays cleanly right up to the adjusted join on `before`'s clock. Compare against the
      // pre-adjustment join map when available so a later whole-track picture-sync offset doesn't cause a false mismatch.
      // An edge that met the next cut along plays up to where that cut's join did.
      const back = makeTimeMap(aligned(result), before, rate);
      const leftEdge = !isOpening && newJoin.leftAt > 0.5 / rate ? back(newJoin.leftAt, "left") : 0;
      const rightEdge = !isClosing && newJoin.rightAt < timelineDuration(result) - 0.5 / rate ? back(newJoin.rightAt, "right") : beforeDur;
      const metLeft = connectsStart ? backBefore(findVideoJoinEdges(timeline, cut.at + deltaStart, rate).leftAt, "left") : undefined;
      const metRight = connectsEnd ? backBefore(findVideoJoinEdges(timeline, cut.at + deltaEnd, rate).rightAt, "right") : undefined;
      const expectedLeft = metLeft ?? (oldLeft !== null ? oldLeft + deltaStart : target.start);
      const expectedRight = metRight ?? (oldRight !== null ? oldRight + deltaEnd : target.end);
      if (leftEdge === null || rightEdge === null || Math.abs(leftEdge - expectedLeft) > 1.5 / rate || Math.abs(rightEdge - expectedRight) > 1.5 / rate) {
        throw unclear();
      }
    }
    const prior = ctx.repos.changes.get(cut.changeId);
    const priorNamed = prior?.timelineEdits?.[cut.spot];
    const author = actorFor(user);
    const id = newId("chg");
    const description = pullsToZero ? `Rejected · ${cut.label}` : `Adjusted · ${cut.label}`;
    const saved = storeVersion(ctx, projectId, result, { parent: head, author, description, changeId: id });
    const change: Change = {
      id,
      projectId,
      branch: project.branch,
      branchId: project.branchId,
      description,
      author,
      decidedBy: author,
      state: "approved",
      threadId,
      ...(pullsToZero && { rejects: true as const }),
      fromVersion: head,
      toVersion: saved.version,
      appliedOnto: head,
      appliedVersion: saved.version,
      timelineEdits: [{
        label: cut.label.slice(0, 180),
        range: pullsToZero ? { start: cut.at, end: cut.at + oldLength } : { start: newJoinAt, end: newJoinAt },
        ...(priorNamed?.reason && { reason: priorNamed.reason }),
        ...(priorNamed?.summary && { summary: priorNamed.summary }),
        ...(priorNamed?.check && { check: priorNamed.check }),
        replaces: { changeId: cut.changeId, spot: cut.spot },
      }],
      ...(!pullsToZero && { leftOut: { version: cut.before.version, joins: [{ at: newJoinAt, removed: { start: target.start, end: target.end } }] } }),
      noteIds: [],
      renders: [],
      ranges: diffTimelines(timeline, saved, rate).ranges,
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, {
      projectId,
      actor: author,
      type: pullsToZero ? "change.undone" : "change.adjusted",
      summary: description,
      data: {
        changeId: id,
        threadId,
        replaces: { changeId: cut.changeId, spot: cut.spot },
        from: head,
        version: saved.version,
        branch: project.branch,
        removedBefore: oldRemoved,
        removedAfter: target,
        durationBefore: timelineDuration(timeline),
        durationAfter: timelineDuration(saved),
      },
    });
    return { project: updated, change };
  });
}

/** A non-cut applied edit whose start/end edges the editor dragged directly on the timeline. */
export interface AdjustedEditTarget {
  changeId: string;
  spot: number;
  label: string;
  range: TimeRange;
  kind?: string;
}

/**
 * Adjust any non-cut applied edit's start/end edges directly with no model: captions, B-roll, graphics, overlays,
 * added audio clips, split-clip zooms/reframes/voice edits, music dips, and J/L split edits.
 * Refuses (`needs_scarlet`) where the edit cannot be adjusted cleanly without Scarlet.
 */
export function adjustAppliedEdit(ctx: Ctx, user: User, projectId: string, threadId: string, edit: AdjustedEditTarget,
  nextRange: TimeRange, expectedHead: string, branch: string, opts: { allowBackgroundBranch?: boolean; branchId?: string } = {}) {
  return ctx.db.savepoint(() => {
    const project = opts.allowBackgroundBranch ? ensureBranchHead(ctx, projectId, branch, opts.branchId) : ensureBranchHead(ctx, projectId, undefined, opts.branchId);
    const { head } = project, timeline = resolveTimeline(ctx, project);
    if (head !== expectedHead || (!opts.branchId && project.branch !== branch)) throw conflict("cut_changed", "The video changed. Try again.");
    const rate = project.settings.fps;
    const unclear = () => conflict("needs_scarlet", "This edit can’t be adjusted directly. Use Revise instead.");
    const target = alignMovedEdges(edit.range, nextRange, rate);
    const media = ctx.repos.projects.get(projectId)?.media;
    const prior = ctx.repos.changes.get(edit.changeId);
    const priorNamed = prior?.timelineEdits?.[edit.spot];
    const clipIds = editAdjustmentClipIds(prior);
    const result = adjustEdit(timeline, edit.range, target, rate, media, { kind: edit.kind, clipIds });
    if (!result) throw unclear();

    const author = actorFor(user);
    const id = newId("chg");
    const rejected = !!result.removed;
    const description = rejected ? `Rejected · ${edit.label}` : `Adjusted · ${edit.label}`;
    const saved = storeVersion(ctx, projectId, result.timeline, { parent: head, author, description, changeId: id });
    const change: Change = {
      id,
      projectId,
      branch: project.branch,
      branchId: project.branchId,
      description,
      author,
      decidedBy: author,
      state: "approved",
      threadId,
      ...(rejected && { rejects: true as const }),
      fromVersion: head,
      toVersion: saved.version,
      appliedOnto: head,
      appliedVersion: saved.version,
      ops: result.ops as unknown as Array<Record<string, unknown>>,
      timelineEdits: [{
        label: edit.label.slice(0, 180),
        range: rejected ? edit.range : result.range,
        ...(priorNamed?.reason && { reason: priorNamed.reason }),
        ...(priorNamed?.summary && { summary: priorNamed.summary }),
        ...(priorNamed?.check && { check: priorNamed.check }),
        replaces: { changeId: edit.changeId, spot: edit.spot },
      }],
      noteIds: [],
      renders: [],
      ranges: diffTimelines(timeline, saved, rate).ranges,
      createdAt: now(),
      updatedAt: now(),
    };
    ctx.repos.changes.put(change);
    const { project: updated, isActive } = updateBranchHead(ctx, projectId, project.branch, saved.version);
    ctx.bus.publish({ type: "change.updated", projectId, change });
    if (isActive) ctx.bus.publish({ type: "project.updated", projectId, project: updated });
    publishBranches(ctx, projectId);
    logActivity(ctx, {
      projectId,
      actor: author,
      type: rejected ? "change.undone" : "change.adjusted",
      summary: description,
      data: {
        changeId: id,
        threadId,
        replaces: { changeId: edit.changeId, spot: edit.spot },
        from: head,
        version: saved.version,
        branch: project.branch,
        rangeBefore: edit.range,
        rangeAfter: result.range,
        durationBefore: timelineDuration(timeline),
        durationAfter: timelineDuration(saved),
      },
    });
    return { project: updated, change };
  });
}
