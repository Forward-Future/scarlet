import { mapSpotAcrossTimelines, requestText, selectedRange, type Task } from "@scarlet/shared";
import {
  applyOps, changedSpots, makeTimeMap, mergeRanges, sameJson, subtractRanges, timelineDuration, unplayedRanges,
  type Timeline, type TimelineOp, type TimeRange,
} from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { assertSelectedModelsAvailable } from "./modelValidation.js";
import { requestAnswers, runRoot } from "./runAttempts.js";
import { createTask, saveTask } from "./tasks.js";
import { now } from "../db.js";
import { removalOutsideSelection, rippleOutsideSelection } from "./selectedRemoval.js";

/** Seconds either side of a changed moment that final review can inspect and repair. */
export const REVIEW_HANDLE = 3;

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
      reviewRepair: { reviewId: check.id, version, pictureScope, asked: root.context.asked ?? requestText(root), answers: requestAnswers(ctx, task), findings },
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
  const map = mapSpotAcrossTimelines(id => id === repair.version ? reviewed : before, fps);
  const mapped = repair.findings.flatMap(f => {
    // Match the finding on the reviewer's millisecond clock. Keep its handles inside
    // that exact placement, even if another use of the selected source is nearby.
    const mark = repair.pictureScope?.find(r => +r.start.toFixed(3) <= f.start && f.start < +r.end.toFixed(3));
    if (repair.pictureScope && !mark) return [];
    const start = Math.max(mark?.start ?? 0, f.start - REVIEW_HANDLE);
    const end = Math.min(mark?.end ?? duration, (f.end ?? f.start) + REVIEW_HANDLE);
    const range = map({ start, end }, repair.version, before.version);
    if (!range) return [];
    if (mark && before.version !== repair.version) {
      // One copy may have been removed since review. Its source can still map to another copy.
      const back = map(range, before.version, repair.version);
      if (!back || Math.abs(back.start - start) > 1e-6 || Math.abs(back.end - end) > 1e-6) return [];
    }
    return [range];
  });
  // Projecting just the endpoints can straddle a section inserted after the review.
  const allowed = before.version === repair.version ? mapped : subtractRanges(mapped, unplayedRanges(before, reviewed, fps));
  const outside = (ops && rippleOutsideSelection(before, ops, allowed)) ?? removalOutsideSelection(before, after, allowed);
  if (outside) throw badRequest("cut_scope", "A final review repair can only remove footage in the reported passages. Check their current locations.");
  if (repair.pictureScope && changesOutsidePassages(before, after, allowed, fps)) {
    throw badRequest("cut_scope", "A marked visual repair can only change the reported passages. Check their current locations and keep the whole change inside them.");
  }
}

/** Compare the actual result, including full timelines. Moving a shot or adding a copy must not
 * carry permission along with its source. Only a ripple inside a passage can move its clock. */
function changesOutsidePassages(before: Timeline, after: Timeline, allowed: TimeRange[], fps = 30) {
  const epsilon = 1e-6;
  const passages = mergeRanges(allowed, epsilon);
  const contains = (start: number, end: number) =>
    passages.some(r => r.start <= start + epsilon && end <= r.end + epsilon);
  const delta = timelineDuration(after) - timelineDuration(before);
  const ripples: TimelineOp[] = [];
  if (Math.abs(delta) > epsilon) {
    // Read insertions as cuts in reverse. Only a stretch whose two neighbours meet on
    // the shorter edit is a ripple. Work backwards so each join is still in the input clock.
    const [longer, shorter] = delta < 0 ? [before, after] : [after, before];
    const map = makeTimeMap(longer, shorter, fps);
    const longEnd = timelineDuration(longer), shortEnd = timelineDuration(shorter);
    for (const removed of unplayedRanges(longer, shorter, fps).reverse()) {
      const at = removed.start <= epsilon ? 0 : map(removed.start, "left");
      const right = removed.end >= longEnd - epsilon ? shortEnd : map(removed.end, "right");
      if (at === null || right === null || Math.abs(at - right) > epsilon) continue;
      const duration = removed.end - removed.start;
      const start = delta < 0 ? removed.start : at;
      if (!contains(start, start + duration)) return true;
      ripples.push(delta < 0 ? { op: "rippleDelete", ...removed } : { op: "rippleInsertGap", at, duration });
      const shift = delta < 0 ? -duration : duration;
      for (const r of passages) {
        if (r.start > start + epsilon) r.start += shift;
        if (r.end > start + epsilon) r.end += shift;
      }
    }
  }
  const aligned = ripples.length ? applyOps(before, ripples) : before;
  // A question can add a to-do without changing any frames. The end of a passage is exclusive.
  const protectedMarkers = (tl: Timeline) => tl.markers.filter(m =>
    !passages.some(r => r.start <= m.time + epsilon && m.time < r.end && (m.end ?? m.time) <= r.end + epsilon));
  if (!sameJson(protectedMarkers(aligned), protectedMarkers(after))) return true;
  return changedSpots(aligned, after, { gap: 0, fps, fixedClock: true })
    .some(spot => !contains(spot.before.start, spot.before.end) || !contains(spot.after.start, spot.after.end));
}
