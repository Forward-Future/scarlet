/** Project edit queue ordering, admission policy, and wait-reason computation. */
import { ownWords } from "./replyQuote.js";
import { isAsideTask, type Task } from "./tasks.js";
import { makeTimeMap, type Change, type TimeRange, type Timeline } from "@scarlet/timeline";

export const IN_PROGRESS_STATES = new Set<string>(["claimed", "running", "waiting_for_user"]);
export const PENDING_STATES = new Set<string>(["queued", ...IN_PROGRESS_STATES]);

/** Timeline buffer (in seconds) around a targeted spot/range within which concurrent edits may collide. */
export const SPOT_CONFLICT_MARGIN_S = 5;

export type QueueTask = Pick<Task, "id" | "projectId" | "kind" | "state" | "createdAt" | "resumeRootId" | "queueSequence" | "heldAfterFailures" | "startsBeforeCalls" | "resumesAfterProjectStop"> & {
  instruction?: string;
  changeIds?: readonly string[];
  context: Pick<Task["context"], "branch" | "changeId" | "threadId" | "cutIndex" | "editIndex" | "time" | "end" | "version" | "mediaId" | "markedRange" | "dialogueOperation" | "dialogueRange" | "message" | "layers" | "reviewRepair">;
};

type EditLineage = Pick<Change, "id" | "timelineEdits"> & {
  ranges?: readonly TimeRange[];
  toVersion?: string;
  cutReasons?: { readonly length: number };
};

/**
 * What the queue reads of a change: whether it is a pass waiting on the editor, and which run and thread made it.
 * Only how many cut reasons a pass has matters, so the engine can read the count instead of every reason.
 */
export type QueueChange = Pick<Change, "id" | "projectId" | "taskId" | "threadId" | "state" | "intent"> & {
  cutReasons?: { readonly length: number };
};

export type QueueWait =
  | { kind: "question"; task: Task }
  | { kind: "run"; task: Task }
  | { kind: "ahead"; count: number }
  | { kind: "review"; change: Change };

/**
 * Why two requests take turns: they're about the same cut or edit, one follows on from the other in the same
 * conversation, they're about spots close together on the timeline, or one of them is about the whole video.
 */
export type TurnReason = "same-edit" | "same-thread" | "nearby" | "whole-video" | "review-overlap" | "review-unknown";

/**
 * The request a queued one is held behind, and why: the run Scarlet is on that it takes turns with (`running`), else
 * the earlier request in line it takes turns with. Undefined when no other request holds it, waiting on the editor
 * included; `queueWaits` says that.
 */
export type QueueHold = { task: Task; why: TurnReason; running: boolean };

/** A run that was interrupted carries on under a new task. Both are the same run. */
export function sameRun(a: Pick<QueueTask, "id" | "resumeRootId">, b: Pick<QueueTask, "id" | "resumeRootId"> | undefined): boolean {
  return !!b && (a.resumeRootId ?? a.id) === (b.resumeRootId ?? b.id);
}

/** True when `task` edits the project's video (not transcription or an aside task). */
export const editsVideo = (task: Pick<QueueTask, "kind">): boolean => task.kind !== "transcribe" && !isAsideTask(task);

/**
 * A dialogue pass whose staged cuts still need the editor. A request built on the edit before those cuts are
 * decided could block applying them, so new requests wait for it, except ones about the pass itself. A pass with one
 * cut sent back for revision is still open while that revision is queued or running: an earlier request let through
 * then would move the edit on, and the revision would be refused as out of date. Once the revision has run, its new
 * version is the pass that waits. The version it replaced stays marked as revising, and holds nothing.
 */
export function openDialogueReview(change: QueueChange, tasks: readonly QueueTask[]): boolean {
  if (change.intent !== "suggestion" || !change.cutReasons?.length) return false;
  return change.state === "ready"
    || (change.state === "revising" && tasks.some(t => t.projectId === change.projectId && PENDING_STATES.has(t.state) && t.context.changeId === change.id));
}

/** A reply in the pass's thread or a revision of it works on the pass, so the pass doesn't hold it back. */
export function aboutChange(task: QueueTask, change: Pick<QueueChange, "id" | "threadId">): boolean {
  return (task.context.threadId ?? task.id) === change.threadId || task.context.changeId === change.id;
}

/** The dialogue passes waiting on the editor on a request's branch. */
function reviewIndex<C extends QueueChange>(tasks: readonly QueueTask[], changes: readonly C[]) {
  const makers = new Map(tasks.map(task => [task.id, task]));
  const byBranch = new Map<string, C[]>();
  const key = (projectId: string, branch?: string) => JSON.stringify([projectId, branch ?? "main"]);
  for (const change of changes) {
    const maker = change.taskId ? makers.get(change.taskId) : undefined;
    if (!maker || !openDialogueReview(change, tasks)) continue;
    const branch = key(change.projectId, maker.context.branch);
    const reviews = byBranch.get(branch);
    if (reviews) reviews.push(change);
    else byBranch.set(branch, [change]);
  }
  return (task: QueueTask): readonly C[] => byBranch.get(key(task.projectId, task.context.branch)) ?? [];
}

/**
 * A pass a run is still making: the run saved it, and every earlier save it took the place of, as a pass does part by
 * part. A request about a call of a pass that already waited saves the pass again under its own run, in place of the
 * one another run staged. That pass waited on the editor before the request began and waits on them still.
 */
function stillMaking(pass: Change, run: Task, tasks: readonly Task[], changes: readonly Change[], hops = 0): boolean {
  if (!sameRun(run, tasks.find(t => t.id === pass.taskId))) return false;
  return hops > 50 || changes.every(c => c.replacedBy !== pass.id || !c.cutReasons?.length || stillMaking(c, run, tasks, changes, hops + 1));
}

/**
 * The one cut or edit a request is about, when it is about one, as a key two requests share exactly when they are about
 * the same thing. Undefined for a request about the whole video.
 *
 * - A call of a pass (`cutIndex`): `["call", thread, cutIndex]`. Every version of a pass is saved in the pass's thread,
 *   and a revision of one call saves the whole pass again under a new id, so the thread names the pass across its versions.
 * - An applied edit (`editIndex`), revised or undone from its card or from the list of the request that flagged it:
 *   `["edit", changeId, spot]` of the edit's first version. A revision is a new change whose edit `replaces` the one it
 *   revised, so with `changes` the chain is followed back to where the edit was first made; requests about it then name
 *   the same edit whichever version they were sent about, and whichever thread they were sent from.
 *
 * The engine and tray both use this lineage to decide which edits can run together.
 */
export function requestTargetKey(task: QueueTask, changes: readonly EditLineage[] = []): string | undefined {
  return targetKey(task, lineageOf(changes));
}

function targetKey(task: QueueTask, changeById: (id: string) => EditLineage | undefined): string | undefined {
  const { changeId, cutIndex, editIndex, threadId } = task.context;
  if (!changeId || (cutIndex === undefined && editIndex === undefined)) return undefined;
  if (cutIndex !== undefined) return JSON.stringify(["call", threadId ?? task.id, cutIndex]);
  const at = originalEditRef(changeId, editIndex!, changeById);
  return JSON.stringify(["edit", at.changeId, at.spot]);
}

/** An applied edit keeps its conversation and queue position across revisions. */
export function originalEditRef(changeId: string, spot: number, changeById: (id: string) => EditLineage | undefined) {
  let at = { changeId, spot };
  for (let hops = 0; hops < 50; hops++) {
    const back = changeById(at.changeId)?.timelineEdits?.[at.spot]?.replaces;
    if (!back) break;
    at = back;
  }
  return at;
}

const BROAD_DIALOGUE_CUT_RE =
  /(?:^|\s)\/(?:first-cut|rough-cut|cut-dialogue|trim-silences|tighten)|\b(?:first\s+cut|rough\s+cut|dialogue\s+(?:pass|cut|cleanup|edit)s?|cut(?:ting)?\s+(?:out\s+|down\s+)?(?:all\s+|the\s+|every\s+)?(?:repeats?|retakes?|silences?|pauses?|fillers?|mistakes?|stumbles?|dead\s+air|bad\s+takes?|dialogue|video)|remove\s+(?:all\s+|the\s+|every\s+)?(?:repeats?|retakes?|silences?|pauses?|fillers?|uhms?|ums?|dead\s+air|mistakes?)|tighten\s+(?:up\s+)?(?:the\s+)?(?:dialogue|pacing|pauses?|video|cut|edit)|trim\s+(?:out\s+)?(?:all\s+|the\s+)?(?:pauses?|silences?|dead\s+air|dialogue|video)|find\s+(?:all\s+|every\s+)?(?:fillers?|repeats?|retakes?|silences?|pauses?))\b/i;

function normalizeRange(start: number, end: number): TimeRange {
  return start <= end ? { start, end } : { start: end, end: start };
}

/**
 * The timeline spot or range a brand-new localized request points at (not a revision of an existing edit or call,
 * and not raw source-clip seconds). Used both to run non-conflicting spot edits in parallel and to highlight them in Working.
 */
export function taskSpotRange(task: Pick<QueueTask, "context">): TimeRange | undefined {
  const { changeId, cutIndex, editIndex, mediaId, markedRange, time, end } = task.context;
  if (changeId && (cutIndex !== undefined || editIndex !== undefined)) return undefined;
  if (mediaId) return undefined;
  if (markedRange && !markedRange.mediaId) return normalizeRange(markedRange.start, markedRange.end);
  if (time !== undefined) return normalizeRange(time, end ?? time);
  return undefined;
}

type TimedSpot = TimeRange & { version?: string };

export function locatedSpot(task: Pick<QueueTask, "context">): TimedSpot | undefined {
  const range = taskSpotRange(task);
  const marked = task.context.markedRange;
  return range && { ...range, version: (marked && !marked.mediaId ? marked.version : undefined) ?? task.context.version };
}

/** The places a request about one cut or edit can change: the edit's own time, and a stretch marked with it, wherever that is. */
function targetPlaces(task: QueueTask, changeById: (id: string) => EditLineage | undefined): TimedSpot[] {
  const { changeId, editIndex, mediaId, markedRange, time, end, version } = task.context;
  if (mediaId) return [];
  const places: TimedSpot[] = [];
  if (markedRange && !markedRange.mediaId) places.push({ ...normalizeRange(markedRange.start, markedRange.end), version: markedRange.version ?? version });
  const change = changeId && editIndex !== undefined ? changeById(changeId) : undefined;
  const range = change?.timelineEdits?.[editIndex!]?.range;
  if (range) places.push({ ...normalizeRange(range.start, range.end), version: change!.toVersion });
  else if (time !== undefined) places.push({ ...normalizeRange(time, end ?? time), version });
  return places;
}

/** A later part of a pass numbers its cuts again, so two notes sent about different saves of it are matched by the footage they name. */
function sameCallRenumbered(a: QueueTask, b: QueueTask, mapSpot?: SpotRangeMapper): boolean {
  if (a.context.cutIndex === undefined || b.context.cutIndex === undefined || a.context.changeId === b.context.changeId
    || threadOfRequest(a) !== threadOfRequest(b)) return false;
  const [x, y] = [a, b].map(({ context: { time, end, version } }) => time === undefined ? undefined : { ...normalizeRange(time, end ?? time), version });
  return !!x && !!y && !!rangesConflict(x, y, 0, mapSpot);
}

export type SpotRangeMapper = (range: TimeRange, fromVersion: string, toVersion: string) => TimeRange | null | undefined;

/** Project a timeline spot/range from one saved cut onto another through surviving footage. */
export function mapSpotAcrossTimelines(
  readTimeline: (version: string) => Timeline | undefined,
  fps = 30,
): SpotRangeMapper {
  const maps = new Map<string, ReturnType<typeof makeTimeMap> | null>();
  return (range, fromVersion, toVersion) => {
    if (fromVersion === toVersion) return normalizeRange(range.start, range.end);
    const key = `${fromVersion}\0${toVersion}`;
    let map = maps.get(key);
    if (map === undefined) {
      const from = readTimeline(fromVersion), to = readTimeline(toVersion);
      map = from && to ? makeTimeMap(from, to, fps) : null;
      maps.set(key, map);
    }
    if (!map) return undefined;
    const start = map(range.start, "right") ?? map(range.start, "left");
    const end = range.start === range.end ? start : map(range.end, "left") ?? map(range.end, "right");
    if (start === null || end === null || start > end) return null;
    return { start, end };
  };
}

function overlap(a: TimeRange, b: TimeRange, margin: number): boolean {
  return a.start <= b.end + margin && b.start <= a.end + margin;
}

function rangesConflict(a: TimedSpot, b: TimedSpot, margin = SPOT_CONFLICT_MARGIN_S, mapSpot?: SpotRangeMapper): boolean | "unknown" {
  // Seconds from different saved cuts must map cleanly in both directions to prove two pieces of footage are disjoint.
  if (a.version && b.version && a.version !== b.version) {
    if (!mapSpot) return "unknown";
    const aOnB = mapSpot(a, a.version, b.version);
    const bOnA = mapSpot(b, b.version, a.version);
    if (!aOnB || !bOnA) return "unknown";
    return overlap(aOnB, b, margin) || overlap(a, bOnA, margin);
  }
  return overlap(a, b, margin);
}

function changeOverlapsRange(change: EditLineage | undefined, range: TimedSpot, mapSpot?: SpotRangeMapper): boolean {
  if (!change) return false;
  if (change.ranges?.some(r => rangesConflict({ ...normalizeRange(r.start, r.end), version: change.toVersion }, range, SPOT_CONFLICT_MARGIN_S, mapSpot))) return true;
  if (change.timelineEdits?.some(e => rangesConflict({ ...normalizeRange(e.range.start, e.range.end), version: change.toVersion }, range, SPOT_CONFLICT_MARGIN_S, mapSpot))) return true;
  return false;
}

/** Seconds either side of a changed moment that final review can inspect and repair. */
export const REVIEW_HANDLE = 3;

/** Keep queue admission and the engine's guard on the same reviewed passages. */
export function reviewRepairRanges(repair: Pick<NonNullable<Task["context"]["reviewRepair"]>, "findings" | "pictureScope">, duration = Infinity): TimeRange[] {
  return repair.findings.flatMap(f => {
    // Match the finding on the reviewer's millisecond clock. Keep its handles inside
    // that exact placement, even if another use of the selected source is nearby.
    const mark = repair.pictureScope?.find(r => +r.start.toFixed(3) <= f.start && f.start < +r.end.toFixed(3))
      ?? repair.pictureScope?.find(r => r.start <= f.start && f.start < r.end);
    if (repair.pictureScope && !mark) return [];
    const start = Math.max(mark?.start ?? 0, f.start - REVIEW_HANDLE);
    const end = Math.min(mark?.end ?? duration, (f.end ?? f.start) + REVIEW_HANDLE);
    return [{ start, end }];
  });
}

function savedChangeConflictsWithSpot<T extends QueueTask, C extends QueueChange>(
  whole: T,
  spot: TimedSpot,
  tasksById: ReadonlyMap<string, T>,
  changes: readonly C[],
  changeById: (id: string) => EditLineage | undefined,
  mapSpot?: SpotRangeMapper,
): boolean {
  if (changes.some(c => {
    if (!c.taskId) return false;
    const maker = tasksById.get(c.taskId);
    if (!maker || !sameRun(whole, maker)) return false;
    return !!c.cutReasons?.length || changeOverlapsRange(changeById(c.id), spot, mapSpot);
  })) return true;
  // A resumed attempt has its own empty changeIds. Its earlier saves still belong to the same request.
  for (const attempt of tasksById.values()) {
    if (!sameRun(whole, attempt)) continue;
    for (const id of attempt.changeIds ?? []) {
      const change = changeById(id);
      if (change?.cutReasons?.length || changeOverlapsRange(change, spot, mapSpot)) return true;
    }
  }
  return false;
}

function wholeScopeConflictsWithSpot(whole: QueueTask, spot: TimedSpot, mapSpot?: SpotRangeMapper): boolean {
  const { dialogueOperation, dialogueRange, message, layers } = whole.context;
  if (layers?.includes("footage")) return true;
  if (dialogueRange) {
    if (rangesConflict(dialogueRange, spot, SPOT_CONFLICT_MARGIN_S, mapSpot)) return true;
  } else if (dialogueOperation === "first-cut" || dialogueOperation === "local-pauses") {
    return true;
  }
  const text = message ?? whole.instruction;
  return !!text && BROAD_DIALOGUE_CUT_RE.test(ownWords(text));
}

/** True when a request is known to cut dialogue, whatever else it does. */
const cutsDialogue = (task: Pick<QueueTask, "context">) => (task.context.dialogueOperation ?? "none") !== "none";

/**
 * Two requests known to change different parts of the video, such as captions and music. Their saves are
 * merged (`mergeSave`). Footage is everyone's: a request that may cut it runs alone.
 */
function differentLayers(a: QueueTask, b: QueueTask): boolean {
  const [ours, theirs] = [a.context.layers, b.context.layers];
  return !!ours?.length && !!theirs?.length && !ours.some(layer => theirs.includes(layer))
    && [a, b].every(t => !t.context.layers!.includes("footage") && !cutsDialogue(t));
}

/**
 * Whether two requests in a project must take turns. Requests about different cuts or edits work at once, an agent on
 * each, and so does a request about one applied edit beside a request about the whole video, such as the pass that
 * made it: an applied edit's revision is replayed onto the video as it is when it lands, through the footage, and a
 * save that meets footage another request changed since it read the video isn't applied (`notApplied`, or a pass
 * part's `cut_changed`), so its agent reads the passage again and is told when the editor asked for what changed it.
 * A localized new spot or range request (e.g. "1:59 – 2:00 cut this") also works beside other non-overlapping spot/edit
 * requests and non-conflicting whole-video work (such as a graphics pass), while still taking turns with overlapping
 * ranges, whole-video dialogue/cut passes, or any whole-video run that has touched overlapping footage.
 * A call's revision saves into its pass, so it takes turns with any request in the pass's thread (the run still
 * making the pass, or a reply to it) and works beside a request about the whole video in another thread. Two requests
 * about the whole video that may change the same part of it (`differentLayers`), and two about the same cut or edit,
 * keep the order they were asked in. What counts as the same cut or edit comes from requestTargetKey, and for a call
 * a later part of the pass numbered again, from the footage (`sameCallRenumbered`). Says why they take turns (`TurnReason`), or undefined when they don't.
 */
function takeTurns<T extends QueueTask, C extends QueueChange>(
  a: T, aKey: string | undefined, aSpot: TimedSpot | undefined,
  b: T, bKey: string | undefined, bSpot: TimedSpot | undefined,
  tasksById: ReadonlyMap<string, T>,
  changes: readonly C[],
  changeById: (id: string) => EditLineage | undefined,
  mapSpot?: SpotRangeMapper,
): TurnReason | undefined {
  const sameThread = threadOfRequest(a) === threadOfRequest(b);
  if (aKey !== undefined && bKey !== undefined) return aKey === bKey || sameCallRenumbered(a, b, mapSpot) ? "same-edit" : undefined;
  if (aSpot !== undefined && bSpot !== undefined) {
    return sameThread ? "same-thread" : rangesConflict(aSpot, bSpot, SPOT_CONFLICT_MARGIN_S, mapSpot) ? "nearby" : undefined;
  }
  if (aKey === undefined && bKey === undefined && aSpot === undefined && bSpot === undefined) {
    return !sameThread && differentLayers(a, b) ? undefined : "whole-video";
  }
  if ((aKey !== undefined && bSpot !== undefined) || (bKey !== undefined && aSpot !== undefined)) {
    if (sameThread) return "same-thread";
    const [edit, spot] = aKey !== undefined ? [a, bSpot!] : [b, aSpot!];
    return targetPlaces(edit, changeById).some(place => rangesConflict(place, spot, SPOT_CONFLICT_MARGIN_S, mapSpot)) ? "nearby" : undefined;
  }
  if (aKey !== undefined || bKey !== undefined) {
    const key = aKey ?? bKey!;
    const [kind] = JSON.parse(key) as ["call" | "edit", ...unknown[]];
    return kind === "call" && sameThread ? "same-thread" : undefined;
  }
  const [spotTask, spotRange, whole] = aSpot !== undefined ? [a, aSpot, b] : [b, bSpot!, a];
  if (sameThread) return "same-thread";
  // During a question, a spot alone isn't proof of independence from a whole-video request.
  // Keep checking the pair after an answer invalidates its earlier layer result.
  const asking = spotTask.state === "waiting_for_user" || whole.state === "waiting_for_user";
  // A repair can change only the passages around its findings and the pictures playing in them. Check each
  // separately so an edit between them can run. Keep the usual protection for previous saves and questions.
  const repair = whole.context.reviewRepair;
  if (asking && !differentLayers(spotTask, whole)) return "whole-video";
  if (repair) {
    const passages = reviewRepairRanges(repair);
    if (!spotRange.version || !passages.length) return "review-unknown";
    for (const range of [...passages, ...repair.pictures ?? []]) {
      if (range.end < range.start) return "review-unknown";
      const conflict = rangesConflict({ ...range, version: repair.version }, spotRange, SPOT_CONFLICT_MARGIN_S, mapSpot);
      if (conflict) return conflict === "unknown" ? "review-unknown" : "review-overlap";
    }
  } else {
    if (spotTask.context.layers && whole.context.layers && !differentLayers(spotTask, whole)) return "whole-video";
    if (wholeScopeConflictsWithSpot(whole, spotRange, mapSpot)) return "whole-video";
  }
  if (savedChangeConflictsWithSpot(whole, spotRange, tasksById, changes, changeById, mapSpot)) {
    return repair ? "review-unknown" : "whole-video";
  }
  return undefined;
}

/** Check whole-video pairs, plus a spot paired with a whole-video request across a pending question.
 *  Two spots already take turns by their locations. A failed check or a known cut cannot prove independence. */
export function requestsToSort<T extends QueueTask>(tasks: readonly T[]): T[] {
  const eligible = tasks.filter(task => !task.heldAfterFailures && editsVideo(task) && PENDING_STATES.has(task.state) && !cutsDialogue(task)
    && requestTargetKey(task) === undefined
    && (!task.context.layers || (task.context.layers.length > 0 && !task.context.layers.includes("footage"))));
  const spots = new Set(eligible.filter(task => locatedSpot(task)));
  return eligible.filter(task => !task.context.layers && eligible.some(other => {
    if (other.projectId !== task.projectId || (other.context.branch ?? "main") !== (task.context.branch ?? "main")
      || threadOfRequest(other) === threadOfRequest(task)) return false;
    if (!spots.has(task) && !spots.has(other)) return true;
    return spots.has(task) !== spots.has(other)
      && ((task.state === "waiting_for_user" && other.state === "queued") || (other.state === "waiting_for_user" && task.state === "queued"));
  }));
}

/** The thread a request belongs to; a resumed run keeps its first run's thread. */
const threadOfRequest = (task: QueueTask) => task.context.threadId ?? task.resumeRootId ?? task.id;

/** A request about one applied edit, which the calls of a pass waiting on the editor don't hold back. */
const aboutAppliedEdit = (key: string | undefined) => key !== undefined && (JSON.parse(key) as unknown[])[0] === "edit";

/**
 * The order requests were asked in. A resumed run keeps the place of the run it continues. Requests saved in the same
 * millisecond keep the order the engine saved them in (`queueSequence`, its row number). A task the engine didn't
 * number, as the demo's are, follows the numbered ones of its millisecond, in the order the snapshot lists them: row
 * numbers and positions in a list are never compared with each other.
 */
function inLine(tasks: readonly QueueTask[]) {
  type Place = { createdAt: string; sequence?: number; index: number };
  const positions = new Map<string, Place>(tasks.map(({ id, createdAt, queueSequence }, index) =>
    [id, { createdAt: createdAt ?? "", sequence: queueSequence, index }]));
  const compare = (x: Place, y: Place) => x.createdAt !== y.createdAt ? (x.createdAt < y.createdAt ? -1 : 1)
    : (x.sequence === undefined ? 1 : 0) - (y.sequence === undefined ? 1 : 0)
      || (x.sequence ?? 0) - (y.sequence ?? 0) || x.index - y.index;
  const place = (task: QueueTask) => {
    const attempt = positions.get(task.id) ?? { createdAt: task.createdAt ?? "", sequence: task.queueSequence, index: tasks.length };
    const root = task.resumeRootId ? positions.get(task.resumeRootId) : undefined;
    return { original: root ?? attempt, attempt };
  };
  return (a: QueueTask, b: QueueTask) => {
    const x = place(a), y = place(b);
    return Number(!!b.resumesAfterProjectStop) - Number(!!a.resumesAfterProjectStop)
      || compare(x.original, y.original) || compare(x.attempt, y.attempt);
  };
}

/** Each change by its id, to follow an edit back through its revisions. */
function lineageOf(changes: readonly EditLineage[]) {
  const byId = new Map(changes.map(change => [change.id, change]));
  return (id: string) => byId.get(id);
}

function queuePolicy<T extends QueueTask, C extends QueueChange>(tasks: readonly T[], changes: readonly C[],
  lookup: (id: string) => EditLineage | undefined, mapSpot?: SpotRangeMapper) {
  const reviews = reviewIndex(tasks, changes);
  const order = inLine(tasks);
  const edits = tasks.filter(editsVideo);
  const active = edits.filter(task => IN_PROGRESS_STATES.has(task.state));
  const queued = edits.filter(task => task.state === "queued").sort(order);
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const keys = new Map<T, string | undefined>();
  const keyOf = (task: T) => {
    if (!keys.has(task)) keys.set(task, targetKey(task, lookup));
    return keys.get(task);
  };
  const spots = new Map<T, TimedSpot | undefined>();
  const spotOf = (task: T) => {
    if (!spots.has(task)) spots.set(task, keyOf(task) === undefined ? locatedSpot(task) : undefined);
    return spots.get(task);
  };
  const others = (task: T, other: T) => task.id !== other.id && task.projectId === other.projectId
    && (task.context.branch ?? "main") === (other.context.branch ?? "main")
    && !!turnReason(task, other);
  const turnReason = (task: T, other: T) =>
    takeTurns(task, keyOf(task), spotOf(task), other, keyOf(other), spotOf(other), tasksById, changes, lookup, mapSpot);
  // A pass's calls hold back requests built on the video before they're decided. An applied edit's revision isn't one:
  // the pass's cuts are anchored in the footage and carry onto the video it leaves, one at a time, as the editor's own
  // put-backs do, and a cut whose footage it changed goes back to Scarlet for a new look.
  const holding = (task: T) => task.startsBeforeCalls || aboutAppliedEdit(keyOf(task)) ? []
    : reviews(task).filter(change => !aboutChange(task, change));
  const ahead = (task: T, prior: T) => others(task, prior) && order(prior, task) < 0
    && !reviews(task).some(change => aboutChange(task, change) && !aboutChange(prior, change));
  const running = (task: T) => active.find(other => others(task, other));
  /** The runs it takes turns with that Scarlet is working on, not waiting on the editor's answer. */
  const working = (task: T) => active.find(other => other.state !== "waiting_for_user" && others(task, other));
  const blocker = (task: T, remaining: readonly T[] = queued) => {
    const run = running(task);
    if (run) return { reason: run.state === "waiting_for_user" ? "question" : "active_run", id: run.id } as const;
    const review = holding(task)[0];
    if (review) return { reason: "review", id: review.id } as const;
    const prior = remaining.find(other => ahead(task, other));
    return prior ? { reason: "earlier_request", id: prior.id } as const : undefined;
  };

  return { active, queued, holding, ahead, running, working, blocker, turnReason,
    canClaim: (task: T, remaining?: readonly T[]) => blocker(task, remaining) === undefined };
}

/**
 * Whether the engine may start a queued request now. The engine loads only pending tasks, their chronological roots
 * and the makers of open reviews, and the columns of each change the queue reads; `lookup` reads an edit's lineage
 * only for a request about an applied edit.
 */
export function queueAdmission(tasks: readonly QueueTask[], changes: readonly QueueChange[], lookup: (id: string) => EditLineage | undefined, mapSpot?: SpotRangeMapper) {
  const policy = queuePolicy(tasks, changes, lookup, mapSpot);
  return policy.canClaim;
}

/** The first reason admission would hold this request, using the same policy as the editor's queue. */
export function queueBlocker(tasks: readonly QueueTask[], changes: readonly QueueChange[], lookup: (id: string) => EditLineage | undefined, mapSpot?: SpotRangeMapper) {
  return queuePolicy(tasks, changes, lookup, mapSpot).blocker;
}

/** A pass being staged is described as a run while Scarlet is making it. */
function heldBy(reviews: readonly Change[], active: readonly Task[], tasks: readonly Task[], changes: readonly Change[]): Change | undefined {
  return reviews.find(change => !active.some(run => stillMaking(change, run, tasks, changes)));
}

/** Build the task, review and edit indexes once for a project snapshot. The workspace needs
 * all three answers together. Callers that only need a wait reason never have to sort the run order. */
export function projectQueue(tasks: readonly Task[], changes: readonly Change[], mapSpot?: SpotRangeMapper) {
  const policy = queuePolicy(tasks, changes, lineageOf(changes), mapSpot);
  const answers = new Map<Task, QueueWait | undefined>();
  const reason = (task: Task): QueueWait | undefined => {
    if (task.state !== "queued" || !editsVideo(task)) return undefined;
    const running = policy.running(task);
    if (running?.state === "waiting_for_user") return { kind: "question", task: running };
    const active = policy.active.filter(other => other.projectId === task.projectId);
    const open = policy.holding(task);
    const review = heldBy(open, active, tasks, changes);
    if (running) return review ? { kind: "review", change: review } : { kind: "run", task: running };
    const ahead = policy.queued.filter(prior => policy.ahead(task, prior)).length;
    if (ahead) return { kind: "ahead", count: ahead };
    if (review) return { kind: "review", change: review };
    const making = active.find(run => open.some(change => stillMaking(change, run, tasks, changes)));
    return making ? { kind: "run", task: making } : undefined;
  };

  // A question can hold the queue while a different request is actively editing.
  // Name the active edit first, then the last earlier request that must take its turn.
  const hold = (task: Task): QueueHold | undefined => {
    if (task.state !== "queued" || !editsVideo(task)) return undefined;
    const run = policy.working(task);
    if (run) return { task: run, why: policy.turnReason(task, run) ?? "whole-video", running: true };
    const prior = policy.queued.findLast(other => policy.ahead(task, other));
    return prior ? { task: prior, why: policy.turnReason(task, prior) ?? "whole-video", running: false } : undefined;
  };

  // Work eligible beside an active edit comes first, followed by the order once active work finishes.
  const ordered = (): Task[] => {
    let waiting = policy.queued;
    const order: Task[] = [];
    for (;;) {
      const next = waiting.find(task => policy.canClaim(task, waiting)) ?? waiting.find(task => {
        const active = policy.active.filter(other => other.projectId === task.projectId);
        return !heldBy(policy.holding(task), active, tasks, changes) && !waiting.some(prior => policy.ahead(task, prior));
      });
      if (!next) return [...order, ...waiting];
      order.push(next);
      waiting = waiting.filter(task => task.id !== next.id);
    }
  };

  return {
    ordered,
    hold,
    wait(task: Task) {
      if (!answers.has(task)) answers.set(task, reason(task));
      return answers.get(task);
    },
  };
}

/** Why each queued request has to wait, including questions and reviews that need the editor. */
export function queueWaits(tasks: readonly Task[], changes: readonly Change[], mapSpot?: SpotRangeMapper) {
  return projectQueue(tasks, changes, mapSpot).wait;
}

/** Which request each queued edit starts after, and why they take turns. */
export function queueHolds(tasks: readonly Task[], changes: readonly Change[], mapSpot?: SpotRangeMapper) {
  return projectQueue(tasks, changes, mapSpot).hold;
}

/**
 * The files a queued request waits for: those the editor chose before asking that are still on their way from another
 * computer. A request about an existing edit or cut doesn't need them, one that had begun carries on, and the editor
 * can start one without them.
 */
export function heldForFiles<F extends { since: string }>(task: Pick<QueueTask, "kind" | "state" | "createdAt" | "resumeRootId" | "startsBeforeCalls" | "context">, files: readonly F[]): F[] {
  if (task.state !== "queued" || !editsVideo(task) || task.context.changeId || task.resumeRootId || task.startsBeforeCalls) return [];
  return files.filter(f => !!task.createdAt && f.since <= task.createdAt);
}

/** Why a queued request hasn't started. To ask about several requests in one snapshot, use queueWaits. */
export function queueWait(task: Task, tasks: readonly Task[], changes: readonly Change[], mapSpot?: SpotRangeMapper): QueueWait | undefined {
  return queueWaits(tasks, changes, mapSpot)(task);
}

/** Work eligible beside an active edit comes first, followed by the order once active work finishes. */
export function queueOrder(tasks: readonly Task[], changes: readonly Change[], mapSpot?: SpotRangeMapper): Task[] {
  return projectQueue(tasks, changes, mapSpot).ordered();
}
