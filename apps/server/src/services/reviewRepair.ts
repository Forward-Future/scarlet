import { cutText, mapSpotAcrossTimelines, namedTimelineEdits, requestText, reviewRepairRanges, selectedRange, type SpotRangeMapper, type Task } from "@scarlet/shared";
import { appliedReviewChange, diffTimelines, mergeRanges, sameJson, type Change, type Timeline, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError } from "../errors.js";
import { assertSelectedModelsAvailable } from "./modelValidation.js";
import { requestAnswers, runRoot } from "./runAttempts.js";
import { savedShotStretches } from "./styleGuides.js";
import { createTask, FINISHED_TASK, PROJECT_EDIT_KINDS, saveTask } from "./tasks.js";
import { now } from "../db.js";
import { readLayers, type LayerReading, type LibraryMedia } from "./playedLayers.js";
import { editMade, leftIn, outsideRepair, reportedPictures, stillPlays, throughLaterChanges, throughOwnSaves, withoutDecided, type Decided, type Reach } from "./repairReach.js";

export { REVIEW_HANDLE } from "@scarlet/shared";

type ReviewRepair = NonNullable<Task["context"]["reviewRepair"]>;
export type Repairs = ReviewRepair["findings"];

export const library = (ctx: Ctx, projectId: string): LibraryMedia => new Map(ctx.repos.projects.listMedia(projectId).map(m => [m.id, m]));
const frameRate = (ctx: Ctx, projectId: string) => ctx.repos.projects.header(projectId)?.settings.fps ?? 30;

/** A repair may replace a reported picture over its whole length, so a request about any part of one takes turns with it. */
function picturesIn(ctx: Ctx, projectId: string, repair: Pick<ReviewRepair, "version" | "pictureScope" | "findings">): TimeRange[] {
  const reviewed = ctx.repos.versions.get(projectId, repair.version)?.timeline;
  if (!reviewed) return [];
  const media = library(ctx, projectId), layers = readLayers(reviewed, media), fps = frameRate(ctx, projectId);
  return mergeRanges(reportedPictures(layers, reachOf(repair, layers, fps), media, fps).map(p => p.range));
}

/** The checks of a repaired request still reading the version it repairs: what they find is that repair's too. It waits
 * for one at work, never for one no computer has taken up, and for none once a request of the editor's waits its turn. */
export function checksAtWork(ctx: Ctx, { projectId, context: { reviewRepair: repair } }: Task): Task[] {
  if (!repair?.reviewedTaskId || ctx.repos.tasks.count(`project_id = ? AND state = 'queued' AND kind IN ${PROJECT_EDIT_KINDS}
    AND json_extract(json, '$.createdBy.type') = 'human'`, [projectId])) return [];
  return ctx.repos.tasks.select(`project_id = ? AND kind IN ('layout_check', 'instruction_check', 'watch_review_check') AND state IN ('claimed', 'running')
    AND json_extract(json, '$.context.checksTaskId') = ? AND json_extract(json, '$.context.version') = ?`, [projectId, repair.reviewedTaskId, repair.version]);
}

/** The repairs of a request, and those of them still under way. */
export const repairsOf = (ctx: Ctx, { id, projectId }: Pick<Task, "id" | "projectId">) =>
  ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.context.reviewRepair.reviewedTaskId') = ?", [projectId, id]);
export const repairsUnderWay = (ctx: Ctx, request: Pick<Task, "id" | "projectId">) => repairsOf(ctx, request).filter(t => !FINISHED_TASK.has(t.state));

/** The version to read again for a check that gave no answer: the one it read while a repair is at work on it, never one half repaired. */
export const readAgainOn = (ctx: Ctx, request: Task, read?: string) => repairsUnderWay(ctx, request).length ? read : undefined;

/** A repair that ended its turn, with what was found meanwhile now its own to put right. */
export function takeMore(ctx: Ctx, task: Task): Task {
  const { more, ...repair } = task.context.reviewRepair ?? {} as ReviewRepair;
  if (!more) return task;
  const next = { ...repair, findings: [...repair.findings, ...more], untold: more.length };
  return { ...task, context: { ...task.context, reviewRepair: { ...next, pictures: picturesIn(ctx, task.projectId, next) } } };
}

/** Findings describe what played, not the exact frames to remove. Let one editing run inspect them together and
 * use the same tools, model and review settings as the request. It takes a normal turn in the project's queue. */
export function queueRepairs(ctx: Ctx, task: Task, check: Task, findings: Repairs, pictureScope?: TimeRange[]) {
  const version = check.context.version;
  if (!version || !findings.length || task.createdBy.type !== "human" || task.agent === "api") return;
  // The layouts, the spoken directions and the watch-through are checked side by side, on one version. What they find
  // goes to one repair: into its brief while it waits to start, and to a run already at work once it ends its turn.
  const existing = ctx.repos.tasks.select(`project_id = ? AND kind = 'edit'
    AND json_extract(json, '$.context.reviewRepair.version') = ? AND json_extract(json, '$.context.reviewRepair.reviewId')
      IN (SELECT id FROM tasks WHERE project_id = ? AND json_extract(json, '$.context.checksTaskId') = ?)`,
    [task.projectId, version, task.projectId, task.id]);
  if (existing.some(t => t.context.reviewRepair?.reviewId === check.id)) return;
  const findingKey = (f: Repairs[number]) => JSON.stringify([f.start, f.end, f.changeId, f.spot, f.check]);
  const seen = new Set(existing.flatMap(({ context: { reviewRepair: r } }) => [...r!.findings, ...r!.more ?? []]).map(findingKey));
  findings = findings.filter(f => {
    const key = findingKey(f);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!findings.length) return;
  const reviewed = ctx.repos.versions.get(task.projectId, version)?.timeline, shots = reviewed ? savedShotStretches(ctx, reviewed) : [];
  findings = findings.map(f => {
    // One that only meets a shot, ending where it starts, is about the picture before it.
    const end = f.end ?? f.start, shot = shots.find(s => end - f.start > 0.1 ? Math.min(s.end, end) - Math.max(s.start, f.start) > 0.05 : s.start - 0.001 <= f.start && f.start < s.end);
    return shot ? { ...f, savedShot: shot.name } : f;
  });
  // A spoken direction and a marked visual review can have different permission to remove footage.
  const underWay = existing.find(t => !FINISHED_TASK.has(t.state) && sameJson(t.context.reviewRepair?.pictureScope, pictureScope));
  if (underWay) {
    const { context } = underWay, known = context.reviewRepair!, waiting = underWay.state === "queued" && !underWay.startedAt && !underWay.resumeRootId;
    // Whichever check finished first, it answers to the one that looks at its pictures again.
    const reviewId = check.context.pictureReview ? check.id : known.reviewId;
    if (!waiting) saveTask(ctx, { ...underWay, context: { ...context, reviewRepair: { ...known, reviewId, more: [...known.more ?? [], ...findings] } } });
    else {
      const repair = { ...known, reviewId, findings: [...known.findings, ...findings], ...(check.context.pictureReview && { reviewWorkedMs: check.workedMs }) };
      saveTask(ctx, { ...underWay, context: { ...context, reviewRepair: { ...repair, pictures: picturesIn(ctx, task.projectId, repair) } } });
    }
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
        version, pictureScope, pictures: picturesIn(ctx, task.projectId, { version, pictureScope, findings }),
        completedWork: completed ? cutText(completed, 800) : undefined,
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
      !check || (check.kind !== "instruction_check" && check.kind !== "layout_check" && !(check.kind === "watch_review_check" && check.context.finalReview)) || check.state !== "done" ||
      check.projectId !== task.projectId || check.context.version !== repair.version ||
      check.context.branchId !== task.context.branchId || check.context.branch !== task.context.branch ||
      !parent || parent.projectId !== task.projectId || parent.state !== "done" || parent.retryTaskId ||
      parent.createdBy.type !== "human" || (parent.context.threadId ?? parent.id) !== task.context.threadId ||
      (parent.context.reviewAllCuts && !task.context.reviewAllCuts)) {
    throw conflict("stale_review", "This review no longer belongs to the current request.");
  }
  return true;
}

/** The passages round what the review found, on the version it read. Their edges go out to whole frames, except where a
 * mark ends: nothing past it was asked for. */
function reachOf(repair: Pick<ReviewRepair, "pictureScope" | "findings">, reviewed: LayerReading, fps: number, settled: (f: Repairs[number]) => boolean = () => false): Reach {
  const marks = repair.pictureScope, findings = repair.findings.filter(f => !settled(f));
  const marked = (t: number) => marks?.some(m => m.start === t || m.end === t);
  return {
    open: mergeRanges(reviewRepairRanges({ ...repair, findings }, reviewed.duration).filter(r => r.end > r.start).map(({ start, end }) => ({
      start: marked(start) ? start : Math.floor(start * fps + 1e-6) / fps, end: marked(end) ? end : Math.min(reviewed.duration, Math.ceil(end * fps - 1e-6) / fps) }))),
    moments: findings.map(f => ({ start: Math.min(f.start, reviewed.duration - 1 / fps), end: Math.max(f.end ?? 0, f.start + 1 / fps) }))
      .filter(m => !marks || marks.some(r => m.start < r.end && r.start < m.end)),
    marks, closed: repair.findings.filter(settled).map(f => ({ start: f.start, end: f.end ?? f.start + 1 / fps, by: "editor" })), taken: [],
  };
}

/** The versions between the one the review read and this one, oldest first: a row of them saved by this repair, its
 * earlier attempts included, or by anything else reads as one. An earlier repair of the same review counts as this one:
 * it ended before another check had answered, and what that check found where it worked is still to be put right. */
function savesSince(ctx: Ctx, task: Task, reviewed: string, before: Timeline): { timeline: Timeline; own: boolean }[] {
  const later = [{ timeline: before, own: false }];
  const links = new Map(ctx.repos.versions.links(task.projectId).map(l => [l.version, l]));
  const saves: { version: string; own: boolean }[] = [];
  for (let at = before.version; at !== reviewed;) {
    const link = links.get(at);
    if (!link) return later;
    links.delete(at);
    const by = link.changeId ? ctx.repos.changes.get(link.changeId)?.taskId : undefined;
    const maker = by === task.id ? task : by ? ctx.repos.tasks.get(by) : undefined;
    const other = maker?.context.reviewRepair, mine = task.context.reviewRepair;
    const own = !!maker && (runRoot(maker) === runRoot(task) || (!!other && other.version === mine?.version && other.reviewedTaskId === mine.reviewedTaskId));
    if (saves.at(-1)?.own !== own) saves.push({ version: at, own });
    at = link.parent ?? "";
  }
  const read = saves.reverse().map(({ version, own }) => ({ own, timeline: version === before.version ? before : ctx.repos.versions.get(task.projectId, version)?.timeline }));
  return read.every((save): save is { timeline: Timeline; own: boolean } => !!save.timeline) ? read : later;
}

type Keep = NonNullable<Change["kept"]>[number];

/** One thing the editor decided by hand: about the edit at `spot` of a change, about what a change of their own did over
 * `range`, or to leave in footage a pass would have cut. */
interface Decision { what: string; change: Change; spot?: number; shown?: Keep["place"]; range?: TimeRange; leftIn?: { version: string; range: TimeRange } }

const worked = new WeakMap<Ctx, Map<string, unknown>>();

/** Worked out from saved versions, which never change, and kept for the repair's next save: a long video has hundreds of these. */
function once<T>(ctx: Ctx, key: readonly unknown[], work: () => T): T {
  const known = worked.get(ctx) ?? new Map<string, unknown>(), name = JSON.stringify(key);
  worked.set(ctx, known);
  if (known.has(name)) return known.get(name) as T;
  const found = work();
  if (known.size >= 5000) known.clear();
  if (found !== undefined) known.set(name, found);
  return found;
}

/** Where a change of the editor's own changed the video. Footage they put back used to be saved as no change when it
 * joined up with the shots beside it, though it always made the video longer. A rejection lists where that plays, and a
 * cut whose start they dragged the join right after it. Anything else is compared again. */
function changedByHand(ctx: Ctx, { projectId, ranges, appliedOnto: from, appliedVersion: to, rejects, timelineEdits }: Change): TimeRange[] {
  if (ranges.length || !from || !to) return ranges;
  const fps = frameRate(ctx, projectId), [was = 0, is = 0] = [from, to].map(version => ctx.repos.versions.duration(projectId, version)), longer = is - was;
  if (longer < 0.001) return [];
  const listed = (timelineEdits ?? []).map(({ range: { start, end } }) => ({ start: rejects ? start : start - longer, end })).filter(r => r.end > r.start);
  // A single frame a drag put back can also be after the join.
  if ((rejects || longer > 1.5 / fps) && Math.abs(listed.reduce((sum, r) => sum + r.end - r.start, 0) - longer) < 0.001) return listed;
  return once(ctx, [projectId, from, to, fps], () => {
    const [before, after] = [from, to].map(version => ctx.repos.versions.get(projectId, version)?.timeline);
    return before && after && diffTimelines(before, after, fps).ranges;
  }) ?? [];
}

/** What the editor decided by hand in the changes that count: the edits they kept, what they rejected, adjusted or undid
 * themself, and their answers on a pass's cuts. What a tool decided for them decides nothing here. */
function decidedByHand(ctx: Ctx, projectId: string, counts: (change: Change) => boolean): Decision[] {
  const changes = ctx.repos.changes.select(`project_id = ? AND (json_extract(json, '$.kept') IS NOT NULL OR
    json_extract(json, '$.cutChoices') IS NOT NULL OR (json_extract(json, '$.author.type') = 'human' AND json_extract(json, '$.taskId') IS NULL))`, [projectId]);
  return changes.flatMap((change): Decision[] => {
    if (change.state !== "approved" || !counts(change)) return [];
    if (change.author.type === "human" && !change.taskId) return changedByHand(ctx, change).map(range => ({ what: "the editor’s own change", change, range }));
    // A pass times its cuts on the version it cut. For a first cut that is the one that plays all the footage.
    const version = change.firstCut ? change.appliedReview?.originalVersion : change.fromVersion;
    return [
      ...(change.kept ?? []).filter(k => !k.automatic).map(({ spot, place }) => ({ what: "an edit the editor kept", change, spot, shown: place })),
      ...(change.cutChoices ?? []).filter(c => !c.automatic).flatMap(({ index, choice, start, end }): Decision[] => {
        if (choice === "keep") return version ? [{ what: "footage the editor left in", change, leftIn: { version, range: { start, end } } }] : [];
        const spot = change.appliedReview?.joins.findIndex(({ reviewIndex, removed }) =>
          reviewIndex === undefined ? removed.start === start && removed.end === end : reviewIndex === index) ?? -1;
        return spot < 0 ? [] : [{ what: "a cut the editor approved", change, spot }];
      }),
    ];
  });
}

/** A finding on an edit the editor decided by hand is theirs to answer. */
export function settledByEditor(ctx: Ctx, projectId: string, findings: Pick<Repairs[number], "changeId" | "spot">[]) {
  const named = new Set(findings.flatMap(f => f.changeId ?? []));
  const decided = named.size ? decidedByHand(ctx, projectId, change => named.has(change.id)) : [];
  return (f: Pick<Repairs[number], "changeId" | "spot">) => decided.some(d => d.change.id === f.changeId && (d.range || d.spot === f.spot));
}

/** The versions either side of what the editor decided, and where it is on the second. */
function placeOf({ change, spot = 0, shown, range: own, leftIn }: Decision, follow: SpotRangeMapper):
  { from?: string; to: string; uncut?: string; range: TimeRange; cut?: boolean } | null | undefined {
  if (leftIn) return { to: leftIn.version, range: leftIn.range };
  const named = own ? undefined : namedTimelineEdits(change), applied = named ? change : appliedReviewChange(change);
  const cutsOnly = !named && change.firstCut && !change.ops?.length && change.leftOut?.joins.length;
  const listed = own ?? (named?.map(e => e.range) ?? (cutsOnly ? [] : applied.ranges))[spot];
  // A cut Scarlet named no edit for comes after the edits it named, so only the Keep says where it was.
  const range = listed ?? (shown && follow(shown.range, shown.version, applied.toVersion));
  return range && { from: applied.fromVersion, to: applied.toVersion, uncut: change.leftOut?.version, range, cut: !listed };
}

/** A version and those it was made from. */
function lineOf(ctx: Ctx, projectId: string, version: string) {
  const parents = new Map(ctx.repos.versions.links(projectId).map(l => [l.version, l.parent]));
  const line = new Set<string>();
  for (let at: string | null | undefined = version; at && !line.has(at); at = parents.get(at)) line.add(at);
  return line;
}

/** What the editor decided by hand that a repair could touch. That leaves out what a later request changed again, what
 * they decided in another mix, and what goes over most of the video, such as its colour: that says nothing about one
 * passage. */
function decidedNear(ctx: Ctx, projectId: string, base: LayerReading, written: LayerReading, reach: Reach, media: LibraryMedia, fps: number): Decided[] {
  const versions = new Map([base, written].map(reading => [reading.timeline.version, reading]));
  const read = (version: string) => {
    const timeline = versions.has(version) ? undefined : ctx.repos.versions.get(projectId, version)?.timeline;
    if (timeline) versions.set(version, readLayers(timeline, media));
    return versions.get(version);
  };
  const follow = mapSpotAcrossTimelines(version => read(version)?.timeline, fps);
  const passages = [...reach.open, ...reportedPictures(base, reach, media, fps).map(p => p.range)];
  const near = (r: TimeRange) => passages.some(p => r.start <= p.end && p.start <= r.end);
  const line = lineOf(ctx, projectId, written.timeline.version);
  return decidedByHand(ctx, projectId, change => line.has(change.appliedVersion ?? change.toVersion)).flatMap(decision => {
    const { what, shown } = decision, place = placeOf(decision, follow);
    if (!place) return [];
    // Where it is on the version the repair is measured from. A later save reads only what is near a passage again.
    const found = once(ctx, [projectId, place.to, base.timeline.version, place.range.start, place.range.end, fps], () => {
      const on = read(place.to);
      return on && place.range.end - place.range.start <= on.duration / 2 && { there: follow(place.range, place.to, base.timeline.version) };
    });
    const on = found && (!found.there || near(found.there)) && read(place.to);
    if (!on) return [];
    let made = leftIn(on, place.range);
    if (place.from) {
      const from = read(place.from), uncut = place.uncut ? read(place.uncut) : undefined, seen = shown && read(shown.version);
      if (!from) return [];
      made = editMade(from, on, place.range, media, fps, { uncut, cut: place.cut, byHand: !!decision.range });
      // An edit saved again before they kept it is as it stood then.
      if (seen && !stillPlays(made, seen, fps))
        made = editMade(from, seen, shown.range, media, fps, { uncut, cut: !made.layers.size && !made.gone.length });
    }
    const at = ({ timeline }: LayerReading) => follow(made.range, made.on.timeline.version, timeline.version) ?? undefined;
    return stillPlays(made, written, fps) ? [{ what, made, onBase: at(base), range: at(written) }] : [];
  });
}

/** Keep a repair to what the review reported, on the exact version its save was written on. That version may be behind
 * the video by now: the save is then replayed onto it, or not applied where the two meet, as anyone's is. */
export function guardReviewRepair(ctx: Ctx, task: Task, before: Timeline, after: Timeline, ops?: readonly TimelineOp[]) {
  const repair = task.context.reviewRepair;
  if (!repair) return;
  const { projectId } = task;
  const reviewed = before.version === repair.version ? before : ctx.repos.versions.get(projectId, repair.version)?.timeline;
  if (!reviewed) throw conflict("stale_review", "The reviewed edit is no longer available.");
  const fps = frameRate(ctx, projectId), media = library(ctx, projectId);
  const written = readLayers(before, media);
  let base = reviewed === before ? written : readLayers(reviewed, media);
  let reach = reachOf(repair, base, fps, settledByEditor(ctx, projectId, repair.findings));
  const saves = reviewed === before ? [] : savesSince(ctx, task, repair.version, before);
  for (const [i, { timeline, own }] of saves.entries()) {
    if (own && i === saves.length - 1) break;
    const next = timeline === before ? written : readLayers(timeline, media);
    reach = own ? throughOwnSaves(base, next, reach, media, fps) : throughLaterChanges(base, next, reach, media, fps);
    base = next;
  }
  const decided = decidedNear(ctx, projectId, base, written, reach, media, fps);
  const outside = outsideRepair({ base, reach: withoutDecided(reach, decided), before: written, after: readLayers(after, media), decided, ops }, media, fps);
  if (outside) throw badRequest("cut_scope", outside);
}
