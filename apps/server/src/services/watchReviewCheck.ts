import { BRIEF_PICTURE_SECONDS, briefPictures, type BriefPicture, type RecordingCut } from "@scarlet/mcp/brief-pictures";
import { stripFrontmatter, type WatchReviewCheckContext } from "@scarlet/mcp/prompt";
import { CLOSING_LEFTOVERS_MOST, editFlagGroup, finishReview, inspectSelectedModels, isProjectEditTask, namedTimelineEdits, requestText, settledUntil, skillLeftToRead, threadTimelineSteps, type AgentId, type ClosingLeftover, type Task } from "@scarlet/shared";
import { clipEnd, historyLineage, makeTimeMap, newId, sourceAt, timelineDuration, type MediaClip, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { resolveBranchHeader, resolveBranchProject } from "./branches.js";
import { instructionCheckContext } from "./instructionCheck.js";
import { waitFor } from "../events.js";
import { helperAnswer, reviewerFor, watcherFor } from "./listening.js";
import { computerNameForModelStatus, hostsWithOnline } from "./modelValidation.js";
import { versionJoins } from "./joinsHeard.js";
import { cachedPictureCuts, timelineCutCandidates, warmTimelinePictureCuts } from "./pictureCuts.js";
import { taskSkillContext } from "./skills.js";
import { resolvePromptStyleGuides, savedShotStretches } from "./styleGuides.js";
import { latestAnswerId, requestAnswers, runAttemptIds, runAttempts, runRoot } from "./runAttempts.js";
import { noHostCanRun } from "./taskQueue.js";
import { cancelTask, createTask } from "./tasks.js";
import { resolveTimeline, reviewTimelines, sharedTimeline } from "./timeline.js";
import { baseCameraIds, hasPictureReview, reviewScope, pictureOverview, visualReviewContext } from "./betweenVisuals.js";

const seconds = (n: number) => +n.toFixed(3);

/** Completed edit watch-throughs (not raw-source watches) requested by this run, its earlier attempts, or its hand-offs. */
export function editWatchIdsFor(ctx: Ctx, task: Task): string[] {
  const ids = runTaskIds(ctx, task);
  if (!ids.length) return [];
  const watches = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'listen_check' AND state = 'done'
      AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))`,
    [task.projectId, JSON.stringify(ids)],
    // Unary `+` keeps NO_ANALYZE SQLite from picking `tasks_state` across all `done` tasks across all projects just to avoid sorting by `created_at`, steering it to `tasks_project_state (project_id=? AND state=?)` now and `tasks_by_checks_task` once added.
    "+created_at ASC, rowid ASC",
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

/** The changes the request's run saved, its hand-offs' included. */
function runChanges(ctx: Ctx, task: Task) {
  const ids = runTaskIds(ctx, task);
  return ctx.repos.changes.select(`project_id = ? AND json_extract(json, '$.taskId') IN (SELECT value FROM json_each(?))`, [task.projectId, JSON.stringify(ids)]);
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

/** Shots on screen for less than this between two others are included in a requested review: about nine frames. */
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
 * for a requested review even when `dialogue_check_repeats` never ran.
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
  marked?: TimeRange[],
): ClosingLeftover[] {
  const items = closingEvidence(ctx, task, project, head, scope);
  return marked ? inPictureScope(items, marked.map(roundedRange)) : items;
}

/** A marked range excludes its out point. An adjacent report must not turn into
 * a zero-length observation outside the requested passage. */
function inPictureScope<T extends { start: number; end?: number }>(items: T[], scope: TimeRange[]): T[] {
  return items.flatMap(item => scope.flatMap(range => {
    const start = Math.max(item.start, range.start), end = Math.min(item.end ?? item.start, range.end);
    const point = (item.end ?? item.start) === item.start;
    if (point ? item.start < range.start || item.start >= range.end : start >= end) return [];
    return [{ ...item, start, ...(item.end !== undefined && { end }) }];
  }));
}

function closingEvidence(ctx: Ctx, task: Task, project: Project, head: Timeline, scope: readonly TimeRange[]): ClosingLeftover[] {
  const less = ctx.settings().checkIn === "less";
  // What the pass kept is its decision: the review reads it as evidence, and Scarlet sends nothing on for it by itself.
  const fromAudit = closingLeftOn(ctx, task, head, project.settings.fps);
  const byTime = (a: ClosingLeftover, b: ClosingLeftover) => a.start - b.start;
  if (less) {
    // A framing hint can overlap an actual flash. Measure flashes independently and keep the stable id so
    // a close watch can clear the same occurrence. Reserve room for these and for direct sound evidence.
    const audit = fromAudit.filter(l => scope.some(r => l.start <= r.end && l.end >= r.start));
    const flashes = briefPictureLeftovers(ctx, task, project, head, scope, []);
    const direct = [...audit.filter(l => l.kind === "join" || l.kind === "readBack" || l.kind === "slip"), ...flashes.direct].sort(byTime);
    // Include the remaining observations after reserving room for direct evidence.
    const prioritized = new Map(direct.map(l => [l.id, l]));
    for (const hint of [...flashes.leads, ...audit].sort(byTime)) {
      if (!prioritized.has(hint.id)) prioritized.set(hint.id, hint);
    }
    return [...prioritized.values()].slice(0, CLOSING_LEFTOVERS_MOST).sort(byTime);
  }
  const inScope = (t: number) => scope.some(r => r.start <= t && t <= r.end);
  const auditItems = fromAudit.filter(l => inScope(l.start) || inScope(l.end));
  const { direct: briefItems } = briefPictureLeftovers(ctx, task, project, head, scope, fromAudit);
  if (!briefItems.length) return auditItems;
  // Use the measured graphic names and gap in place of the closing check's generic brief-picture note.
  const measuredIds = new Set(briefItems.map(l => l.id));
  return [...auditItems.filter(l => !measuredIds.has(l.id)), ...briefItems].sort(byTime).slice(0, CLOSING_LEFTOVERS_MOST);
}

function roundedRange(range: { start: number; end: number }) {
  return { start: seconds(range.start), end: seconds(range.end) };
}

/** Pre-warm cached picture-cut readings for a final review task before building its prompt. */
export async function warmWatchReviewChecks(ctx: Ctx, check: Task, waitMs = 4000): Promise<void> {
  if (check.kind !== "watch_review_check" || !check.context.finalReview || !check.context.version) return;
  try {
    const task = request(ctx, check);
    const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
    const head = resolveTimeline(ctx, project, check.context.version);
    // A primary recording with graphics has no secondary video to scan.
    if (!timelineCutCandidates(project, head).length) return;
    if (ctx.shutdown.aborted) return;
    const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
    const scope = reviewScope(head, root, reviewTimelines(ctx, task.projectId, head));
    await warmTimelinePictureCuts(ctx, project, head, { waitMs, scope });
  } catch { /* Non-fatal: final review still proceeds with any cached cuts. */ }
}

function reviewWarning(ctx: Ctx, task: Task, role: "task" | "vision", text: string) {
  if (ctx.repos.taskEvents.list(task.id, "conversation").some(e => e.data?.warning === "model_unavailable" && e.text === text)) return;
  const event = ctx.repos.taskEvents.append({
    id: newId("evt"), taskId: task.id, at: now(), type: "log", text,
    data: { kind: "editor_progress", warning: "model_unavailable", role },
  });
  ctx.bus.publish({ type: "task.event", projectId: task.projectId, taskId: task.id, event });
}

/** A review is a read-only answer to one active request on one saved version. Never apply its output. */
export function requestReview(ctx: Ctx, task: Task, version: string, question: string) {
  if (!isProjectEditTask(task) || task.context.evidenceOnly || task.pendingHandOffs || task.agent === "api" ||
      (task.state !== "running" && task.state !== "claimed")) {
    throw badRequest("invalid_review_request", "Only an active editing request can ask for a review.");
  }
  const project = resolveBranchHeader(ctx, task.projectId, task.context.branch, task.context.branchId);
  if (!project.head || version !== project.head) throw conflict("review_version", "Choose the current saved version to review.");
  const previous = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'watch_review_check' AND json_extract(json, '$.context.checksTaskId') = ?
      AND json_extract(json, '$.context.version') = ? AND state NOT IN ('failed', 'cancelled')`, [task.projectId, task.id, version]);
  const reviewAnswerId = latestAnswerId(ctx, task);
  const same = previous.find(t => t.context.reviewAnswerId === reviewAnswerId && t.instruction === question && (t.state !== "done" || t.summary?.trim()));
  if (same) return same;
  const changes = runChanges(ctx, task).filter(c => c.state === "approved");
  const instructionChanges = changes.filter(c => c.cutReasons?.some(cut => cut.kind === "coaching")).map(c => c.id);
  const head = resolveTimeline(ctx, project, version);
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  const pictures = hasPictureReview(ctx.repos.projects.withMedia(project), head, root, changes, reviewTimelines(ctx, task.projectId, head));
  const by = reviewerFor(ctx, task);
  const automaticLead = by.agent === task.agent && by.model === task.model;
  // If Vision was expected for the requested review but couldn't run because the chosen Vision model or provider is signed out,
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
    instruction: question,
    context: {
      checksTaskId: task.id, watchCheckIds: editWatchIdsFor(ctx, task), instructionChanges, reviewAnswerId,
      finalReview: true, ...(pictures && { pictureReview: true }),
      branch: project.branch,
      branchId: project.branchId,
      version: project.head,
    },
    createdBy: { type: "scarlet", name: "Scarlet" },
  });
  return check;
}

/** Why a review waiting to start never will: the model it was made for has signed out or gone since. */
function reviewerUnavailable(ctx: Ctx, task: Task, check: Task): string | undefined {
  if (!noHostCanRun(ctx, check)) return;
  const report = inspectSelectedModels({
    hosts: hostsWithOnline(ctx),
    main: { agent: check.agent, ...(check.model && { model: check.model }) },
    settings: ctx.settings(),
    computerName: computerNameForModelStatus(ctx, task.context.fromLinkedComputer),
  });
  const vision = [...report.explicitHelperIssues, ...report.autoHelperWarnings].find(i => i.role === "vision" && i.agent === check.agent);
  return (vision ?? report.mainIssue)?.message;
}

export async function independentReview(ctx: Ctx, task: Task, ask: { version: string; question: string } | { reviewId: string },
  waitMs: number, signal: AbortSignal) {
  const check = "reviewId" in ask ? ctx.repos.tasks.get(ask.reviewId) : requestReview(ctx, task, ask.version, ask.question);
  if (!check || check.kind !== "watch_review_check" || check.projectId !== task.projectId ||
      check.context.checksTaskId !== task.id || !check.context.version) {
    throw badRequest("unknown_review", "Choose a review from this request.");
  }
  const version = check.context.version, reviewId = check.id, deadline = Date.now() + waitMs;
  for (;;) {
    const current = ctx.repos.tasks.get(reviewId);
    // First, however the review ended: it is the engine that stops one here, not the editor.
    const head = resolveBranchHeader(ctx, task.projectId, check.context.branch, check.context.branchId).head;
    if (head !== version) {
      if (current) cancelTask(ctx, current);
      return { state: "stale" as const, reviewId, version, head };
    }
    if (check.context.reviewAnswerId !== latestAnswerId(ctx, task)) {
      return { state: "failed" as const, reviewId, version, error: "The editor answered after this review was requested. Ask again with their latest instructions." };
    }
    if (!current || current.state === "failed" || current.state === "cancelled")
      return { state: "failed" as const, reviewId, version, error: current?.error || (current?.state === "cancelled" ? "The editor skipped this review. Finish up without waiting for it." : "Review stopped.") };
    if (current.state === "done") {
      if (!current.summary?.trim()) return { state: "failed" as const, reviewId, version, error: "The reviewer returned no answer." };
      return { state: "done" as const, reviewId, version, answer: current.summary, playback: confirmedPlayback(ctx, check, version) };
    }
    const error = current.state === "queued" && reviewerUnavailable(ctx, task, current);
    if (error) {
      reviewWarning(ctx, task, "vision", error);
      cancelTask(ctx, { ...current, error });
      return { state: "failed" as const, reviewId, version, error };
    }
    if (signal.aborted || Date.now() >= deadline) return { state: "working" as const, reviewId, version };
    await waitFor(ctx.bus, "ws", Math.min(500, deadline - Date.now()), e => e.type === "task.updated" && e.task.id === reviewId, signal);
  }
}

/** The editing request that owns this read-only check. */
export function request(ctx: Ctx, check: Task) {
  const task = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!task || task.projectId !== check.projectId || !isProjectEditTask(task)) {
    throw new Error("Missing review request");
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
  const changes = runChanges(ctx, task);
  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  const scope = reviewScope(head, root, reviewTimelines(ctx, task.projectId, head));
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
  const changes = final ? runChanges(ctx, task) : [];
  const made = new Set(changes.map(c => c.id));
  const reviewed = reviewScope(head, root, read);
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
  const savedShots = final ? savedShotStretches(ctx, head, project.settings).filter(s => reviewed.some(r => r.start < s.end && s.start < r.end))
    .map(s => ({ ...s, start: seconds(s.start), end: seconds(s.end) })) : [];
  const offStyle = final ? askedOffStyle(ctx, task, new Set(styles.flatMap(g => [...g.graphics, ...(g.shots ?? []).flatMap(shot => shot.designs ?? [])].map(gr => gr.id)))) : [];
  return {
    asked: root.context.asked ?? requestText(root),
    question: check.instruction,
    ...(check.context.instructionChanges?.length && { spokenNotes: instructionCheckContext(ctx, check).cues }),
    ...(final && { answers: requestAnswers(ctx, task) }),
    version: head.version,
    duration: seconds(duration),
    watches,
    appliedEdits,
    todos: head.markers.filter(m => m.kind === "todo").map(({ id, time, text, resolved }) => ({ id, time: seconds(time), text, resolved })),
    ...(final && {
      final: {
        scope: reviewed.map(roundedRange),
        joins: [...new Set(versionJoins(head).filter(j => inScope(j.at)).map(j => seconds(j.at)))].sort((a, b) => a - b),
        madeByRequest: [...new Set(appliedEdits.filter(e => made.has(e.changeId)).map(e => e.changeId))],
        closingCheckLeft: combinedClosingLeft(ctx, task, project, head, reviewed, reviewed),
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
