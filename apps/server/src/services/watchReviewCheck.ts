import { setImmediate as yieldToEditor } from "node:timers/promises";
import { BRIEF_PICTURE_SECONDS, briefPictures, type BriefPicture, type RecordingCut } from "@scarlet/mcp/brief-pictures";
import { stripFrontmatter, type WatchReviewCheckContext } from "@scarlet/mcp/prompt";
import { CLEAR_HEARD_MOST, CLOSING_LEFTOVERS_MOST, editFlagGroup, FLAG_CHECK_MOST, FlagEditRequest, finishReview, inspectSelectedModels, isProjectEditTask, mapSpotAcrossTimelines, namedTimelineEdits, requestTargetKey, requestText, selectedRange, settledUntil, skillLeftToRead, taskDialogueOperation, threadTimelineSteps, type AgentId, type ClosingLeftover, type Task, type FailureReason } from "@scarlet/shared";
import { changedSpots, clipEnd, historyLineage, makeTimeMap, mergeRanges, newId, sameJson, sourceAt, subtractRanges, timelineDuration, type ChangedSpot, type Marker, type MediaClip, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { HttpError } from "../errors.js";
import { resolveBranchHeader, resolveBranchProject } from "./branches.js";
import { projectReview, projectedRows, readReview, type ReviewProjection } from "./reviewProjection.js";
import { queueRepairs, readAgainOn, repairsOf, REVIEW_HANDLE, settledByEditor, type Repairs } from "./reviewRepair.js";
import { flagsForReview } from "./changes/editReviews.js";
import { persistProposal } from "./changes/propose.js";
import { helperAnswer, reviewerFor, watcherFor } from "./listening.js";
import { computerNameForModelStatus, hostsWithOnline } from "./modelValidation.js";
import { HEARD_AROUND, versionJoins } from "./joinsHeard.js";
import { cachedPictureCuts, timelineCutCandidates, warmTimelinePictureCuts } from "./pictureCuts.js";
import { taskSkillContext } from "./skills.js";
import { reviewModel } from "./taskModels.js";
import { resolvePromptStyleGuides, savedShotStretches } from "./styleGuides.js";
import { requestAnswers, runAttemptIds, runAttempts, runRoot } from "./runAttempts.js";
import { logActivity } from "./activity.js";
import { createTask, saveTask } from "./tasks.js";
import { resolveTimeline, reviewTimelines, reviewTodosSince, sharedTimeline } from "./timeline.js";
import { baseCameraIds, hasPictureReview, markedPictureScope, pictureOverview, visualReviewContext } from "./betweenVisuals.js";
import { taskFailureReason } from "../telemetry/failureReason.js";

const seconds = (n: number) => +n.toFixed(3);

/** Completed edit watch-throughs (not raw-source watches) requested by this run, its earlier attempts, or its hand-offs. */
export function editWatchIdsFor(ctx: Ctx, task: Task): string[] {
  const watches = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'listen_check' AND state = 'done'
      AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))`,
    [task.projectId, JSON.stringify(runTaskIds(ctx, task))],
    "created_at ASC, rowid ASC",
  );
  return watches
    .filter(w => Boolean(w.context.watchCheck?.version) && "answer" in helperAnswer(ctx, w))
    .map(w => w.id);
}

/** The hand-offs the request's run made. */
function runHandOffs(ctx: Ctx, task: Task): Task[] {
  const attempts = runAttemptIds(task.projectId, runRoot(task));
  return ctx.repos.tasks.select(
    `project_id = ? AND kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql})`,
    [task.projectId, ...attempts.params],
  );
}

/** The ids of every attempt of the request's run and of the hand-offs it made. */
export function runTaskIds(ctx: Ctx, task: Task): string[] {
  return [...ctx.repos.tasks.select(runAttempts(task.projectId, runRoot(task)).where, runAttempts(task.projectId, runRoot(task)).params).map(t => t.id),
    ...runHandOffs(ctx, task).map(h => h.id)];
}

/**
 * Where the request's hand-off briefs ask for a graphic by an id none of its styles has, in the brief's own words. A
 * brief asked for `gfx_mb_split`, a layout the style ruled out, half the graphics were made in it, and the final
 * review passed them (2026-12-05).
 */
function askedOffStyle(ctx: Ctx, task: Task, known: ReadonlySet<string>): Array<{ graphic: string; asked: string[] }> {
  const asks = new Map<string, string[]>();
  for (const handOff of runHandOffs(ctx, task)) {
    const sentences = handOff.instruction.split(/(?<=[.;!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
    for (const id of new Set(handOff.instruction.match(/\bgfx_[A-Za-z0-9_-]+/g) ?? [])) {
      if (known.has(id)) continue;
      const said = asks.get(id) ?? [];
      for (const s of sentences) if (s.includes(id) && said.length < 4 && !said.includes(s)) said.push(s.length > 240 ? `${s.slice(0, 239)}…` : s);
      asks.set(id, said);
    }
  }
  return [...asks].map(([graphic, asked]) => ({ graphic, asked }));
}

/** Delivery events from older hosts, a different version or a different reviewer cannot clear this review. */
function confirmedPlayback(ctx: Ctx, check: Task, version: string) {
  const rows = ctx.db.prepare(`SELECT json_extract(json,'$.data') AS data FROM task_events
    WHERE task_id = ? AND json_extract(json,'$.data.kind') IN ('edit_heard','edit_watched')
      AND json_extract(json,'$.data.confirmed') = 1 AND json_extract(json,'$.data.version') = ?`).all(check.id, version) as { data: string }[];
  return rows.flatMap(row => {
    const { kind, from, to, watched } = JSON.parse(row.data);
    return Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from
      ? [{ from: seconds(from), to: seconds(to), heard: kind === "edit_heard", watched: watched === true }] : [];
  });
}

/** Keep separate gaps for picture and sound. Silent or slowed playback cannot cover a listen. */
function reportPlayback(ctx: Ctx, task: Task, version: string, scope: ReturnType<typeof reviewScope>, playback: ReturnType<typeof confirmedPlayback>) {
  if (!scope.length) return;
  const gaps = (channel: "heard" | "watched") => subtractRanges(scope,
    playback.filter(p => p[channel]).map(p => ({ start: p.from, end: p.to })));
  const unheard = gaps("heard"), unwatched = gaps("watched");
  const none = !playback.some(p => (p.heard || p.watched) && scope.some(r => p.from < r.end && p.to > r.start));
  const status = none ? "unverified" : unheard.length || unwatched.length ? "partial" : "complete";
  const reviewPlayback = { version, status, unheard, unwatched } satisfies NonNullable<Task["reviewPlayback"]>;
  saveTask(ctx, { ...task, reviewPlayback });
  if (status !== "complete") logActivity(ctx, {
    projectId: task.projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "request.review_incomplete",
    summary: none ? "Scarlet couldn’t verify playback of this edit." : "Scarlet verified only part of this edit’s playback.",
    data: { taskId: task.id, ...reviewPlayback },
  });
}

/** Whether close listens hold a stretch with a little sound either side, read together. */
export function heardClose(listens: ReadonlyArray<{ from: number; to: number }>, at: { start: number; end: number }, duration: number) {
  let from = Math.max(0, at.start - HEARD_AROUND);
  const to = Math.min(duration, at.end + HEARD_AROUND);
  for (const l of [...listens].sort((a, b) => a.from - b.from)) {
    if (l.from > from) break;
    if (l.to > from) from = l.to;
    if (from >= to) return true;
  }
  return from >= to;
}

/** The changes the request's run saved, its hand-offs' included. */
function runChanges(ctx: Ctx, task: Task) {
  const ids = runTaskIds(ctx, task);
  return ctx.repos.changes.select(`project_id = ? AND json_extract(json, '$.taskId') IN (SELECT value FROM json_each(?))`, [task.projectId, JSON.stringify(ids)]);
}

/** Every run of the request's repairs. They work beside its checks, so what they save supersedes nothing a check reports. */
export const repairRuns = (ctx: Ctx, task: Task): ReadonlySet<string> => new Set(repairsOf(ctx, task).flatMap(r => runTaskIds(ctx, r)));

/** The changes a review of the request reads as its work: the run's own, and what was put right in them since. */
function reviewedChanges(ctx: Ctx, task: Task) {
  const repairs = ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.context.reviewRepair.reviewedTaskId') = ?", [task.projectId, task.id]);
  return [...runChanges(ctx, task), ...repairs.filter(r => r.state === "done").flatMap(r => runChanges(ctx, r))];
}

/** What the pass's closing check left, the latest reading of the run, where it plays on `head`; what a later edit took out is gone. */
function closingLeftOn(ctx: Ctx, task: Task, head: Timeline, fps: number): ClosingLeftover[] {
  // A completed check with no findings supersedes earlier findings too. Break timestamp ties by attempt.
  const attempts = runAttempts(task.projectId, runRoot(task));
  const audit = ctx.repos.tasks.select(attempts.where, attempts.params,
    "json_extract(json, '$.repeatAudit.checkedAt') DESC, created_at DESC, rowid DESC").find(t => t.repeatAudit?.checkedAt)?.repeatAudit;
  if (!audit?.left?.length) return [];
  const read = audit.version === head.version ? head : ctx.repos.versions.get(task.projectId, audit.version)?.timeline;
  if (!read) return [];
  const map = read === head ? undefined : makeTimeMap(read, head, fps);
  return audit.left.flatMap(item => {
    if (!map) return [item];
    // Its times are to the millisecond, which can put an end just inside the clip beside it, and that clip can be anywhere
    // now: a frame left after the last word was carried to 5:21 with the segue before it, and the note over 5:21 to the
    // end hid a flash at 5:55 from the final review (2026-12-16). So each end is read from a little inside.
    const inside = Math.min(1e-3, Math.max(0, item.end - item.start) / 4);
    const at = (t: number, by: number, side: "left" | "right") => {
      const there = map(t + by, side) ?? map(t + by, side === "left" ? "right" : "left");
      return there === null ? null : there - by;
    };
    const start = at(item.start, inside, "right"), end = at(item.end, -inside, "left");
    // Once its two ends play apart, what met there no longer does. A note on a longer stretch, such as small text on a page, keeps with footage put back or laid inside it.
    const long = item.end - item.start;
    return start === null || end === null || end < start || end - start > long + Math.max(0.5, long) ? [] : [{ ...item, start: seconds(start), end: seconds(end) }];
  });
}

/** Picture or repeat ids the editing run or a hand-off of it explicitly kept with a reason during its closing checks. */
function keptClosingIds(ctx: Ctx, task: Task): Set<string> {
  const ids = runTaskIds(ctx, task);
  if (!ids.length) return new Set();
  const rows = ctx.db.prepare(`SELECT json_extract(json,'$.data') AS data FROM task_events
    WHERE task_id IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.data.kind') = 'repeat_kept'`).all(JSON.stringify(ids)) as { data: string }[];
  const kept = new Set<string>();
  for (const row of rows) {
    const data = JSON.parse(row.data);
    if (Array.isArray(data.ids)) for (const id of data.ids) if (typeof id === "string") kept.add(id);
  }
  return kept;
}

/** Shots on screen for less than this between two others are checked by every final review: about nine frames. */
const QUICK_SWITCH_SECONDS = 0.3;

/** The edit before this request's first applied save on the reviewed branch, including any earlier attempt. */
function beforeRequest(ctx: Ctx, task: Task, head: Timeline) {
  const applied = new Map(runChanges(ctx, task).filter(c => c.state === "approved")
    .map(c => [c.appliedVersion ?? c.toVersion, c.appliedOnto ?? c.fromVersion]));
  const { lineage, undone } = historyLineage(ctx.repos.versions.links(task.projectId), head.version);
  // Lineage walks from the head back to the first version.
  const first = [...lineage].findLast(v => applied.has(v) && !undone.has(v));
  const version = first && applied.get(first);
  return version ? ctx.repos.versions.get(task.projectId, version)?.timeline : undefined;
}

/** Identify the actual shots and their source frames at both boundaries. Moving the sequence as a whole
 * leaves it unchanged, while another use of the same recording or a new cut next to it is a different flash. */
function flashIdentity(timeline: Timeline, map?: ReturnType<typeof makeTimeMap>) {
  const clips = new Map(timeline.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const frame = (ids: string[], at: number) => ids.map(id => {
    const clip = clips.get(id);
    return clip?.kind === "media" ? [clip.mediaId, seconds(sourceAt(clip, at))] : id;
  });
  return (b: BriefPicture) => {
    const middle = (b.from + b.to) / 2;
    const at = map ? map(middle) : middle;
    return JSON.stringify([at === null ? null : seconds(at), b.seconds, b.throughFade,
      frame(b.before, b.from), frame(b.shows, b.from), frame(b.shows, b.to), frame(b.after, b.to)]);
  };
}

/**
 * Brief pictures / quick scene switches measured directly on `head` within `scope`, including any recording scene
 * cuts already cached on disk. Catches 1–2 frame flashes, brief camera glimpses, fade dips, and quick scene switches
 * on every finished edit request even when `dialogue_check_repeats` never ran.
 */
function briefPictureLeftovers(
  ctx: Ctx,
  task: Task,
  project: Project,
  head: Timeline,
  scope: ReadonlyArray<{ start: number; end: number }>,
  existingLeft: readonly ClosingLeftover[],
) {
  const direct: ClosingLeftover[] = [], leads: ClosingLeftover[] = [];
  if (!scope.length) return { direct, leads };
  const usedVideo = new Set(head.tracks.flatMap(t => t.kind === "video" && !t.hidden
    ? t.clips.flatMap(c => c.kind === "media" && c.enabled !== false ? [c.mediaId] : []) : []));
  const cutsMap = new Map<string, readonly RecordingCut[]>();
  for (const asset of project.media) {
    if (asset.kind !== "video" || !usedVideo.has(asset.id)) continue;
    const cached = cachedPictureCuts(ctx, { ...asset, projectId: project.id });
    if (cached?.length) cutsMap.set(asset.id, cached);
  }
  const measure = (tl: Timeline) => briefPictures(tl, project.media, project.settings, BRIEF_PICTURE_SECONDS, cutsMap.size ? cutsMap : undefined);
  const found = measure(head);
  if (!found.length) return { direct, leads };
  const clips = new Map(head.tracks.flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media").map(c => [c.id, c] as const)));
  // The picture check already limits graphic-to-graphic fades. Even a second of bare footage
  // between them can interrupt the sequence. Keep the shorter flash limit for ordinary shots.
  const graphics = new Map(project.media.filter(m => m.kind === "graphic").map(m => [m.id, m.name]));
  const graphicFades = new Map<BriefPicture, string>();
  for (const b of found) {
    if (!b.throughFade) continue;
    const name = (ids: string[]) => {
      const clip = clips.get(ids.find(id => !b.shows.includes(id)) ?? "");
      const title = clip && graphics.get(clip.mediaId)?.replace(/\.(mov|mp4|webm|png)$/i, "");
      // Keep both names within the 120-character review note.
      return title && title.length > 26 ? `${title.slice(0, 25)}…` : title;
    };
    const out = name(b.before), into = name(b.after);
    if (out && into) graphicFades.set(b, b.seconds === 0
      ? `A fade reveals the shot beneath where “${out}” meets “${into}”`
      : `A fade reveals the shot beneath in the ${b.seconds.toFixed(2)} s gap between “${out}” and “${into}”`);
  }
  const needsReview = (b: BriefPicture) => b.seconds < QUICK_SWITCH_SECONDS || graphicFades.has(b);
  const less = ctx.settings().checkIn === "less";
  const before = less && found.some(b => needsReview(b) && b.recordingCuts?.length !== 2)
    ? beforeRequest(ctx, task, head) : undefined;
  const previous = before && new Set(measure(before).map(flashIdentity(before, makeTimeMap(before, head, project.settings.fps))));
  const identity = previous && flashIdentity(head);
  const kept = keptClosingIds(ctx, task);
  // Two edges a couple of milliseconds apart can still show a whole frame, and "0.00 s" reads as nothing there.
  const { fps } = project.settings, shown = (s: number) => s <= 1.05 / fps ? "one frame" : `${s.toFixed(2)} s`;
  // A gap that falls between two frames of the video is never drawn. Its times are to the millisecond here, so an edge on a frame can read as just past it.
  const frame = (t: number) => Math.ceil((t - 6e-4) * fps), drawn = (b: BriefPicture) => b.throughFade || frame(b.to) > frame(b.from);
  const occurrences = new Map<string, number>();
  for (const b of found) {
    // Number repeated source frames in the same order as pictureFindings, before filtering by scope or duration.
    const clip = clips.get(b.shows[0] ?? "");
    const at = (b.from + b.to) / 2;
    const key = clip && at >= clip.timelineIn && at <= clipEnd(clip)
      ? `${clip.mediaId}@${(clip.sourceIn + (at - clip.timelineIn) * (clip.speed ?? 1)).toFixed(1)}`
      : `${b.from.toFixed(1)}`;
    const baseId = `picture-brief:${key}`;
    const n = (occurrences.get(baseId) ?? 0) + 1;
    occurrences.set(baseId, n);
    const id = n === 1 ? baseId : `${baseId}:${n}`;
    if (kept.has(id) || !needsReview(b) || !drawn(b)) continue;
    if (!scope.some(r => b.from <= r.end && b.to >= r.start)) continue;
    // Said already by a note on the same moment. One on a longer stretch around it, such as small text on a page, says nothing of a flash.
    if (!graphicFades.has(b) && existingLeft.some(l => l.kind === "picture" && l.end - l.start < BRIEF_PICTURE_SECONDS && l.start <= b.to + 0.05 && l.end >= b.from - 0.05)) continue;
    // Two boundaries inside the recording can be ordinary screen activity. One can be the tail
    // of a scene exposed by a trim. Keep new edit boundaries and overlay gaps in the fallback.
    const sourceOnly = less && b.recordingCuts?.length === 2;
    const what = graphicFades.get(b) ?? (sourceOnly ? `The recording itself changes twice in ${b.seconds.toFixed(2)} s`
      : b.recordingCuts?.length
        ? `A scene flashes for ${shown(b.seconds)} at a cut inside the clip`
        : b.throughFade
          ? (b.seconds <= 0.001 ? "A fade dips briefly through the shot beneath" : `A fade briefly reveals the shot beneath for ${shown(b.seconds)}`)
          : `A shot shows for only ${shown(b.seconds)} before switching`);
    const target = sourceOnly || (identity && previous.has(identity(b))) ? leads : direct;
    target.push({ id, kind: "picture", start: seconds(b.from), end: seconds(b.to), what });
  }
  return { direct, leads };
}

/** Combine closing-check leftovers with quick-scene switches measured directly on `head` in `scope`. */
function combinedClosingLeft(
  ctx: Ctx,
  task: Task,
  project: Project,
  head: Timeline,
  scope: ReadonlyArray<{ start: number; end: number }>,
  purpose: "review" | "fallback",
  marked?: TimeRange[],
): ClosingLeftover[] {
  const items = closingEvidence(ctx, task, project, head, scope, purpose);
  return marked ? inPictureScope(items, marked.map(roundedRange)) : items;
}

/** A marked range excludes its out point. An adjacent report must not turn into
 * a zero-length repair or leave a question outside the requested passage. */
function inPictureScope<T extends { start: number; end?: number }>(items: T[], scope: TimeRange[]): T[] {
  return items.flatMap(item => scope.flatMap(range => {
    const start = Math.max(item.start, range.start), end = Math.min(item.end ?? item.start, range.end);
    const point = (item.end ?? item.start) === item.start;
    if (point ? item.start < range.start || item.start >= range.end : start >= end) return [];
    return [{ ...item, start, ...(item.end !== undefined && { end }) }];
  }));
}

/** An imprecise report spanning the edge of a local review cannot expand the original scope. */
function withinScope<T extends { start: number; end?: number }>(items: T[], scope: TimeRange[]): T[] {
  return items.flatMap(item => scope.flatMap(range => {
    const start = Math.max(item.start, range.start), end = Math.min(item.end ?? item.start, range.end);
    return start <= end ? [{ ...item, start, ...(item.end !== undefined && { end }) }] : [];
  }));
}

function closingEvidence(ctx: Ctx, task: Task, project: Project, head: Timeline, scope: readonly TimeRange[],
  purpose: "review" | "fallback"): ClosingLeftover[] {
  const less = ctx.settings().checkIn === "less";
  // What the pass kept is its decision: the review reads it as evidence, and Scarlet sends nothing on for it by itself.
  const fromAudit = closingLeftOn(ctx, task, head, project.settings.fps).filter(l => purpose === "review" || !l.kept);
  const byTime = (a: ClosingLeftover, b: ClosingLeftover) => a.start - b.start;
  if (less) {
    // A framing hint can overlap an actual flash. Measure flashes independently and keep the stable id so
    // a close watch can clear the same occurrence. Reserve room for these and for direct sound evidence.
    const audit = fromAudit.filter(l => scope.some(r => l.start <= r.end && l.end >= r.start));
    const flashes = briefPictureLeftovers(ctx, task, project, head, scope, []);
    const direct = [...audit.filter(l => l.kind === "join" || l.kind === "readBack" || l.kind === "slip"), ...flashes.direct].sort(byTime);
    if (purpose === "fallback") return direct.slice(0, CLOSING_LEFTOVERS_MOST);
    // The reviewer still sees the other observations. Only the problems it reports go to the editor.
    const prioritized = new Map(direct.map(l => [l.id, l]));
    for (const hint of [...flashes.leads, ...audit].sort(byTime)) {
      if (!prioritized.has(hint.id)) prioritized.set(hint.id, hint);
    }
    return [...prioritized.values()].slice(0, CLOSING_LEFTOVERS_MOST).sort(byTime);
  }
  const inScope = (t: number) => scope.some(r => r.start <= t && t <= r.end);
  const auditItems = purpose === "review" ? fromAudit.filter(l => inScope(l.start) || inScope(l.end)) : fromAudit;
  const { direct: briefItems } = briefPictureLeftovers(ctx, task, project, head, scope, fromAudit);
  if (!briefItems.length) return auditItems;
  // Use the measured graphic names and gap in place of the closing check's generic brief-picture note.
  const measuredIds = new Set(briefItems.map(l => l.id));
  return [...auditItems.filter(l => !measuredIds.has(l.id)), ...briefItems].sort(byTime).slice(0, CLOSING_LEFTOVERS_MOST);
}

function roundedRange(range: { start: number; end: number }) {
  return { start: seconds(range.start), end: seconds(range.end) };
}

function reviewScope(ranges: TimeRange[], duration: number, local = false) {
  const touched = mergeRanges(ranges.map(r => ({ start: Math.max(0, r.start - REVIEW_HANDLE), end: Math.min(duration, r.end + REVIEW_HANDLE) })));
  const covered = touched.reduce((sum, r) => sum + r.end - r.start, 0);
  return !local && covered > duration * WHOLE_WHEN ? [{ start: 0, end: seconds(duration) }] : touched.map(roundedRange);
}

// A repair is a new run on the saved version. Look only at its projected edits and their
// handoffs, even when the original request covered the whole video or a much larger mark.
function verificationScope(ranges: TimeRange[], duration: number, mark?: TimeRange[]) {
  const touched = reviewScope(ranges, duration, true);
  return mark ? inPictureScope(touched, mark) : touched;
}

/**
 * Whether the request was a full edit, whose review finishes the job before the editor looks: a first cut, or several
 * edits over most of the video. After anything smaller the result is what they just asked for, so its review reports
 * and changes nothing: asked to move the speaker farther left beside a bigger graphic, Scarlet did, and a repair then
 * moved them part of the way back (2026-12-14).
 */
function isFullEdit(root: Task, made: () => { edits: number; scope: readonly TimeRange[]; duration: number }): boolean {
  if (requestTargetKey(root)) return false;
  const passage = root.context.markedRange ?? selectedRange(root.context);
  if (!passage && taskDialogueOperation(root) === "first-cut") return true;
  if (!passage && root.context.time !== undefined) return false;
  const { edits, scope, duration } = made();
  return edits > 1 && scope.reduce((sum, r) => sum + r.end - r.start, 0) > duration * WHOLE_WHEN;
}

/** Whether what a check of this request finds on `version` is repaired, or only reported to the editor. */
export function repairsFindings(ctx: Ctx, task: Task, version: string, branch?: string, prepared?: ReviewProjection): boolean {
  return isFullEdit(ctx.repos.tasks.get(runRoot(task)) ?? task, () => {
    const project = resolveBranchProject(ctx, task.projectId, branch ?? task.context.branch);
    return reviewScopeOn(ctx, task, project, resolveTimeline(ctx, project, version), prepared);
  });
}

/** Where the edits a review of this request reads are on `head`, found a step at a time so playback keeps its turns. */
export const readEdits = (ctx: Ctx, task: Task, project: Project, head: Timeline) =>
  readReview(projectReview(ctx, project, head, new Set(reviewedChanges(ctx, task).map(c => c.id))));

/** Compute the timeline stretches on `head` that `task`'s final review covers. */
function reviewScopeOn(ctx: Ctx, task: Task, project: Project, head: Timeline, prepared?: ReviewProjection) {
  const changes = reviewedChanges(ctx, task);
  const made = new Set(changes.map(c => c.id));
  const projection = projectedRows(prepared, project, head.version) ? prepared! : finishReview(projectReview(ctx, project, head, made));
  const duration = timelineDuration(head);
  const ranges = [...projection.rows.values()].flatMap(edits => edits.filter(e => made.has(e.changeId)).map(e => e.range));
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  const marked = ranges.length && markedPictureScope(project, head, root, changes, reviewTimelines(ctx, task.projectId, head), duration);
  if (task.context.reviewRepair) {
    const scope = verificationScope(ranges, duration, marked || undefined);
    return { projection, edits: ranges.length, duration, full: false, scope, playbackScope: () => scope.map(roundedRange), pictureScope: scope };
  }
  const found = { projection, edits: ranges.length, duration, scope: marked || reviewScope(ranges, duration) };
  // Picture checks use the exact times. Playback is verified against the millisecond times the reviewer received.
  return { ...found, full: isFullEdit(root, () => found), pictureScope: marked || undefined,
    playbackScope: () => marked ? marked.map(roundedRange) : reviewScope(ranges.map(roundedRange), duration) };
}

/** Do the expensive, read-only part before taking the host completion lock. A change to this snapshot
 * invalidates the result, and the synchronous completion path still works for recovery and local callers. */
export async function prepareWatchCompletion(ctx: Ctx, check: Task, summary?: string) {
  if (check.kind !== "watch_review_check" || !check.context.finalReview || !check.context.version) return;
  try {
    const task = request(ctx, check);
    const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
    // The review scope and playback receipts always belong to the version the reviewer saw.
    const head = resolveTimeline(ctx, project, check.context.version);
    const findings = parseFindings(summary ?? check.summary)?.findings ?? [];
    // A range can match another request. For named edits, read only their conversations and this request's own.
    const wanted = findings.some(f => !f.changeId || f.spot === undefined) ? undefined :
      new Set([...reviewedChanges(ctx, task).map(c => c.id), ...findings.map(f => f.changeId!)]);
    return await readReview(projectReview(ctx, project, head, wanted));
  } catch { /* The authoritative completion will handle a moved project or missing request. */ }
}

/** Pre-warm cached picture-cut readings for a final review task before building its prompt. */
export async function warmWatchReviewChecks(ctx: Ctx, check: Task, waitMs = 4000): Promise<void> {
  if (check.kind !== "watch_review_check" || !check.context.finalReview || !check.context.version) return;
  try {
    const task = request(ctx, check);
    const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
    const head = resolveTimeline(ctx, project, check.context.version);
    // A primary recording with graphics has no secondary video to scan. Playback still covers the whole edit.
    if (!timelineCutCandidates(project, head).length) return;
    const prepared = await readEdits(ctx, task, project, head);
    if (ctx.shutdown.aborted) return;
    const { scope } = reviewScopeOn(ctx, task, project, head, prepared);
    await warmTimelinePictureCuts(ctx, project, head, { waitMs, scope });
  } catch { /* Non-fatal: final review still proceeds with any cached cuts. */ }
}

export function finalReviews(ctx: Ctx, task: Task) {
  return ctx.repos.tasks.select(
    `project_id = ? AND kind = 'watch_review_check' AND json_extract(json, '$.context.checksTaskId') = ? AND json_extract(json, '$.context.finalReview') = 1`,
    [task.projectId, task.id],
  );
}

/** The parent is already done, so this is a system notice, not a late event from its host. */
function reviewWarning(ctx: Ctx, task: Task, role: "task" | "vision", text: string) {
  if (ctx.repos.taskEvents.list(task.id, "conversation").some(e => e.data?.warning === "model_unavailable" && e.text === text)) return;
  const event = ctx.repos.taskEvents.append({
    id: newId("evt"), taskId: task.id, at: now(), type: "log", text,
    data: { kind: "editor_progress", warning: "model_unavailable", role },
  });
  ctx.bus.publish({ type: "task.event", projectId: task.projectId, taskId: task.id, event });
}

/**
 * Starts the request's final review: a model that didn't make the edit watches and hears what the request changed on
 * the finished video, checks it against the editor's words, skills, style and notes, and accounts for what the closing
 * check left. A pass with calls still waiting on the editor isn't finished: its review starts once it goes in.
 */
function start(ctx: Ctx, task: Task, watchCheckIds: string[], again = false, on?: string) {
  const repair = task.context.reviewRepair;
  if (task.agent === "api" || (!repair && task.createdBy.type !== "human") || task.needsTranscripts?.length) return;
  if (repair) {
    const source = ctx.repos.tasks.get(repair.reviewId);
    if (!source?.context.pictureReview || source.projectId !== task.projectId ||
        (source.kind !== "layout_check" && !(source.kind === "watch_review_check" && source.context.finalReview))) return;
    // A final review still in line reads everything this repair changed.
    const reviewed = ctx.repos.tasks.get(repair.reviewedTaskId ?? "");
    if (reviewed && finalReviews(ctx, reviewed).some(r => r.state === "queued")) return;
  }
  if (!again && finalReviews(ctx, task).length) return;
  const changes = runChanges(ctx, task);
  if (changes.some(c => c.state === "ready")) return;
  if (!watchCheckIds.length && !changes.some(c => c.state === "approved")) return;
  const project = resolveBranchHeader(ctx, task.projectId, task.context.branch, task.context.branchId);
  if (!project.head) return;
  const version = on ?? project.head;
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  // Neither an effects-only change nor the first cut Scarlet assembles from the recordings can place a supporting
  // picture. Skip loading the full cut in the completion lock then. The independent review still watches the finished footage.
  const noPictures = !repair && changes.every(c => c.state !== "approved" || (c.ops?.length ? c.ops.every(op =>
    op.op === "updateClip" && op.patch && typeof op.patch === "object" && Object.keys(op.patch).every(k => k === "effects")) : c.firstCut));
  const timeline = noPictures ? undefined : resolveTimeline(ctx, project, version);
  const pictures = timeline && hasPictureReview(ctx.repos.projects.withMedia(project), timeline, root, changes, reviewTimelines(ctx, task.projectId, timeline));
  // A removal can leave no graphic to sample. It still has an editorial cue to verify.
  if (repair && !pictures && !repair.findings.some(f => f.picture)) return;
  const selected = reviewModel(ctx);
  const by = reviewerFor(ctx, task, selected);
  if (selected.unavailable) reviewWarning(ctx, task, "task", selected.unavailable);
  const automaticLead = !selected.by && by.agent === task.agent && by.model === task.model;
  // If Vision was expected for the final review but couldn't run because the chosen Vision model or provider is signed out,
  // record a visible note on the request instead of silently falling back to a non-vision model.
  if (automaticLead && !watcherFor(ctx, task) && ctx.settings().watching !== "off") {
    const report = inspectSelectedModels({
      hosts: hostsWithOnline(ctx),
      main: { agent: task.agent, ...(task.model && { model: task.model }) },
      settings: ctx.settings(),
      computerName: computerNameForModelStatus(ctx, task.context.fromLinkedComputer),
    });
    const visionIssue = report.activeHelperIssues.find((i) => i.role === "vision");
    if (visionIssue?.explicit) reviewWarning(ctx, task, "vision", visionIssue.message);
  }
  const check = createTask(ctx, {
    projectId: task.projectId,
    kind: "watch_review_check",
    agent: by.agent as AgentId,
    model: by.model,
    effort: by.effort,
    serviceTier: by.serviceTier,
    fast: automaticLead && !by.serviceTier ? task.fast : undefined,
    instruction: "Review the finished edit using the available evidence against the editor’s request, replies, skills, style and notes. Return what plays wrong and isn't already flagged as JSON.",
    context: {
      checksTaskId: task.id,
      watchCheckIds,
      finalReview: true,
      ...(pictures && { pictureReview: true }),
      branch: project.branch,
      branchId: project.branchId,
      version,
      ...(again && { recheckingWatchReview: true }),
    },
    createdBy: { type: "scarlet", name: "Scarlet" },
  });
  // Commit the review with the edit, but let the host receive completion before reading media or history.
  ctx.db.afterCommit(() => {
    if (!ctx.shutdown.aborted) void ctx.track(yieldToEditor().then(() => {
      if (!ctx.shutdown.aborted) return warmWatchReviewChecks(ctx, check, 0);
    }), task.projectId);
  });
  return check;
}

/** A pass that waited on the editor's calls went in: its request's final review starts now. */
export function reviewAppliedPass(ctx: Ctx, change: { projectId: string; taskId?: string }) {
  try {
    const task = change.taskId ? ctx.repos.tasks.get(change.taskId) : undefined;
    const root = task && (ctx.repos.tasks.get(runRoot(task)) ?? task);
    const done = root && ctx.repos.tasks.select(runAttempts(root.projectId, root.id).where, runAttempts(root.projectId, root.id).params)
      .filter(t => t.state === "done" && isProjectEditTask(t) && !t.retryTaskId).at(-1);
    if (done) start(ctx, done, editWatchIdsFor(ctx, done));
  } catch (error) {
    ctx.log(`[watch-review] couldn't start the review after ${change.taskId}'s pass went in: ${error}`);
  }
}

/** The finished request a check was started for. */
export function request(ctx: Ctx, check: Task) {
  const task = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!task || task.projectId !== check.projectId || !isProjectEditTask(task) || task.state !== "done") {
    throw new Error("Missing completed request");
  }
  return task;
}

/** Resolve against the same version and selection used to accept review findings, even if the editor moved on. */
export async function reviewPictures(ctx: Ctx, check: Task) {
  if (check.kind !== "watch_review_check" || !check.context.finalReview || !check.context.pictureReview ||
    !check.context.version || check.context.version === "head") throw new HttpError(400, "no_picture_review", "Choose a final picture review.");
  const task = request(ctx, check);
  const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
  const head = resolveTimeline(ctx, project, check.context.version);
  const changes = reviewedChanges(ctx, task);
  const prepared = await readEdits(ctx, task, project, head);
  const { scope } = reviewScopeOn(ctx, task, project, head, prepared);
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  return pictureOverview(ctx, project, head, root, changes, scope, reviewTimelines(ctx, task.projectId, head));
}

export function watchReviewCheckContext(ctx: Ctx, check: Task): WatchReviewCheckContext {
  return finishReview(watchReviewCheckSteps(ctx, check));
}

export function* watchReviewCheckSteps(ctx: Ctx, check: Task): Generator<void, WatchReviewCheckContext> {
  const task = request(ctx, check);
  const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
  const head = sharedTimeline(ctx, resolveTimeline(ctx, project, check.context.version));
  const read = reviewTimelines(ctx, task.projectId, head);
  const branch = project.branch ?? "main";
  const allThreads = ctx.repos.projects.threads(task.projectId);
  const branchOf = (thread: (typeof allThreads)[number]) =>
    thread.tasks.find(t => t.kind !== "transcribe")?.context.branch ?? "main";
  const threads = allThreads.filter(t => branchOf(t) === branch);
  const projectChanges = threads.flatMap(t => t.changes);
  const approvedChanges = projectChanges.filter(c => c.state === "approved");
  const scope = threads.filter(t => t.changes.some(c => c.state === "approved"));
  const links = scope.length ? ctx.repos.versions.links(task.projectId) : [];

  const watches: WatchReviewCheckContext["watches"] = [];
  for (const id of check.context.watchCheckIds ?? []) {
    const w = ctx.repos.tasks.get(id);
    const wc = w?.context.watchCheck;
    if (!w || w.projectId !== task.projectId || !wc?.version) continue;
    const heard = helperAnswer(ctx, w);
    if (!("answer" in heard)) continue;
    const watchedTl = read(wc.version);
    const map = watchedTl ? makeTimeMap(watchedTl, head, project.settings.fps) : undefined;
    const mappedFrom = map ? map(wc.from, "right") ?? map(wc.from, "left") : null;
    const mappedTo = map ? map(wc.to, "left") ?? map(wc.to, "right") : null;
    const after = approvedChanges
      .filter(c => (c.createdAt ?? "") >= (w.createdAt ?? "") && c.toVersion !== wc.version)
      .slice(-30)
      .map(c => ({
        changeId: c.id,
        description: c.description,
        ranges: c.ranges.map(r => ({ start: seconds(r.start), end: seconds(r.end) })),
      }));
    watches.push({
      id: w.id,
      watchedVersion: wc.version,
      from: seconds(wc.from),
      to: seconds(wc.to),
      mappedFrom: mappedFrom === null ? null : seconds(mappedFrom),
      mappedTo: mappedTo === null ? null : seconds(mappedTo),
      question: wc.question,
      seen: heard.answer,
      editsAfterWatch: after,
    });
  }

  const changeById = new Map(approvedChanges.map(c => [c.id, c]));
  const less = ctx.settings().checkIn === "less";
  const appliedEdits: WatchReviewCheckContext["appliedEdits"] = [];
  for (const thread of scope) {
    const edits = yield* threadTimelineSteps({ ...thread, flagged: undefined }, head, links, read, project.settings.fps, project.media, projectChanges);
    for (const edit of edits) {
      if (edit.elsewhere) continue;
      // An edit saved in parts carries each doubt on the part it is about, and the editor's one Keep on one of them.
      const parts = (edit.decision?.members ?? [edit]).flatMap(({ changeId, spot }) => {
        const change = changeById.get(changeId);
        return change ? [{ change, spot }] : [];
      });
      const until = parts.length > 1 ? settledUntil(parts) : "";
      const accepted = less && until ? settledUntil(parts.map(({ change, spot }) => ({ spot, change: { ...change, kept: change.kept?.filter(k => !k.automatic) } }))) : "";
      const keptChecks = new Set<string>(), checks: string[] = [];
      for (const { change, spot } of parts) {
        const named = namedTimelineEdits(change)?.[spot] ?? change.timelineEdits?.[spot];
        const group = editFlagGroup(change, spot, () => true);
        const keeps = change.kept?.filter(k => k.spot === spot) ?? [];
        // A Keep can settle several flags on the card at once. Give the reviewer what the editor actually
        // accepted, without treating an automatic keep or an older decision as approval of a new problem.
        for (const k of less ? keeps : []) {
          if (k.automatic) continue;
          if (k.check) keptChecks.add(k.check);
          if (named?.check) keptChecks.add(named.check);
          if (k.recheck) {
            for (const f of change.flags ?? []) {
              if (f.spot === spot && f.at <= k.recheck) keptChecks.add(f.check);
            }
          }
        }
        if (accepted) {
          if (named?.check && (change.createdAt ?? "") <= accepted) keptChecks.add(named.check);
          for (const f of change.flags ?? []) if (f.spot === spot && f.at <= accepted) keptChecks.add(f.check);
        }
        if (named?.check && !keeps.length && !(until && (change.createdAt ?? "") <= until)) checks.push(named.check);
        if (!group.kept) for (const f of group.flags) if (f.at > until) checks.push(f.check);
      }
      appliedEdits.push({
        changeId: edit.changeId,
        spot: edit.spot,
        label: edit.label,
        range: roundedRange(edit.range),
        ...(edit.at !== undefined && { at: seconds(edit.at) }),
        needsReview: checks.length > 0,
        ...(checks.length > 0 && { checks }),
        ...(keptChecks.size > 0 && { keptChecks: [...keptChecks] }),
      });
    }
  }
  appliedEdits.sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);

  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  const duration = timelineDuration(head);
  const final = check.context.finalReview === true;
  // What the request changed, where it plays now, with a few seconds either side to hear each join and see each graphic
  // land; the whole video once that is most of it.
  const changes = final ? reviewedChanges(ctx, task) : [];
  const made = new Set(changes.map(c => c.id));
  const ranges = appliedEdits.filter(e => made.has(e.changeId)).map(e => e.range);
  const marked = ranges.length && markedPictureScope(project, head, root, changes, read, duration);
  const repair = task.context.reviewRepair;
  const reviewed = repair ? verificationScope(ranges, duration, marked || undefined) : marked || reviewScope(ranges, duration);
  const inScope = (t: number) => reviewed.some(r => r.start <= t && t <= r.end);
  const { skills, styleSkills } = final ? taskSkillContext(ctx, task) : { skills: [], styleSkills: [] };
  const usedMedia = new Set(head.tracks.flatMap(t => t.clips.flatMap(c => c.kind === "media" ? [c.mediaId] : [])));
  const styles = final ? resolvePromptStyleGuides(ctx, task, styleSkills) : [];
  const mediaById = new Map(project.media.map(m => [m.id, m]));
  const visibleVideoTracks = head.tracks.filter(t => t.kind === "video" && !t.hidden);
  const baseIds = baseCameraIds(project, head);
  const pictureContext = final && visualReviewContext(ctx, project, head, root, changes, reviewed, read, baseIds);
  // Each graphic the review watches, as it plays: the review sets its layout beside the style's.
  const graphics = final ? head.tracks.filter(t => !t.hidden).flatMap(t => t.clips.flatMap(c => {
    const media = c.kind === "media" ? mediaById.get(c.mediaId) : undefined;
    if (c.kind !== "media" || media?.kind !== "graphic") return [];
    if (pictureContext && (t.kind !== "video" || !c.enabled || !c.opacity)) return [];
    const start = c.timelineIn, end = clipEnd(c);
    if (!reviewed.some(r => r.start < end && start < r.end)) return [];
    return [{ start: seconds(start), end: seconds(end), name: media.name.replace(/\.(mov|mp4|webm|png)$/i, ""),
      ...(media.graphic?.graphicId && { fromStyle: media.graphic.graphicId }),
      // The original diagnostics can contain private capture filenames and advice for the maker.
      ...(pictureContext && media.graphic?.readabilityWarnings?.length && { readabilityWarningCount: media.graphic.readabilityWarnings.length }) }];
  })).sort((a, b) => a.start - b.start) : [];
  // Each video B-roll / overlay insert in scope so the review can inspect its exact entry and exit frames for 1–2 frame scene flashes.
  const broll = final ? visibleVideoTracks.flatMap((t, idx) => t.clips.flatMap(c => {
    if (c.kind !== "media" || c.enabled === false) return [];
    const media = mediaById.get(c.mediaId);
    if (media?.kind !== "video") return [];
    if (pictureContext && !c.opacity) return [];
    if (idx === 0 && !media.source?.url) return [];
    if (baseIds.has(c.mediaId)) return [];
    const start = c.timelineIn, end = clipEnd(c);
    if (!reviewed.some(r => r.start < end && start < r.end)) return [];
    return [{ start: seconds(start), end: seconds(end), name: media.name.replace(/\.(mov|mp4|webm|mkv)$/i, "") }];
  })).sort((a, b) => a.start - b.start) : [];
  const savedShots = final ? savedShotStretches(ctx, head).filter(s => reviewed.some(r => r.start < s.end && s.start < r.end))
    .map(s => ({ ...s, start: seconds(s.start), end: seconds(s.end) })) : [];
  const offStyle = final ? askedOffStyle(ctx, task, new Set(styles.flatMap(g => [...g.graphics, ...(g.shots ?? []).flatMap(shot => shot.designs ?? [])].map(gr => gr.id)))) : [];
  return {
    asked: repair?.asked ?? root.context.asked ?? requestText(root),
    ...(final && { answers: [...(repair?.answers ?? []), ...requestAnswers(ctx, task)] }),
    version: head.version,
    duration: seconds(duration),
    watches,
    appliedEdits: repair ? appliedEdits.filter(e => reviewed.some(r => r.start < e.range.end && e.range.start < r.end))
      .map(e => ({ ...e, label: "" })) : appliedEdits,
    todos: head.markers.filter(m => m.kind === "todo").map(({ id, time, text, resolved }) => ({ id, time: seconds(time), text, resolved })),
    ...(final && {
      final: {
        scope: reviewed.map(roundedRange),
        ...(repair && { verifyPictures: true }),
        joins: [...new Set(versionJoins(head).filter(j => inScope(j.at)).map(j => seconds(j.at)))].sort((a, b) => a - b),
        madeByRequest: [...new Set(appliedEdits.filter(e => made.has(e.changeId)).map(e => e.changeId))],
        ...(!repair && !isFullEdit(root, () => ({ edits: ranges.length, scope: reviewed, duration })) && { reportOnly: true }),
        closingCheckLeft: repair ? [] : combinedClosingLeft(ctx, task, project, head, reviewed, "review", marked || undefined),
        skills: skills.map(skillRead),
        styles: styles.map(styleRead),
        editorNotes: ctx.repos.notes.select("project_id = ? AND state = 'open' AND json_extract(json, '$.mediaId') IS NOT NULL", [task.projectId])
          .map(n => ({ mediaId: n.mediaId!, time: seconds(n.time), text: n.text })),
        graphics,
        ...(savedShots.length && { savedShots }),
        ...(broll.length && { broll }),
        ...pictureContext,
        ...(pictureContext && check.context.pictureReview && { pictureReview: true }),
        ...(offStyle.length && { askedOffStyle: offStyle }),
        // Every recording the editor added, played or not: a screen recording the edit only took captures from can
        // still carry the editor's outline.
        recordings: project.media.filter(m => m.kind === "video" || m.kind === "audio")
          .map(m => ({ mediaId: m.id, name: m.name, kind: m.kind, ...(m.duration && { duration: seconds(m.duration) }), plays: usedMedia.has(m.id) })),
      },
    }),
  };
}

/** A skill and a style as a check of the finished edit reads them: the words, and when each graphic and transition is used. */
export const skillRead = (skill: ReturnType<typeof taskSkillContext>["skills"][number]) => ({ name: skill.name,
  text: [...(skillLeftToRead(skill) ? [skill.description.trim()] : []), stripFrontmatter(skill.content).trim()].filter(Boolean).join("\n\n") });
type PromptStyle = ReturnType<typeof resolvePromptStyleGuides>[number];
/** With several styles, each says what it is for: a guide the request never called for can name one too. */
const styleApplies = (g: PromptStyle) => g.forGuide ? `the work of the guide /${g.forGuide} alone`
  : g.reason === "skill" ? "where the skills say" : g.reason === "default" ? "their default, where no other here applies" : "named by the editor for this request";
export const styleRead = (g: PromptStyle, _index?: number, all?: readonly PromptStyle[]) => ({
  name: g.name,
  ...(all && all.length > 1 && { applies: styleApplies(g) }),
  instructions: g.instructions,
  graphics: g.graphics.map(gr => ({ id: gr.id, name: gr.name, kind: gr.kind, ...(gr.placement && { placement: gr.placement }), ...(gr.usageRule && { use: gr.usageRule }) })),
  transitions: g.transitions.map(t => ({ name: t.name, type: t.type, ...(t.usageRule && { use: t.usageRule }) })),
});

/** Past this share of the video, the final review watches and hears all of it. */
const WHOLE_WHEN = 0.5;

/** The longest note a repair takes (`reviewRepair`). */
const FINDING_MOST = 600;
/**
 * A problem needs only its time and its note: a field the reviewer filled with null, "" or something else is left out.
 * `needsInput` asks the editor however its yes is written, as a repair could only guess the answer.
 */
const Finding = z.object({
  start: z.number().finite().min(0),
  end: z.number().finite().min(0).optional().catch(undefined),
  changeId: z.string().trim().min(1).optional().catch(undefined),
  spot: z.number().int().nonnegative().optional().catch(undefined),
  check: z.string().trim().min(1).transform(note => note.length > FINDING_MOST ? fitCheck(note, FINDING_MOST) : note),
  picture: z.string().trim().max(1800).optional().catch(undefined),
  left: z.string().trim().min(1).optional().catch(undefined),
  needsInput: z.unknown().transform(asks => !!asks && !/^\s*(?:false|no|none|null|n\/a)?\s*$/i.test(String(asks)) || undefined),
}).transform(found => found.end !== undefined && found.end < found.start ? { ...found, end: undefined } : found);
/** A closing-check finding the review heard or saw play right. */
const Cleared = z.object({ left: z.string().trim().min(1), fine: z.string().trim().min(1) });

/** What a review's answer lists, and how many problems in it couldn't be read (`unread`). */
function parseFindings(summary: string | null): { findings: z.infer<typeof Finding>[]; cleared: z.infer<typeof Cleared>[]; unread: number } | null {
  try {
    const cleaned = (summary ?? "").trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, "");
    const value: unknown = JSON.parse(cleaned);
    if (!Array.isArray(value)) return null;
    const findings: z.infer<typeof Finding>[] = [], cleared: z.infer<typeof Cleared>[] = [];
    let unread = 0;
    for (const item of value) {
      const found = Finding.safeParse(item);
      if (found.success) { findings.push(found.data); continue; }
      const fine = Cleared.safeParse(item);
      if (fine.success) cleared.push(fine.data);
      // A clear that can't be read loses no problem: the finding it names stays open and goes to the repair.
      else if (!(item && typeof item === "object" && "fine" in item && !("check" in item))) unread++;
    }
    return { findings, cleared, unread };
  } catch {
    return null;
  }
}

type Flaggable = z.infer<typeof Finding>;

/** A note that runs past what an edit's card holds, or past `most`, ended at a word so the rest of it still reaches the editor. */
export function fitCheck(check: string, most = FLAG_CHECK_MOST) {
  const text = check.trim().replace(/\s+/g, " ");
  if (text.length <= most) return text;
  const cut = text.slice(0, most - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > most / 2 ? cut.slice(0, word) : cut).replace(/[\s,;:–—-]+$/, "")}…`;
}

/** Compare full findings before any shortening for display. Reviewers can differ by a few frames. */
function hasReviewTodo(markers: readonly Marker[], text: string, time: number): boolean {
  const normalized = text.trim().replace(/\s+/g, " ");
  return markers.some(m => Math.abs(m.time - time) < 0.5 && m.text.trim().replace(/\s+/g, " ") === normalized);
}

/** A shortened card alone cannot distinguish two instructions with the same opening words. What a review found is at
 * `time` on the version it read, and the To do it left at `at` on the video as it is. */
export function reviewLeftTodo(ctx: Ctx, task: Task, version: string, added: readonly Marker[], text: string, time: number, at: number) {
  if (!added.length) return false;
  if (hasReviewTodo(added, text, at)) return true;
  const short = fitCheck(text);
  if (!hasReviewTodo(added, short, at)) return false;
  return finalReviews(ctx, task).some(review => review.state === "done" && review.context.version === version &&
    parseFindings(review.summary)?.findings.some(f => Math.abs(f.start - time) < 0.5 &&
      f.check.replace(/\s+/g, " ") === text.trim().replace(/\s+/g, " ")));
}

/**
 * Attach questions to the responsible edit when possible. Only what a reviewer left to the editor can become a
 * To do. An unmatched measurement nobody checked stays in the audit.
 */
function bringToEditor(ctx: Ctx, task: Task, by: Pick<Task, "agent" | "model">, branch: { branch?: string; branchId?: string }, items: readonly Flaggable[],
  description: string, retry: () => void, excludeFromRange?: ReadonlySet<string>, prepared?: ReviewProjection): { flagged: number; todos: number } {
  const project = resolveBranchHeader(ctx, task.projectId, branch.branch, branch.branchId);
  if (!project.head || !items.length) return { flagged: 0, todos: 0 };
  const head = resolveTimeline(ctx, project, project.head);
  const duration = timelineDuration(head);
  const existingTodos = head.markers.filter(m => m.kind === "todo");
  const user = (task.createdBy.id && ctx.repos.users.get(task.createdBy.id)) || ctx.repos.users.primary() || { id: "editor", name: task.createdBy.name };
  let flagged = 0;
  const fallbackMarkers: Marker[] = [];
  // A host's finish is one transaction already (`POST /tasks/:id/complete`): the flags are a part of it, which a
  // failure undoes by itself, or a transaction of their own when nothing is open.
  ctx.db.savepoint(() => {
    const current = resolveBranchHeader(ctx, task.projectId, branch.branch, branch.branchId);
    if (current.head !== project.head) return retry();
    const flag = flagsForReview(ctx, task.projectId, task, excludeFromRange, prepared);
    for (const item of items) {
      const check = fitCheck(item.check);
      const startTime = Math.max(0, Math.min(duration, item.start));
      const endTime = Math.max(startTime, Math.min(duration, item.end ?? startTime));
      // Rounding can put the end of the video a hair past its last frame, where a flag or a To do is refused.
      const range = { start: Math.min(duration, seconds(startTime)), end: Math.min(duration, seconds(endTime)) };
      const tries = [
        ...(item.changeId !== undefined && item.spot !== undefined ? [{ changeId: item.changeId, spot: item.spot }] : []),
        {},
      ];
      let done = false;
      for (const named of tries) {
        try {
          flag(FlagEditRequest.parse({ ...named, range, version: project.head, check }));
          done = true;
          flagged++;
          break;
        } catch (error) {
          // A note the edit can't take (a range outside it, a field it refuses) goes to the next try, then a To do.
          if (!(error instanceof HttpError) && !(error instanceof z.ZodError)) throw error;
        }
      }
      if (done || !item.needsInput) continue;
      // A To do can hold the full finding. Keep it when short cards would lose the distinction.
      const text = check !== item.check && items.some(other => other.check !== item.check && fitCheck(other.check) === check)
        ? item.check : check;
      const dup = hasReviewTodo([...existingTodos, ...fallbackMarkers], text, range.start);
      if (!dup) fallbackMarkers.push({ id: newId("mk"), kind: "todo", text, time: range.start, resolved: false });
    }
    if (fallbackMarkers.length) {
      persistProposal(ctx, user, task.projectId, {
        taskId: task.id,
        fromVersion: project.head!,
        intent: "requested",
        description,
        author: { type: "agent", name: by.agent, id: by.agent, model: by.model },
        ops: fallbackMarkers.map(marker => ({ op: "addMarker", marker })),
        skipRender: true,
      }, undefined, undefined, { fold: true });
    }
  });
  return { flagged, todos: fallbackMarkers.length };
}

/**
 * Send the unresolved findings covered by the editor’s setting when the final review could not run or be read.
 */
function flagLeftovers(ctx: Ctx, task: Task, branch: { branch?: string; branchId?: string }, left: readonly ClosingLeftover[], retry: () => void = () => {}) {
  if (!left.length) return;
  const { flagged, todos } = bringToEditor(ctx, task, task, branch, left.map(l => ({ start: l.start, end: l.end, check: l.what })),
    "Flagged what the closing check found", retry);
  ctx.log(`[watch-review] ${task.id}: flagged ${flagged} and left ${todos} To do${todos === 1 ? "" : "s"} for what the closing check found`);
}

/** A later save can change one shot while the reviewer is looking at another. Map through the
 * footage in both directions so that a second use of the same recording cannot inherit the finding.
 * Compare the whole passage on both clocks: its endpoints alone can survive a new overlay or cut.
 * `counts` leaves out the changes that say nothing about one passage. */
export function unchangedReviewPassage(reviewed: Timeline, current: Timeline, fps: number, counts: (spot: ChangedSpot) => boolean = () => true) {
  const changes = changedSpots(reviewed, current, { fps, gap: 0 }).filter(counts);
  const map = mapSpotAcrossTimelines(id => id === reviewed.version ? reviewed : current, fps);
  const duration = timelineDuration(reviewed);
  // A marker can answer a question or change the instructions here without changing playback.
  const changedMarkers = (from: Timeline, to: Timeline) => {
    const other = new Map(to.markers.map(m => [m.id, m]));
    return from.markers.flatMap(m => {
      const range = { start: m.time, end: m.end ?? m.time };
      const next = other.get(m.id);
      if (!next) return [range];
      // A trim moves markers with their footage. Their instructions still apply at the new time.
      const at = map(range, from.version, to.version);
      if (at && Math.abs(at.start - next.time) < 1e-6 && Math.abs(at.end - (next.end ?? next.time)) < 1e-6 &&
          sameJson({ ...m, time: next.time, end: next.end }, next)) return [];
      return [range];
    });
  };
  const before = changedMarkers(reviewed, current), after = changedMarkers(current, reviewed);
  const overlaps = (a: TimeRange, b: TimeRange) => a.start === a.end || b.start === b.end
    ? a.start <= b.end && b.start <= a.end
    : a.start < b.end && b.start < a.end;
  return ({ start, end = start }: { start: number; end?: number }) => {
    if (end < start || end > seconds(duration)) return;
    const original = { start: Math.min(start, duration), end: Math.min(end, duration) };
    const now = map(original, reviewed.version, current.version);
    if (!now || Math.abs((now.end - now.start) - (original.end - original.start)) > 1e-6) return;
    const back = map(now, current.version, reviewed.version);
    if (!back || Math.abs(back.start - original.start) > 1e-6 || Math.abs(back.end - original.end) > 1e-6) return;
    // A new insert has no original footage. Its zero-length "before" can be a guessed
    // timestamp, so only the actual inserted interval can invalidate a finding.
    if (changes.some(c => overlaps(now, c.after) ||
        (c.before.start < c.before.end && overlaps(original, c.before)))) return;
    if (before.some(m => overlaps(original, m)) || after.some(m => overlaps(now, m))) return;
    return now;
  };
}

/** `unchangedReviewPassage` from a reviewed cut to a later one built on it. Undefined once its work was undone. */
function passagesOn(ctx: Ctx, project: Omit<Project, "media">, version: string, later: string) {
  const { lineage, undone } = historyLineage(ctx.repos.versions.links(project.id), later);
  if (!lineage.has(version) || undone.has(version)) return;
  return unchangedReviewPassage(resolveTimeline(ctx, project, version), resolveTimeline(ctx, project, later), project.settings.fps);
}

function finish(ctx: Ctx, check: Task, prepared?: ReviewProjection) {
  const task = request(ctx, check);
  const branch = { branch: check.context.branch, branchId: check.context.branchId };
  const project = resolveBranchHeader(ctx, task.projectId, branch.branch, branch.branchId);
  if (!project.head || task.retryTaskId) return;
  const final = check.context.finalReview === true;
  const retry = (on?: string) => {
    if (!check.context.recheckingWatchReview) return start(ctx, task, check.context.watchCheckIds ?? [], true, on);
  };
  let scopeReviewed: ReturnType<typeof reviewScope> = [];
  let markedPicture: typeof scopeReviewed | undefined;
  let fullEdit = false;
  const leftOn = (version: string, playback?: ReturnType<typeof confirmedPlayback>) => {
    if (!final) return [];
    const full = resolveBranchProject(ctx, task.projectId, project.branch);
    const tl = resolveTimeline(ctx, full, version);
    const { scope, playbackScope, projection, pictureScope, full: wholeJob } = reviewScopeOn(ctx, task, full, tl, prepared);
    markedPicture = pictureScope;
    fullEdit = wholeJob;
    prepared = projection;
    scopeReviewed = playbackScope();
    if (task.context.reviewRepair) return [];
    const left = combinedClosingLeft(ctx, task, full, tl, scope, "fallback", pictureScope);
    if (playback) reportPlayback(ctx, task, tl.version, scopeReviewed, playback);
    return left;
  };
  const version = check.context.version;
  const read = parseFindings(check.summary);
  if (read?.unread) ctx.log(`[watch-review] ${task.id}: ${read.unread} listed problem${read.unread === 1 ? "" : "s"} couldn't be read`);
  const first = read && version && unreadFirst(ctx, check);
  const carried = first ? firstFindings(ctx, task, project, first, version, read.findings, prepared) : [];
  read?.findings.push(...carried);
  let added = project.head === version ? [] : final && reviewTodosSince(ctx, task, version, project.head);
  let locate: ReturnType<typeof unchangedReviewPassage> | undefined;
  // Only a repair of the request, at work beside this review, has changed the video since. It hears of what was found there too.
  const beside = !added && final && reviewTodosSince(ctx, task, version, project.head, repairRuns(ctx, task));
  if (beside) {
    added = beside;
    locate = passagesOn(ctx, project, version!, project.head);
  } else if (!added && version && final && read) {
    locate = passagesOn(ctx, project, version, project.head);
    // Retry a wholly superseded report once. On the last attempt still check any surviving
    // closing measurements individually. Retrying a mixed report could duplicate repairs.
    if (locate && (check.context.recheckingWatchReview || !read.findings.length || read.findings.some(locate))) added = [];
  }
  if (!version || !added) {
    if (check.context.recheckingWatchReview) flagLeftovers(ctx, task, branch, leftOn(project.head));
    return retry();
  }
  if (read === null) {
    ctx.log(`[watch-review] unreadable check output for ${task.id}`);
    if (check.context.recheckingWatchReview && task.context.reviewRepair) {
      reviewWarning(ctx, task, "task", "The independent picture check returned no readable verdict.");
      return;
    }
    if (check.context.recheckingWatchReview && final) {
      flagLeftovers(ctx, task, branch, leftOn(version, []).flatMap(l => {
        const at = locate ? locate(l) : l;
        return at ? [{ ...l, ...at }] : [];
      }));
    }
    return retry(readAgainOn(ctx, task, version));
  }
  // Nothing of this answer is queued first: the second review would report the same problems again.
  if (read.unread && retry(readAgainOn(ctx, task, version))) return;
  // Apply the fallback only to findings the review neither reported nor verifiably cleared.
  // A finding is cleared only once the review heard it close up: a long passage of the edit reads as the transcript does.
  // What the picture does is cleared by a close watch instead: no listen shows a picture that flashes by.
  const playback = confirmedPlayback(ctx, check, version);
  const left = leftOn(version, playback);
  const close = playback.filter(p => p.to - p.from <= CLEAR_HEARD_MOST + 0.01);
  const listens = close.filter(p => p.heard), watches = close.filter(p => p.watched);
  const duration = timelineDuration(resolveTimeline(ctx, project, version));
  const fine = new Set(read.cleared.map(c => c.left));
  const attempted = left.filter(l => fine.has(l.id));
  const cleared = attempted.filter(l => heardClose(l.kind === "picture" ? watches : listens, l, duration));
  const accounted = new Set(cleared.map(l => l.id));
  if (cleared.length) ctx.log(`[watch-review] ${task.id}: heard ${cleared.length} closing-check finding${cleared.length === 1 ? "" : "s"} play right`);
  if (attempted.length > cleared.length) ctx.log(`[watch-review] ${task.id}: ${attempted.length - cleared.length} cleared without a close listen or watch, still unverified`);
  // Flags and To dos are placed on the current video. Repairs keep the original version and
  // times, which also bound what the repair can change if the video moves again.
  const questions: Flaggable[] = [];
  const repairs: Repairs = [];
  const settled = settledByEditor(ctx, task.projectId, read.findings);
  const inScope = ({ start, end = start }: { start: number; end?: number }) => scopeReviewed.some(r => start <= r.end && r.start <= end);
  // The first review's problems keep to the scope of their own (`firstFindings`).
  const scoped = new Set<Repairs[number]>(carried);
  for (const item of markedPicture ? inPictureScope(read.findings, scopeReviewed) : read.findings) {
    const at = locate ? locate(item) : item;
    if (!at && !beside) continue;
    if (item.left) accounted.add(item.left);
    // The repair changed what plays there. What is left of the problem is its to settle, a question for the editor too.
    if (!at) {
      if (fullEdit && !settled(item)) repairs.push(item);
      continue;
    }
    if (hasReviewTodo(added, item.check, at.start)) continue;
    if (task.context.reviewRepair) {
      // Match by the current passage, never by an untrusted id outside the verification scope.
      // No repair follows this check, so what no edit there holds is left as a To do.
      questions.push({ start: at.start, end: at.end, check: item.check, needsInput: true });
    } else if (!final || item.needsInput) questions.push({ ...item, ...at });
    else if (fullEdit && !settled(item)) repairs.push(item);
    // What the editor just asked for in a small request, or decided by hand in any, changes only on their say.
    else if (scoped.has(item) || inScope(item)) questions.push({ ...item, ...at, needsInput: true });
  }
  for (const l of left) {
    const at = locate ? locate(l) : l;
    if (accounted.has(l.id) || (!at && !beside)) continue;
    if (fullEdit) repairs.push({ start: l.start, end: l.end, check: l.what, unverified: true });
    else if (at && inScope(l)) questions.push({ start: at.start, end: at.end, check: l.what });
  }
  const { flagged, todos } = bringToEditor(ctx, task, check, branch, questions,
    final ? "Flagged what the final review found" : "Flagged unfixed watch-through findings", retry,
    added.length ? new Set(added.map(m => m.changeId)) : undefined, prepared);
  if (flagged || todos) ctx.log(`[watch-review] ${task.id}: flagged ${flagged} edits, added ${todos} To dos`);
  if (!repairs.length) return;
  if (markedPicture) return queueRepairs(ctx, task, check, repairs, markedPicture);
  queueRepairs(ctx, task, check, repairs.flatMap(item => scoped.has(item) ? item : withinScope([item], scopeReviewed)));
}

/** The first review of a request, when `check` is the second, made for a problem in its answer that couldn't be read. */
function unreadFirst(ctx: Ctx, check: Task): Task | undefined {
  if (check.kind !== "watch_review_check" || !check.context.recheckingWatchReview) return;
  return finalReviews(ctx, request(ctx, check)).find(r => r.id !== check.id && r.state === "done" && parseFindings(r.summary)?.unread);
}

/**
 * What could be read of that first review, to count beside what the second one `found`, at the times it plays on the
 * second one's cut. A passage changed in between is left to the second one, which saw it as it is now.
 */
function firstFindings(ctx: Ctx, task: Task, project: Omit<Project, "media">, first: Task, version: string, found: readonly Flaggable[],
  prepared?: ReviewProjection): Flaggable[] {
  const { findings } = parseFindings(first.summary)!;
  const reviewed = first.context.version;
  if (!reviewed || !findings.length) return [];
  const added = reviewTodosSince(ctx, task, reviewed, version);
  const locate = added ? (f: Flaggable) => f : passagesOn(ctx, project, reviewed, version);
  // Of a video that grew in between, the second one can cover less.
  const { playbackScope, full } = reviewScopeOn(ctx, task, resolveBranchProject(ctx, task.projectId, project.branch), resolveTimeline(ctx, project, reviewed), prepared);
  const scope = playbackScope();
  let changed = 0;
  const carried = findings.flatMap(f => {
    const at = locate?.(f);
    if (!at) changed++;
    if (!at || (added && hasReviewTodo(added, f.check, f.start))) return [];
    const moved = at.start - f.start;
    const on = (time: number) => moved ? seconds(time + moved) : time;
    return (f.needsInput ? [f] : withinScope([f], scope)).map(p => ({ ...p, start: on(p.start), ...(p.end !== undefined && { end: on(p.end) }) }));
  });
  // The repair handles two reports of one problem together, but the editor would be asked twice. They are told of each
  // problem of a small request, and of one on an edit they decided by hand in any (`finish`): two are the same one only where
  // they start and end together, as others can play at the same time.
  const settled = settledByEditor(ctx, task.projectId, [...carried, ...found]);
  const told = (f: Flaggable) => !f.needsInput && (!full || settled(f));
  const again = carried.filter(f => found.some(r => f.needsInput
    ? r.needsInput && r.start <= (f.end ?? f.start) + 1 && (r.end ?? r.start) >= f.start - 1
    : told(f) && told(r) && Math.abs(r.start - f.start) <= 1 && Math.abs((r.end ?? r.start) - (f.end ?? f.start)) <= 1));
  if (changed) ctx.log(`[watch-review] ${task.id}: ${changed} problem${changed === 1 ? "" : "s"} of the first review left to the second, as the video changed there`);
  if (again.length) ctx.log(`[watch-review] ${task.id}: ${again.length} question${again.length === 1 ? "" : "s"} or problem${again.length === 1 ? "" : "s"} of the first review left out, as the second names the same moment`);
  return carried.filter(f => !again.includes(f));
}

/** A check of the request that no computer took up while this repair was at work reads the edit as it is now. */
function reviewRepaired(ctx: Ctx, repair: Task) {
  for (const check of ctx.repos.tasks.select(`project_id = ? AND kind IN ('layout_check', 'instruction_check', 'watch_review_check') AND state = 'queued'
    AND json_extract(json, '$.context.checksTaskId') = ?`, [repair.projectId, repair.context.reviewRepair?.reviewedTaskId ?? ""])) {
    const { head } = resolveBranchHeader(ctx, check.projectId, check.context.branch, check.context.branchId);
    if (head && head !== check.context.version) saveTask(ctx, { ...check, context: { ...check.context, version: head } });
  }
}

/** Failures a second try can't get past until the editor or their computer changes something. */
const WAITS_ON_EDITOR: ReadonlySet<FailureReason> = new Set(["agent_not_installed", "agent_not_signed_in", "agent_incompatible",
  "rate_limited", "model_unavailable", "tools_unavailable", "out_of_disk"]);

/**
 * Runs after a finished edit request: its final review, which also reads any edit watch-throughs. A failure never rolls
 * back the editor's work and is tried once more. The same check-in preference applies whether or not the review runs.
 */
export function checkWatchReviews(ctx: Ctx, task: Task, prepared?: ReviewProjection) {
  try {
    const first = unreadFirst(ctx, task);
    if (first && (task.state === "failed" || (task.state === "done" && !parseFindings(task.summary)))) {
      ctx.log(`[watch-review] ${first.context.checksTaskId}: the second review gave no answer to read, so the first one counts`);
      return finish(ctx, { ...first, context: { ...first.context, recheckingWatchReview: true } });
    }
    if (task.kind === "watch_review_check" && task.state === "failed") {
      const req = request(ctx, task);
      const reason = taskFailureReason(task);
      if (!WAITS_ON_EDITOR.has(reason) && !task.context.recheckingWatchReview) {
        start(ctx, req, task.context.watchCheckIds ?? [], true, readAgainOn(ctx, req, task.context.version));
        return;
      }
      if (req.context.reviewRepair) {
        reviewWarning(ctx, req, "task", "The independent picture check couldn’t finish.");
        return;
      }
      if (task.context.finalReview) {
        ctx.log(`[watch-review] ${req.id}: the final review couldn't finish, so its edit is saved unchecked`);
        const project = resolveBranchProject(ctx, req.projectId, task.context.branch ?? req.context.branch);
        if (project.head) {
          const checked = task.context.version;
          const same = checked && reviewTodosSince(ctx, req, checked, project.head);
          const tl = resolveTimeline(ctx, project, same ? checked : project.head);
          const { scope, playbackScope, pictureScope } = reviewScopeOn(ctx, req, project, tl);
          if (same) reportPlayback(ctx, req, tl.version, playbackScope(), []);
          else if (checked && reviewTodosSince(ctx, req, checked, project.head, repairRuns(ctx, req)))
            reportPlayback(ctx, req, checked, reviewScopeOn(ctx, req, project, resolveTimeline(ctx, project, checked)).playbackScope(), []);
          flagLeftovers(ctx, req, { branch: task.context.branch, branchId: task.context.branchId },
            combinedClosingLeft(ctx, req, project, tl, scope, "fallback", pictureScope));
        }
      }
      return;
    }
    if (task.context.reviewRepair) reviewRepaired(ctx, task);
    if (task.state !== "done") return;
    if (isProjectEditTask(task)) {
      if (task.context.reviewRepair) { start(ctx, task, []); return; }
      const started = start(ctx, task, editWatchIdsFor(ctx, task));
      // A pass still waiting on the editor's calls is reviewed once it goes in; one no review will read is flagged now.
      if (!started && !finalReviews(ctx, task).length && !runChanges(ctx, task).some(c => c.state === "ready")) {
        const project = resolveBranchProject(ctx, task.projectId, task.context.branch);
        if (project.head) {
          const tl = resolveTimeline(ctx, project, project.head);
          const { scope, pictureScope } = reviewScopeOn(ctx, task, project, tl);
          flagLeftovers(ctx, task, { branch: task.context.branch, branchId: task.context.branchId },
            combinedClosingLeft(ctx, task, project, tl, scope, "fallback", pictureScope));
        }
      }
    } else if (task.kind === "watch_review_check") {
      finish(ctx, task, prepared);
    }
  } catch (error) {
    ctx.log(`[watch-review] couldn't check ${task.id}: ${error}`);
  }
}
