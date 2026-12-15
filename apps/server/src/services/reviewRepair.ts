import { cutText, mapSpotAcrossTimelines, requestText, reviewRepairRanges, selectedRange, type Task } from "@scarlet/shared";
import {
  applyOps, changedSpots, clipEnd, makeTimeMap, mergeRanges, sameJson, subtractRanges, timelineDuration, unplayedRanges,
  type Timeline, type TimelineOp, type TimeRange,
} from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { assertSelectedModelsAvailable } from "./modelValidation.js";
import { requestAnswers, runRoot } from "./runAttempts.js";
import { savedShotStretches } from "./styleGuides.js";
import { createTask, saveTask } from "./tasks.js";
import { now } from "../db.js";
import { removalOutsideSelection, rippleOutsideSelection } from "./selectedRemoval.js";

export { REVIEW_HANDLE } from "@scarlet/shared";

export type Repairs = NonNullable<Task["context"]["reviewRepair"]>["findings"];

/** Findings describe what played, not the exact frames to remove. Let one editing run inspect them together and
 * use the same tools, model and review settings as the request. It takes a normal turn in the project's queue. */
export function queueRepairs(ctx: Ctx, task: Task, check: Task, findings: Repairs, pictureScope?: TimeRange[]) {
  const version = check.context.version;
  if (!version || !findings.length || task.createdBy.type !== "human" || task.agent === "api") return;
  // The spoken-directions check can finish beside the watch-through. Add its evidence to the same queued
  // pass while the version still matches. Never change the brief under an active worker.
  const existing = ctx.repos.tasks.select(`project_id = ? AND kind = 'edit'
    AND json_extract(json, '$.context.reviewRepair.version') = ? AND json_extract(json, '$.context.reviewRepair.reviewId')
      IN (SELECT id FROM tasks WHERE project_id = ? AND json_extract(json, '$.context.checksTaskId') = ?)`,
    [task.projectId, version, task.projectId, task.id]);
  if (existing.some(t => t.context.reviewRepair?.reviewId === check.id)) return;
  const findingKey = (f: Repairs[number]) => JSON.stringify([f.start, f.end, f.changeId, f.spot, f.check]);
  const seen = new Set(existing.flatMap(t => t.context.reviewRepair!.findings).map(findingKey));
  findings = findings.filter(f => {
    const key = findingKey(f);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!findings.length) return;
  const reviewed = ctx.repos.versions.get(task.projectId, version)?.timeline, shots = reviewed ? savedShotStretches(ctx, reviewed) : [];
  findings = findings.map(f => {
    const shot = shots.find(s => s.start < (f.end ?? f.start) + 0.05 && f.start - 0.05 < s.end);
    return shot ? { ...f, savedShot: shot.name } : f;
  });
  // A spoken direction and a marked visual review can have different permission to remove footage.
  const waiting = existing.find(t => t.state === "queued" && !t.startedAt && !t.resumeRootId &&
    sameJson(t.context.reviewRepair?.pictureScope, pictureScope));
  if (waiting) {
    const repair = waiting.context.reviewRepair!;
    saveTask(ctx, { ...waiting, context: { ...waiting.context, reviewRepair: { ...repair, findings: [...repair.findings, ...findings] } } });
    return;
  }
  const c = task.context;
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  // Earlier requests omit this same thread. Give a fresh repair the original pass's result as context.
  const completed = task.summary?.trim() || task.reply?.trim();
  const local = c.dialogueOperation === "local-pauses";
  let unavailable: string | undefined;
  try {
    assertSelectedModelsAvailable(ctx, { kind: "edit", agent: task.agent, model: task.model,
      fromLinkedComputer: c.fromLinkedComputer, allowUnavailableHelpers: c.allowUnavailableHelpers });
  } catch (error) {
    if (!(error instanceof HttpError) || error.code !== "selected_model_unavailable") throw error;
    unavailable = error.message;
  }
  const repair = createTask(ctx, {
    state: unavailable ? "failed" : "queued",
    kind: "edit", projectId: task.projectId, agent: task.agent, model: task.model,
    effort: task.effort, fast: task.fast, serviceTier: task.serviceTier,
    createdBy: { type: "scarlet", name: "Scarlet" }, wordsRead: true,
    instruction: "Fix problems found in final review",
    context: {
      threadId: c.threadId ?? task.id, branch: check.context.branch, branchId: check.context.branchId,
      skillIds: c.skillIds, styleGuideIds: c.styleGuideIds, fromLinkedComputer: c.fromLinkedComputer,
      attachments: c.attachments, pictureMarks: c.pictureMarks, mediaIds: c.mediaIds, clipIds: c.clipIds,
      noteIds: c.noteIds, messageTime: c.messageTime,
      reviewAllCuts: c.reviewAllCuts, allowUnavailableHelpers: c.allowUnavailableHelpers,
      dialogueOperation: local ? "local-pauses" : "none", dialogueRange: c.dialogueRange,
      ...(selectedRange(c) || local ? { time: c.time, end: c.end, mediaId: c.mediaId, version: c.version } : {}),
      markedRange: c.markedRange, layers: ["footage"],
      reviewRepair: { reviewId: check.id, reviewedTaskId: task.id, reviewWorkedMs: check.workedMs,
        version, pictureScope, completedWork: completed ? cutText(completed, 800) : undefined,
        asked: root.context.asked ?? requestText(root), answers: requestAnswers(ctx, task), findings },
    },
  });
  // A signed-out editor must not block the queue. Keep the findings on a retryable request.
  if (unavailable) saveTask(ctx, { ...repair, error: unavailable, finishedAt: now() });
}

/** A repair continues the editor's request without pretending the editor sent another message. Only the engine
 * can issue reviewRepair. Verify its link to the finished request before granting the same save behavior. */
export function requestedByEditor(ctx: Ctx, task: Task): boolean {
  const repair = task.context.reviewRepair;
  if (!repair) return task.createdBy.type === "human";
  const check = ctx.repos.tasks.get(repair.reviewId);
  const parent = check?.context.checksTaskId && ctx.repos.tasks.get(check.context.checksTaskId);
  if (task.kind !== "edit" || task.createdBy.type !== "scarlet" ||
      !check || (check.kind !== "instruction_check" && !(check.kind === "watch_review_check" && check.context.finalReview)) || check.state !== "done" ||
      check.projectId !== task.projectId || check.context.version !== repair.version ||
      check.context.branchId !== task.context.branchId || check.context.branch !== task.context.branch ||
      !parent || parent.projectId !== task.projectId || parent.state !== "done" || parent.retryTaskId ||
      parent.createdBy.type !== "human" || (parent.context.threadId ?? parent.id) !== task.context.threadId ||
      (parent.context.reviewAllCuts && !task.context.reviewAllCuts)) {
    throw conflict("stale_review", "This review no longer belongs to the current request.");
  }
  return true;
}

/** Protect footage outside the reported passages, even when a tool uses a full timeline or multiple ripples.
 * Earlier repairs may have shifted a passage. Map its handles onto the exact version being edited. */
export function guardReviewRepair(ctx: Ctx, task: Task, head: string, before: Timeline, after: Timeline, ops?: readonly TimelineOp[]) {
  const repair = task.context.reviewRepair;
  if (!repair) return;
  if (before.version !== head) throw conflict("stale_review", "Read the current edit and check the reported passages again before repairing them.");
  const reviewed = ctx.repos.versions.get(task.projectId, repair.version)?.timeline;
  if (!reviewed) throw conflict("stale_review", "The reviewed edit is no longer available.");
  const duration = timelineDuration(reviewed);
  const fps = ctx.repos.projects.header(task.projectId)?.settings.fps;
  const handles = reviewRepairRanges(repair, duration);
  // Protect footage added by other edits before this repair. A later save in this same
  // repair may refine its own work, even when it replaced a graphic without changing its ID.
  const base = repair.pictureScope ? repairBase(ctx, task, before) : before;
  let allowed = handles;
  if (base.version !== repair.version) {
    const map = mapSpotAcrossTimelines(id => id === repair.version ? reviewed : base, fps);
    const mapped = repair.pictureScope ? survivingPassages(reviewed, base, handles, fps)
      : handles.flatMap(r => map(r, repair.version, base.version) ?? []);
    allowed = subtractRanges(mapped, unplayedRanges(base, reviewed, fps));
  }
  // A cut and an insertion elsewhere can move a passage without changing total duration.
  if (base !== before) allowed = survivingPassages(base, before, allowed, fps);
  const outside = (ops && rippleOutsideSelection(before, ops, allowed)) ?? removalOutsideSelection(before, after, allowed);
  if (outside) throw badRequest("cut_scope", "A final review repair can only remove footage in the reported passages. Check their current locations.");
  if (repair.pictureScope && changesOutsidePassages(before, after, allowed, fps)) {
    throw badRequest("cut_scope", "A marked visual repair can only change the reported passages. Check their current locations and keep the whole change inside them.");
  }
}

const epsilon = 1e-6;

/** Walk back only uninterrupted, automatically applied saves of this repair. */
function repairBase(ctx: Ctx, task: Task, before: Timeline): Timeline {
  let start = before.version;
  for (let i = task.changeIds.length - 1; i >= 0; i--) {
    const change = ctx.repos.changes.get(task.changeIds[i]!);
    if (change?.taskId !== task.id || !change.autoApplied || change.state !== "approved" ||
        change.appliedVersion !== start || !change.appliedOnto) continue;
    start = change.appliedOnto;
  }
  if (start === before.version) return before;
  return ctx.repos.versions.get(task.projectId, start)?.timeline ?? before;
}

/** Split the destination at clip edges from either version. A cut on one may be inside a
 * continuous shot on the other, and the two sides of that edge can land in different places. */
function mappedEdges(from: Timeline, to: Timeline, fps: number, ranges: TimeRange[] = []) {
  const map = makeTimeMap(from, to, fps), back = makeTimeMap(to, from, fps);
  const edges = (tl: Timeline) => tl.tracks.flatMap(t => t.clips.flatMap(c => [c.timelineIn, clipEnd(c)]));
  const duration = timelineDuration(to);
  const points = new Set([0, duration, ...edges(to)]);
  for (const t of [...edges(from), ...ranges.flatMap(r => [r.start, r.end])]) {
    for (const side of ["left", "right"] as const) {
      const at = map(t, side);
      if (at !== null && at >= 0 && at <= duration) points.add(at);
    }
  }
  // The two sides of a fractional-frame join may map a few ulps apart. Count that ripple once.
  const sorted = [...points].sort((a, b) => a - b);
  return { map, back, points: sorted.filter((t, i) => !i || t - sorted[i - 1]! > epsilon) };
}

/** A handle can lose an edge or have a different shot moved into its middle. Check each
 * surviving piece both ways so a deleted placement cannot grant access to another copy. */
function survivingPassages(reviewed: Timeline, before: Timeline, handles: TimeRange[], fps = 30) {
  const { map, back, points } = mappedEdges(reviewed, before, fps, handles);
  const ranges = mergeRanges(handles, epsilon);
  const allowed: TimeRange[] = [];
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1]!, end = points[i]!;
    const a = back(start, "right"), b = back(end, "left");
    if (a === null || b === null || a >= b || !ranges.some(r => r.start <= a + epsilon && b <= r.end + epsilon)) continue;
    const left = map(a, "right"), right = map(b, "left");
    if (left !== null && right !== null && Math.abs(left - start) <= epsilon && Math.abs(right - end) <= epsilon)
      allowed.push({ start, end });
  }
  return mergeRanges(allowed, epsilon);
}

/** Compare the actual result, including full timelines. Moving a shot or adding a copy must not
 * carry permission along with its source. Only a ripple inside a passage can move its clock. */
function changesOutsidePassages(before: Timeline, after: Timeline, allowed: TimeRange[], fps = 30) {
  const passages = mergeRanges(allowed, epsilon);
  const contains = (start: number, end: number) =>
    passages.some(r => r.start <= start + epsilon && end <= r.end + epsilon);
  const delta = timelineDuration(after) - timelineDuration(before);
  const ripples: TimelineOp[] = [];
  if (Math.abs(delta) > epsilon) {
    // Read insertions as cuts in reverse. Only a stretch whose two neighbours meet on
    // the shorter edit is a ripple. Work backwards so each join is still in the input clock.
    const [longer, shorter] = delta < 0 ? [before, after] : [after, before];
    const { back, points } = mappedEdges(longer, shorter, fps);
    const longEnd = timelineDuration(longer), shortEnd = timelineDuration(shorter);
    const missing = unplayedRanges(longer, shorter, fps);
    for (const at of points.reverse()) {
      // A longer overlay removed at the same time can cover the whole cut in the missing ranges.
      // The footage meeting at the join tells us the exact length of the ripple.
      const left = at <= epsilon ? 0 : back(at, "left");
      const right = at >= shortEnd - epsilon ? longEnd : back(at, "right");
      if (left === null || right === null || right - left <= epsilon ||
          !missing.some(r => r.start <= left + epsilon && right <= r.end + epsilon)) continue;
      const duration = right - left;
      const start = delta < 0 ? left : at;
      if (!contains(start, start + duration)) return true;
      ripples.push(delta < 0 ? { op: "rippleDelete", start: left, end: right } : { op: "rippleInsertGap", at, duration });
      const shift = delta < 0 ? -duration : duration;
      for (const r of passages) {
        if (r.start > start + epsilon) r.start += shift;
        if (r.end > start + epsilon) r.end += shift;
      }
    }
  }
  const aligned = ripples.length ? applyOps(before, ripples) : before;
  // Disabled clips can extend an export without changing any visible or audible clip.
  if (Math.abs(timelineDuration(aligned) - timelineDuration(after)) > epsilon) return true;
  // A question can add a to-do without changing any frames. The end of a passage is exclusive.
  const protectedMarkers = (tl: Timeline) => tl.markers.filter(m =>
    !passages.some(r => r.start <= m.time + epsilon && m.time < r.end && (m.end ?? m.time) <= r.end + epsilon));
  if (!sameJson(protectedMarkers(aligned), protectedMarkers(after))) return true;
  return changedSpots(aligned, after, { gap: 0, fps, fixedClock: true })
    .some(spot => !contains(spot.before.start, spot.before.end) || !contains(spot.after.start, spot.after.end));
}
