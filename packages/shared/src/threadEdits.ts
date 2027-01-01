/**
 * The edits a thread's applied changes made, each in the clock of the version that saved it. `threadTimeline` places
 * them on the working cut.
 */
import { commonEditKind, appliedReviewChange, bulkSweepFromOps, bulkSweepOnly, cutKindRow, type BulkSweep, intervalCandidates, isSettled, mergeRanges, reading, removedJoins, replacedStretches, reviewCutSummaries, timelineDuration, reviewKindRows, reviewReasons, unplayedRanges, type Change, type Clip, type CutAssessment, type Timeline, type TimeRange } from "@scarlet/timeline";
import { visualKind, type VisualFile } from "./visualKind.js";
import type { Thread } from "./threads.js";
import { classifyEdits, clipMutations, editMarkerIds, editPlacedClips, landedElsewhere, sourceSplits, type ClipMutations, type EditKind, type FramingChange, type PlacedClip } from "./editKind.js";
import { playsSame } from "./playsSame.js";
import { groupReviewEdits } from "./reviewGroups.js";
import { leftOutNear, versionsCut, type CutOut } from "./cutFootage.js";

export interface EditRef { changeId: string; spot: number }
export interface EditCheck {
  check: string;
  /** When a run raised it about the edit already saved. The one saved with the edit has none. */
  at?: string;
  reviewRange?: TimeRange;
  reviewSays?: string;
}

type SavedCheck = Pick<NonNullable<Change["flags"]>[number], "check" | "location"> & { at?: string };

export interface ThreadEdit extends EditRef {
  /** Explicitly related saves are one decision. A linked to-do still has its own Add target. */
  decision?: { members: EditRef[]; todo?: EditRef & { label: string; text: string; range: TimeRange } };
  /** Disjoint parts of one review row, in the same clock as its range. A removed passage occupies only its join. */
  affected?: Array<TimeRange & { kind?: EditKind; removedSeconds?: number; changeId?: string; split?: true }>;
  label: string;
  range: TimeRange;
  /** Timeline position of a removal, inside its playable context. */
  at?: number;
  /** The original footage for this join, in the clock of the version that contains it. */
  beforeCut?: { version: string; removed: TimeRange };
  /** A list-only read has the saved clock. Open the cut to rebuild its Before view on the working cut. */
  comparisonPending?: boolean;
  /** Edit against this saved cut when Before plays a copy rebuilt on the current video. */
  savedCut?: { version: string; removed: TimeRange };
  /** Earlier links to an edit continue to select its latest revision. */
  previous: EditRef[];
  /**
   * Cuts that took footage out at this cut's join too and are one cut with it now, with their earlier versions: an edge
   * dragged onto the cut beside it joins the two. A link to one of them, or a card open on it, finds this cut.
   */
  joined?: EditRef[];
  /**
   * Leading marker-only (e.g. to-do) entries in `previous` before this edit first changed the video.
   * They stay in `previous` so links and row continuity follow the edit from its to-do, while version
   * numbering counts only real versions of the edit (so approving/adding a to-do starts at v1, not v2).
   */
  priorMarkers?: number;
  /** What the editor should look or listen for before keeping this edit. */
  check?: string;
  /** All the cues when this edit has several. The latest also supplies the edit-level check and Keep identity. */
  checks?: EditCheck[];
  /** Where to preview a localized review check in the version currently playing. */
  reviewRange?: TimeRange;
  /**
   * `check` without the times it names, once `reviewRange` places them on the working cut. They are in the clock of
   * the version Scarlet flagged, which later saves move: the card shows where the passage is now instead.
   */
  reviewSays?: string;
  /** A later change that supplied the review note for this same edit on the working cut. */
  reviewChangeId?: string;
  /**
   * The later edit whose reason to look this one now carries. It asks something new of an edit the editor may already
   * have kept or called, so keeping it is recorded under this identity and not the edit's own.
   */
  reviewRef?: EditRef;
  /** What changed, shown in the chat. */
  summary?: string;
  /** Why Scarlet chose the edit, shown on its card. */
  reason?: string;
  /** What the edit did, so the timeline draws a cut, a sound fix or a zoom each for what it is. */
  kind?: EditKind;
  /**
   * When a later run raised `check` about this edit, already in the video. Keeping the edit before then doesn't
   * settle that doubt.
   */
  recheck?: string;
  /** Another request made this edit. It is listed here because this request found a doubt about it. */
  elsewhere?: true;
  /**
   * The edit only left a marker for the editor, such as a spot for footage the project doesn't have. Nothing in the
   * video changed, so what it asks of them is its note.
   */
  marker?: true;
  /**
   * Scarlet changed nothing here: it named the spot to ask the editor to check it, such as where it stayed on the camera
   * because the screen recording didn't show what was said. Its row and card say Check.
   */
  onlyCheck?: true;
  /**
   * What a marker edit asks of the editor: Scarlet's reason to look when it gave one, or else what its to-do marker
   * says. It outlives a revision, whose `check` then only says it was revised.
   */
  todo?: string;
  /**
   * The editor rejected this edit and what it changed was put back. It isn't in the video any more: its row stays in
   * its request's list, marked Rejected, at the place it was.
   */
  rejected?: true;
  /**
   * The edit was flagged for the editor (`check`) before it was rejected. `check` is cleared so nothing treats a
   * rejected edit as still waiting, while `wasCheck` keeps its row in Needs review, marked Rejected.
   */
  wasCheck?: true;
}

/** The editor's words for a rejection Scarlet was asked to make, in the chat and in the queue. */
export const REJECT_MESSAGE = "Reject edit";

/** A request the × on an edit's card sent: the editor wrote nothing, and what Scarlet is told is its instruction. */
export const isRejectRequest = (task: { instruction?: string; context: { message?: string } }) =>
  task.context.message === REJECT_MESSAGE && task.instruction !== REJECT_MESSAGE;

/** The editor's words for a to-do Scarlet was asked to add, in the chat and in the queue. */
export const ADD_MESSAGE = "Add it";

/** A request Add on a to-do's card sent: the editor wrote nothing, and what Scarlet is told is its instruction. */
export const isAddRequest = (task: { instruction?: string; context: { message?: string } }) =>
  task.context.message === ADD_MESSAGE && task.instruction !== ADD_MESSAGE;

/** Revise on an applied edit arrives as an edit with a target. A proposal has its own revise request. */
function isManualRevisionRequest(task: Thread["tasks"][number]): boolean {
  return task.createdBy?.type === "human" && !!task.context.changeId &&
    (task.kind === "revise" || task.context.editIndex !== undefined || task.context.cutIndex !== undefined) &&
    !task.context.finalReview && !isAddRequest(task) && !isRejectRequest(task);
}

type ManualReview = Pick<Change, "manualRevision" | "skipManualReview">;

// Edge drags have no model run. Carry only the standing rule saved for this edit.
function standingRule(prior?: Pick<Change, "skipManualReview"> | null): ManualReview {
  return prior?.skipManualReview === "adjustments" || prior?.skipManualReview === "both" ? { skipManualReview: "adjustments" } : {};
}

/** What a new save records about automatic review. Only a manual revision can waive its own review. */
export function revisionReview(task: Thread["tasks"][number] | null | undefined, asked: Pick<Change, "skipManualReview">): ManualReview {
  if (!task || !isManualRevisionRequest(task)) return standingRule(asked);
  return { manualRevision: true, ...(asked.skipManualReview && { skipManualReview: asked.skipManualReview }) };
}

/** What an edge the editor moved records about automatic review. */
export function adjustmentReview(prior?: Pick<Change, "skipManualReview"> | null): ManualReview {
  return { manualRevision: true, ...standingRule(prior) };
}

// A saved pass can omit the author. Only a known human working outside a task made a hand adjustment.
function isHandAdjustment(change: Change): boolean {
  return !change.taskId && change.author?.type === "human";
}

// Read from the save alone, so conversations that flagged this edit from elsewhere see the same.
function skipsAutomaticReview(change: Change): boolean {
  return change.skipManualReview === "both" || change.skipManualReview === "revision" ||
    (change.skipManualReview === "adjustments" && isHandAdjustment(change));
}

/** Why a revision asks for a look when Scarlet gave it no reason of its own. */
export const REVISED_CHECK = "Revised";

function automaticRevisionCheck(edit: SavedEdit): boolean {
  return edit.check === REVISED_CHECK && !edit.recheck && !edit.savedChecks && !edit.marker;
}

/** An unresolved `todo` marker added by a change's ops, with its timeline span and short row title. */
export interface OpenTodoMarker {
  id: string;
  time: number;
  end?: number;
  range: TimeRange;
  text: string;
  label: string;
}

/** A to-do's words as its row's: whole when they fit on a row's two lines, else up to the last word that does. */
export function todoRowLabel(text: string, max = 72): string {
  const words = text.trim().replace(/\s+/g, " ");
  if (words.length <= max) return words;
  const cut = words.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max >> 1)).replace(/[\s,;:.]+$/, "")}\u2026`;
}

/** Unresolved `todo` markers with non-empty text added by `ops` (excluding any removed or resolved later in the same `ops`). */
export function addedTodoMarkers(ops?: readonly Record<string, unknown>[]): OpenTodoMarker[] {
  if (!ops?.length) return [];
  const byId = new Map<string, OpenTodoMarker>();
  for (const op of ops) {
    if (op.op === "addMarker" && op.marker && typeof op.marker === "object") {
      const m = op.marker as { id?: unknown; time?: unknown; end?: unknown; kind?: unknown; text?: unknown; resolved?: unknown };
      if (m.kind !== "todo" || m.resolved) continue;
      if (typeof m.id !== "string" || !m.id || typeof m.time !== "number" || !Number.isFinite(m.time) || typeof m.text !== "string") continue;
      const text = m.text.trim();
      if (!text) continue;
      const end = typeof m.end === "number" && Number.isFinite(m.end) && m.end > m.time ? m.end : undefined;
      byId.set(m.id, { id: m.id, time: m.time, ...(end !== undefined && { end }), range: { start: m.time, end: end ?? m.time }, text, label: todoRowLabel(text) });
    } else if (op.op === "removeMarker" && typeof op.markerId === "string") {
      byId.delete(op.markerId);
    } else if (op.op === "updateMarker" && typeof op.markerId === "string" && op.patch && typeof op.patch === "object") {
      const patch = op.patch as { resolved?: unknown; kind?: unknown; text?: unknown; time?: unknown; end?: unknown };
      const cur = byId.get(op.markerId);
      if (!cur) continue;
      if (patch.resolved === true || (patch.kind !== undefined && patch.kind !== "todo")) {
        byId.delete(op.markerId);
        continue;
      }
      const nextTime = typeof patch.time === "number" && Number.isFinite(patch.time) ? patch.time : cur.time;
      const nextEnd = typeof patch.end === "number" && Number.isFinite(patch.end) && patch.end > nextTime
        ? patch.end
        : patch.end === undefined
          ? (cur.end !== undefined && cur.end > nextTime ? cur.end : undefined)
          : undefined;
      const nextText = typeof patch.text === "string" ? patch.text.trim() : cur.text;
      if (!nextText) { byId.delete(op.markerId); continue; }
      byId.set(op.markerId, { id: cur.id, time: nextTime, ...(nextEnd !== undefined && { end: nextEnd }), range: { start: nextTime, end: nextEnd ?? nextTime }, text: nextText, label: todoRowLabel(nextText) });
    }
  }
  return [...byId.values()];
}

/**
 * Unresolved `todo` markers added by `change.ops` that aren't already represented by a marker-only edit in
 * `change.timelineEdits`, along with the synthetic `spot` index each takes after the change's listed edits.
 */
export function unlistedTodoMarkers(
  change: Change,
  clocks: { before?: Timeline; after?: Timeline; media?: ProjectFiles; fps?: number } = {},
  baseSpot?: number,
): Array<OpenTodoMarker & { spot: number }> {
  if (change.approvedSpots || change.appliedReview || change.rejects || !change.ops?.length) return [];
  const todos = addedTodoMarkers(change.ops);
  if (!todos.length) return [];
  const dialogue = dialogueEdits(change);
  const named = namedEdits(change, () => dialogue);
  const ranges = named ? named.map(e => e.range) : (readAsMade(change, false) ? change : appliedReviewChange(change)).ranges;
  // The list gives a stretch the save left out a row of its own only where none of the save's rows shows it (`savedEditSteps`).
  const left = dialogueEdits(change, true) ? [] : (change.leftOut?.joins ?? []).map((join): Cut => ({ label: LEFT_OUT, range: { start: join.at, end: join.at }, removed: join.removed }));
  let shown = namedJoins(ranges, left).size;
  const covered = new Set<string>();
  if (named?.length) {
    const classified = classifyEdits(change, ranges, clocks);
    shown += rangedJoins(ranges, leftOutKinds(ranges, classified, left), left).joins.size;
    if (classified.markers.some(Boolean)) {
      const markerIds = editMarkerIds(change, ranges, clocks);
      for (let spot = 0; spot < ranges.length; spot++) {
        if (!classified.markers[spot] || classified.kinds[spot] !== "other") continue;
        if (change.leftOut?.joins.some(j => j.at >= ranges[spot]!.start - NAMED_SLACK && j.at <= ranges[spot]!.end + NAMED_SLACK)) continue;
        for (const id of markerIds[spot] ?? []) covered.add(id);
      }
    }
  }
  const afterTl = clocks.after;
  let spot = baseSpot ?? ranges.length + left.length - shown;
  const out: Array<OpenTodoMarker & { spot: number }> = [];
  for (const todo of todos) {
    if (covered.has(todo.id)) continue;
    if (afterTl && !afterTl.markers.some(m => m.id === todo.id && m.kind === "todo" && !m.resolved)) continue;
    out.push({ ...todo, spot: spot++ });
  }
  return out;
}

/** `unlistedTodoMarkers`, read as the list reads the save: from its steps alone, B-roll isn't told from a to-do left beside it. */
export function unlistedTodos(change: Change, read?: (version: string) => Timeline | undefined, fps?: number, media?: ProjectFiles) {
  if (!read || !addedTodoMarkers(change.ops).length) return unlistedTodoMarkers(change, { media, fps });
  const own = readAsMade(change, !!change.timelineEdits?.length);
  return unlistedTodoMarkers(change, { before: read(own ? change.fromVersion : change.appliedOnto ?? change.fromVersion),
    after: read(own ? change.toVersion : change.appliedVersion ?? change.toVersion), media, fps });
}

export function matchesEdit(edit: ThreadEdit, ref: EditRef) {
  return (edit.changeId === ref.changeId && edit.spot === ref.spot) ||
    edit.previous.some(item => item.changeId === ref.changeId && item.spot === ref.spot) ||
    !!edit.joined?.some(item => item.changeId === ref.changeId && item.spot === ref.spot);
}

/** Number of prior versions in `edit.previous` that count toward version numbering (excluding leading to-do markers). */
export function editRevisionCount(edit: Pick<ThreadEdit, "previous" | "priorMarkers">): number {
  return Math.max(0, edit.previous.length - (edit.priorMarkers ?? 0));
}

/** Version number shown on an edit once revised (2 for v2, 3 for v3, …), or 0 for a first version. */
export function editVersion(edit: Pick<ThreadEdit, "previous" | "priorMarkers">): number {
  const revisions = editRevisionCount(edit);
  return revisions > 0 ? revisions + 1 : 0;
}

export interface SavedEdit extends ThreadEdit {
  version: string;
  /** The review cues before their passages have been placed on the working cut. */
  savedChecks?: SavedCheck[];
  /** Scarlet named this edit itself, in the list it saved with its change, as against a cut read from what was removed. */
  named?: boolean;
  /** Named at a point where its own save neither took footage out nor put any back. */
  still?: boolean;
  /** Named at a point by a save of the whole video, which can move the join of a cut that an earlier save made. */
  resaved?: boolean;
  /** The footage this edit's save put back where the edit was named, in the clock of the version it saved. */
  putBack?: TimeRange;
  /** What each version of a revised cut took out, the first one first, and each cut of an edit that made several under one name. */
  versionsTook?: CutOut[];
  /** What a moved marker still says, when its `todo` comes from that and not from words this change wrote. */
  markerSays?: string;
  /** Marker ID(s) placed or updated by a marker-only edit, used to detect superseding marker changes. */
  markerIds?: string[];
  /** Non-main-picture clip(s) placed or media-replaced by this edit, used to retire stale edits and track trimmed spans. */
  placedClips?: PlacedClip[];
  /** True when the edit's saved range spanned those exact placed clip(s) rather than a sub-passage inside a longer clip. */
  placedSpan?: true;
  /** Static picture framing changed by this edit, for checking which parts still play. */
  framing?: FramingChange[];
  /**
   * Scarlet named no edit for this place of its save, and the video plays there as it did before (`playsSame`): the
   * save moved a voice to another track or eased a join with a short fade. It only finished the edits round it.
   */
  quiet?: true;
}

/** A cut Scarlet named no edit for, in a video it built from the pieces to keep. The engine names its row by its words. */
export const LEFT_OUT = "Cut";

const TIMING_KEYS = new Set(["sourceIn", "sourceOut", "timelineIn", "timelineOut", "speed"]);
const rangeKey = ({ start, end }: TimeRange) => `${start}/${end}`;

/** A step that leaves every clip where and when it was, such as the fade that smooths a cut's join. */
function keepsTiming(op: Record<string, unknown>) {
  if (op.op === "updateTrack" || op.op === "addMarker" || op.op === "removeMarker" || op.op === "updateMarker") return true;
  const patch = op.op === "updateClip" && op.patch && typeof op.patch === "object" ? Object.keys(op.patch) : undefined;
  return !!patch && !patch.some(key => TIMING_KEYS.has(key));
}

/**
 * Older dialogue batches store descending removals in the input timeline clock. `smoothed` also reads a cut that
 * carries steps which move nothing in time, so its removals are still in the clock of the version it cut.
 *
 * A pass applied onto an edit that had moved keeps the numbers of the calls the editor skipped (`restoredCuts`) and
 * no list of its joins. Those cuts stayed in the video, so they are left out. Each cut that went in keeps its place on
 * the version the pass proposed, where the skipped footage is out as well.
 */
function dialogueEdits(change: Change, smoothed = false) {
  if (!change.ops?.length) return;
  const reasons = change.cutReasons && [...change.cutReasons].sort((a, b) => a.start - b.start);
  const skipped = !change.appliedReview && change.restoredCuts?.length ? new Set(change.restoredCuts) : undefined;
  let removed = 0;
  let lastEnd = 0;
  let place = 0;
  let call = -1;
  const result: { label: string; range: TimeRange; removed: TimeRange; replaces?: EditRef; check?: string; summary?: string; reason?: string }[] = [];
  for (let i = change.ops.length - 1; i >= 0; i--) {
    const op = change.ops[i]!;
    if (smoothed && keepsTiming(op)) continue;
    if (op.op !== "rippleDelete" || op.trackIds !== undefined || typeof op.start !== "number" ||
        typeof op.end !== "number" || op.start < lastEnd || op.end <= op.start) return;
    const at = op.start - removed;
    const reason = reasons?.[place++];
    // The review numbers its calls as planCutReview lists them: a cut that starts where the last ended is the same call.
    if (call < 0 || op.start > lastEnd) call++;
    const own = reason?.start === op.start && reason.end === op.end ? reason : undefined;
    if (!skipped?.has(call)) result.push({ label: own?.summary ?? cutKindRow(own?.kind) ?? own?.reason ?? change.description,
      range: { start: at, end: at }, removed: { start: op.start, end: op.end }, replaces: undefined,
      check: own?.check, summary: own?.summary, reason: own?.reason });
    removed += op.end - op.start;
    lastEnd = op.end;
  }
  return result.length ? result : undefined;
}

type Cut = NonNullable<ReturnType<typeof dialogueEdits>>[number];
/** A named time is read to a tenth of a second. */
export const NAMED_SLACK = 0.05;

/**
 * A save's cuts, with those in stretches that meet as one where at most one of the edits it named is at their join. Named
 * once, a cut made in two such steps said half of what it took, and Reject couldn't tell what else to put back (2026-12-16).
 */
function meetingCuts(cuts: Cut[], named: NonNullable<Change["timelineEdits"]>): Cut[] {
  const length = ({ removed }: Cut) => removed.end - removed.start, result: Cut[] = [];
  for (const cut of cuts) {
    const last = result.at(-1), at = cut.range.start;
    const names = named.filter(({ range }) => range.start <= at + NAMED_SLACK && range.end >= at - NAMED_SLACK);
    if (last && Math.abs(last.range.start - at) <= 1e-6 && names.length < 2) {
      result[result.length - 1] = { ...length(cut) > length(last) ? cut : last, range: last.range, removed: { start: last.removed.start, end: cut.removed.end } };
    } else result.push(cut);
  }
  return result;
}

/** Greedily match candidate `(spot, cut)` pairs nearest-first, one cut per spot. */
function matchNearestJoins(pairs: Array<{ spot: number; cut: Cut; off: number }>) {
  pairs.sort((a, b) => a.off - b.off);
  const joins = new Map<number, Cut>();
  const taken = new Set<Cut>();
  for (const { spot, cut } of pairs) {
    if (joins.has(spot) || taken.has(cut)) continue;
    joins.set(spot, cut);
    taken.add(cut);
  }
  return { joins, taken };
}

/**
 * The join each ranged cut was named around. A cut has no playback of its own, so it is often named by the second or
 * so either side of its join: footage that stayed, which the timeline would draw as kept. Each such edit takes the
 * join nearest its middle. One whose range still holds a join no edit took made several cuts, and stays a range.
 */
function rangedJoins(ranges: TimeRange[], kinds: EditKind[], cuts: Cut[]) {
  const multiple = new Map<number, Cut[]>();
  if (!ranges.some((r, spot) => r.end > r.start && kinds[spot] === "cut")) return { joins: new Map<number, Cut>(), multiple };
  // A join an edit named as a point takes is that edit's, found within the same hundredth as namedJoins finds it, so
  // the footage it removed is counted once.
  const claimed = new Set(namedJoins(ranges, cuts).values());
  const free = cuts.filter(cut => !claimed.has(cut));
  const candidates = intervalCandidates(free, cut => cut.range.start, cut => cut.range.start);
  const pairs = ranges.flatMap((range, spot) => range.end > range.start && kinds[spot] === "cut"
    ? candidates(range.start - NAMED_SLACK, range.end + NAMED_SLACK)
      // A cut named with context around a join has that join inside it, not sitting on the far edge of a long clip.
      .filter(cut => (cut.range.start > range.start + NAMED_SLACK && cut.range.start < range.end - NAMED_SLACK) || range.end - range.start <= 3)
      .map(cut => ({ spot, cut, off: Math.abs((range.start + range.end) / 2 - cut.range.start) })) : []);
  const { joins, taken } = matchNearestJoins(pairs);
  for (const { spot, cut } of pairs) if (!taken.has(cut)) {
    const first = joins.get(spot);
    if (first) multiple.set(spot, [first]);
    multiple.get(spot)?.push(cut);
    joins.delete(spot);
  }
  return { joins, multiple };
}

/**
 * The join each edit named as a point is on, among joins read from two versions. The point was named on the finished
 * video and the join found by its frames, so the two can sit a frame apart. Each point takes the join nearest it.
 */
function namedJoins(ranges: TimeRange[], cuts: Cut[]) {
  const candidates = intervalCandidates(cuts, cut => cut.range.start, cut => cut.range.start);
  const pairs = ranges.flatMap((range, spot) => range.start === range.end
    ? candidates(range.start - NAMED_SLACK, range.start + NAMED_SLACK).map(cut => ({ spot, cut, off: Math.abs(range.start - cut.range.start) })) : []);
  return matchNearestJoins(pairs).joins;
}

/**
 * What each edit of a save that left footage out did. A join where footage was left out is a cut. A relocated passage can
 * also have a trim at its edge. A cut is named by its moment, so what the save laid or set over a stretch beside one it
 * named is an edit of its own: B-roll from a cut's join on had no row, and stayed when that cut was rejected (2026-12-17).
 */
function leftOutKinds(ranges: TimeRange[], { kinds, acted }: ReturnType<typeof classifyEdits>, left: Cut[]): EditKind[] {
  const named = new Set(namedJoins(ranges, left).values());
  return kinds.map((kind, spot) => {
    const { start, end } = ranges[spot]!, own = end > start && acted?.has(spot);
    return kind !== "move" && left.some(cut => cut.range.start >= start - NAMED_SLACK && cut.range.start <= end + NAMED_SLACK && !(own && named.has(cut))) ? "cut" : kind;
  });
}

function namedEdits(change: Change, readCuts: () => ReturnType<typeof dialogueEdits>): Change["timelineEdits"] {
  if (change.approvedSpots || change.appliedReview) return;
  // The names an agent gave its edits don't say which cut each is for. Once the editor skipped some, the edits are read from what was applied.
  if (change.timelineEdits?.length && !change.restoredCuts?.length) return change.timelineEdits;
  // Preserve the stored spot identities of older, unnamed proposals. Every cut has its reason, also the ones `cuts` leaves out as skipped.
  const cuts = readCuts();
  if (cuts && change.ops?.length === change.cutReasons?.length) return cuts.map(({ label, range, check, summary, reason }) => ({ label, range, check, summary, reason }));
}

/**
 * The one sweep an already-saved multi-spot whole-video change (for example, a pre-existing change that logged 30
 * individual sound-effect removals in `timelineEdits`) collapses to, as one edit row at spot 0. Undefined while its spots
 * stay rows of their own: one was flagged, the editor kept a spot other than the first, or a later edit replaced a spot
 * after the first. The edit list and rejecting its row both read this, so a row shown whole is rejected whole and a
 * spot shown on its own is rejected alone. `sides` are the versions either side of the change when they can be read;
 * without them the change's steps are read.
 */
export function collapsedSweep(
  change: Change,
  named: Change["timelineEdits"],
  sides: { before: Timeline; after: Timeline } | undefined,
  allChanges: readonly Change[],
): BulkSweep | undefined {
  if (!named || named.length < 3) return;
  if (change.flags?.length || change.leftOut?.joins.length) return;
  if (named.some(e => !!e.check || !!e.replaces)) return;
  const keptSpots = new Set((change.kept ?? []).map(k => k.spot));
  if (keptSpots.size > 0 && !(keptSpots.size === 1 && keptSpots.has(0)) && keptSpots.size < named.length) return;
  const hasLaterSpotReplace = allChanges.some(other => other.id !== change.id && other.state === "approved"
    && !!other.timelineEdits?.some(e => e.replaces?.changeId === change.id && e.replaces.spot > 0));
  if (hasLaterSpotReplace) return;
  return sides
    ? bulkSweepOnly(sides.before, sides.after)
    : bulkSweepFromOps(change.ops, named.map(e => e.range));
}

/** The named edits as the list shows them: a collapsed sweep (`collapsedSweep`) is one row at spot 0. */
function collapsedSweepNamed(
  change: Change,
  named: Change["timelineEdits"],
  sides: { before: Timeline; after: Timeline } | undefined,
  allChanges: readonly Change[],
): Change["timelineEdits"] {
  const sweep = collapsedSweep(change, named, sides, allChanges);
  if (!sweep || !named) return named;
  const title = change.description.trim().replace(/\s+/g, " ").slice(0, 180) || named[0]!.label;
  const reason = change.reason ?? named.find(e => e.reason)?.reason;
  return [{
    label: title,
    ...commonEditKind(named),
    range: { start: sweep.start, end: sweep.end },
    ...(reason && { reason }),
  }];
}

/** Approval validates the selected diff spots in timeline order. Keep their applied ranges and spot indices. */
function approvedNotes(change: Change, applied: Change) {
  if (applied === change || !change.timelineEdits?.length) return;
  if (change.appliedReview) {
    const named = intervalCandidates(change.timelineEdits.filter(e => e.range.start === e.range.end), e => e.range.start, e => e.range.end);
    const joins = intervalCandidates(change.appliedReview.joins.flatMap(j => j.proposedAt === undefined ? [] : [j.proposedAt]), at => at, at => at);
    return change.appliedReview.joins.map(({ proposedAt }) => {
      if (proposedAt === undefined) return;
      const notes = named(proposedAt - NAMED_SLACK, proposedAt + NAMED_SLACK);
      const note = notes.length === 1 ? notes[0] : undefined;
      if (!note || joins(note.range.start - NAMED_SLACK, note.range.start + NAMED_SLACK).length !== 1) return;
      const { label, kind, check, summary, reason } = note;
      if (kind || summary || reason) return { label, kind, check, summary, reason };
    });
  }
  if (!change.approvedSpots) return;
  const approved = new Set(change.approvedSpots);
  const spots = change.ranges.filter((_, index) => approved.has(index));
  if (spots.length !== applied.ranges.length) return;
  const named = intervalCandidates(change.timelineEdits, e => e.range.start, e => e.range.end);
  const proposal = intervalCandidates(change.ranges, r => r.start, r => r.end);
  // A named edit can provide context around a join. A one-to-one match keeps a note with the edit it describes.
  return spots.map(spot => {
    const notes = named(spot.start, spot.end);
    const note = notes.length === 1 ? notes[0] : undefined;
    if (!note || proposal(note.range.start, note.range.end).length !== 1) return;
    const { range, label, kind, check, summary, reason } = note;
    const contained = (range.start <= spot.start && spot.end <= range.end) || (spot.start <= range.start && range.end <= spot.end);
    if (contained && (kind || summary || reason)) return { label, kind, check, summary, reason };
  });
}

/** Find each applied join's matching assessment by its original index or exact range. */
function appliedCutNotes(change: Change) {
  if (!change.appliedReview || !change.cutAssessments?.length) return;
  const byIndex = new Map<number, CutAssessment | undefined>();
  const byRange = new Map<string, CutAssessment | undefined>();
  for (const assessment of change.cutAssessments) {
    const note = !assessment.provisional && assessment.verdict !== "keep" && !assessment.proposes ? assessment : undefined;
    const key = rangeKey(assessment);
    byIndex.set(assessment.index, byIndex.has(assessment.index) ? undefined : note);
    byRange.set(key, byRange.has(key) ? undefined : note);
  }
  return change.appliedReview.joins.map(join => join.reviewIndex === undefined
    ? byRange.get(rangeKey(join.removed)) : byIndex.get(join.reviewIndex));
}

export function namedTimelineEdits(change: Change): Change["timelineEdits"] {
  return namedEdits(change, () => dialogueEdits(change));
}

/**
 * Everything a cut change took out, in the clock of the version it cut (`beforeCut.version` of its edits), and the
 * version holding the result. Undefined when the change did more than remove footage and smooth its joins, unless it
 * built the video and the engine read what it left out.
 */
export function changeRemovals(change: Change): { removed: TimeRange[]; version: string } | undefined {
  if (change.appliedReview) {
    return { removed: change.appliedReview.joins.map(j => j.removed), version: change.appliedVersion ?? change.toVersion };
  }
  const cuts = !change.approvedSpots ? dialogueEdits(change, true) : undefined;
  if (cuts?.length) return { removed: cuts.map(c => c.removed), version: change.toVersion };
  // A change that built the video cut nothing from the version before it. What it left out is in the clock of the
  // version that plays it all, which is the one its edits name as theirs.
  if (!cuts && !change.approvedSpots && change.leftOut?.version && change.leftOut.joins.length) {
    return { removed: change.leftOut.joins.map(j => j.removed), version: change.toVersion };
  }
}

/** Whether a change went in as it was proposed, every part of it, wherever the video was by then. */
const appliedWhole = (change: Change) => !change.approvedSpots && !change.appliedReview && !change.restoredCuts?.length;

/**
 * Whether a change's edits are read where it was made, rather than where it went in. Edits it didn't name are numbered by the
 * places it changed as it went in, and what was said about one is saved under its number. Where those are more or fewer than it
 * was made at, its edits are read where it went in too.
 */
const readAsMade = (change: Change, named: boolean) => appliedWhole(change) &&
  (named || !change.appliedWindows || change.appliedWindows.length === change.ranges.length);

/** The project's files, so an edit that laid a graphic over the picture is told from b-roll. */
export type ProjectFiles = readonly VisualFile[];

/** Updated text written by `updateMarker` ops in `change` for any of `markerIds`, when timeline snapshots aren't loaded. */
function updatedMarkerText(change: Change, markerIds?: readonly string[]): string | undefined {
  if (!markerIds?.length || !change.ops?.length) return;
  const wanted = new Set(markerIds);
  const texts: string[] = [];
  for (const op of change.ops) {
    if (op.op !== "updateMarker" || typeof op.markerId !== "string" || !wanted.has(op.markerId)) continue;
    const text = (op.patch as { text?: unknown } | undefined)?.text;
    if (typeof text === "string" && text.trim() && !texts.includes(text.trim())) texts.push(text.trim());
  }
  return texts.length ? texts.join(" ") : undefined;
}

/** Carry over prior identity, review check, and marker to-do state when `edit` replaces `replaced`. */
function inheritReplacedEdit(edit: SavedEdit, replaced: SavedEdit, skipReview = false, change?: Change) {
  edit.previous = [...replaced.previous, { changeId: replaced.changeId, spot: replaced.spot }];
  if (edit.marker) {
    delete edit.priorMarkers;
  } else {
    const priorMarkers = replaced.marker ? edit.previous.length : replaced.priorMarkers;
    if (priorMarkers) edit.priorMarkers = priorMarkers;
    else delete edit.priorMarkers;
  }
  if (!skipReview && replaced.check && !edit.check) edit.check = REVISED_CHECK;
  if (edit.marker && replaced.todo && (!edit.todo || edit.todo === edit.markerSays)) {
    const rewritten = change && !edit.todo ? updatedMarkerText(change, edit.markerIds) : undefined;
    edit.todo = rewritten ?? replaced.todo;
  }
}

/**
 * Whether a save rebuilt a much shorter cut or excerpt from a longer timeline (such as making a 60 s vertical short on
 * a new version from an 18-minute main edit), rather than cutting footage out of the timeline in place. Treating the
 * minutes of the parent edit left behind as "cuts" turns the short's edits into multi-minute red cut bands on the
 * 18-minute parent timeline (2026-11-29).
 */
function isExcerptRebuild(
  change: Change,
  beforeDur: number,
  afterDur: number,
  lost: ReadonlyArray<{ at: number; removed: TimeRange }>,
  named: Change["timelineEdits"],
): boolean {
  if (change.firstCut) return false;
  if (change.ops?.length && (change.ops.some(op => op.op === "rippleDelete") || change.ops.every(op => op.op === "removeClip"))) return false;
  if (beforeDur <= 0 || afterDur <= 0 || afterDur >= beforeDur * 0.5) return false;
  // Explicit point cuts (start === end) mean the save was cutting the timeline in place.
  if (named?.some(e => e.range.start === e.range.end)) return false;
  let edgeDiscards = 0;
  let largestCut = 0;
  for (const join of lost) {
    const len = join.removed.end - join.removed.start;
    if (len > largestCut) largestCut = len;
    if (join.at <= NAMED_SLACK || join.at >= afterDur - NAMED_SLACK) edgeDiscards += len;
  }
  // Leading/trailing footage left behind dwarfs the new video, or a single skipped stretch is at least twice the new video's length.
  if (edgeDiscards >= afterDur * 2 || largestCut >= afterDur * 2) return true;
  // Or a rebuilt cut under 35% of the parent where Scarlet named ranged segments (none containing an interior cut join)
  // and left behind at least as much edge footage as the new video itself.
  if (afterDur <= beforeDur * 0.35 && edgeDiscards >= afterDur && named?.length) {
    const hasInteriorCut = named.some(e =>
      lost.some(j => j.at > e.range.start + NAMED_SLACK && j.at < e.range.end - NAMED_SLACK));
    if (!hasInteriorCut) return true;
  }
  return false;
}

/** A Keep settles every flag on this edit through the one the editor saw last. */
export function editFlagGroup(change: Change, spot: number, belongs: (taskId: string) => boolean) {
  const flags = change.flags?.filter(f => f.spot === spot && belongs(f.taskId)) ?? [];
  const kept = new Set(change.kept?.filter(k => k.spot === spot).map(k => k.recheck));
  const latest = flags.at(-1);
  const previous = flags.findLastIndex(f => f.at !== latest?.at && kept.has(f.at));
  return { flags: flags.slice(previous + 1), kept: !!latest && kept.has(latest.at), includesNamed: previous < 0 && !kept.has(undefined) };
}

type Entries = Pick<NonNullable<Change["timelineEdits"]>[number], "kind" | "range">[];
type Clocks = NonNullable<Parameters<typeof classifyEdits>[2]>;
type KnownJoins = Parameters<typeof classifyEdits>[3];

/**
 * What a change's steps did at each of its edits: their kinds, the markers they left and the clips they placed. It is
 * all in the change and the versions either side of it. A settled change keeps its last reading, so a list read after
 * the next save works out what that save did and no other.
 */
function readSteps(change: Change, entries: Entries, clocks: Clocks, joins: KnownJoins, named: boolean, placed: boolean, files?: string) {
  const ranges = entries.map(e => e.range);
  const work = () => {
    const classified = classifyEdits(change, ranges, clocks, joins, entries as Change["timelineEdits"]);
    return {
      classified,
      markerIds: named && classified.markers.some(Boolean) ? editMarkerIds(change, ranges, clocks, joins) : undefined,
      placedClips: placed ? editPlacedClips(change, ranges, clocks, joins) : undefined,
    };
  };
  const { before, after, fps, excerpt } = clocks;
  if (!isSettled(change) || (before && !isSettled(before)) || (after && !isSettled(after))) return work();
  const asked = JSON.stringify([entries.map(e => [e.range, e.kind]), joins?.map(j => [j.range, j.facet]), before?.version, after?.version, fps, excerpt, named, placed]);
  const last = reading(change, "steps", (): { asked?: string; files?: string; read?: ReturnType<typeof work> } => ({}));
  if (!last.read || last.asked !== asked || last.files !== files) Object.assign(last, { asked, files, read: work() });
  return last.read!;
}

/** Synchronous callers use the same steps as readers that pause between large edits. */
export function finishReview<T>(steps: Generator<void, T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** Project the conversation's changes into distinct edit identities before translating their times. */
export function savedEdits(...args: Parameters<typeof savedEditSteps>): SavedEdit[] {
  return finishReview(savedEditSteps(...args));
}

export function* savedEditSteps(thread: Pick<Thread, "changes"> & Partial<Pick<Thread, "tasks" | "flagged">>, visible: (version: string) => boolean, read?: (version: string) => Timeline | undefined, fps = 30, media?: ProjectFiles, projectChanges?: readonly Change[]) {
  const edits: SavedEdit[] = [];
  // The doubts this request's runs raised about an edit already in the video (`Change.flags`).
  const runs = new Set(thread.tasks?.map(t => t.id));
  // A change that put a rejected edit back: the engine's own says so, and one Scarlet made was asked for by the ×.
  const rejections = new Set(thread.tasks?.filter(isRejectRequest).map(t => t.id));
  const rejects = (change: Change) => !!change.rejects || (!!change.taskId && rejections.has(change.taskId));
  const flagsOn = (change: Change, spot: number) => change.flags?.length ? editFlagGroup(change, spot, id => runs.has(id)) : undefined;
  const raise = (edit: SavedEdit, group: ReturnType<typeof flagsOn>, own = true) => {
    const latest = group?.flags.at(-1);
    if (!group || !latest) return;
    const named = own && group.includesNamed && edit.check && !group.flags.some(f => f.check === edit.check) ? [{ check: edit.check }] : [];
    edit.savedChecks = [...named, ...group.flags];
    edit.check = latest.check;
    edit.recheck = latest.at;
  };
  // What a file is, as far as an edit that laid it over the picture goes (`laidFiles`).
  const files = media && JSON.stringify(media.map(file => [file.id, file.kind, visualKind(file)]));
  let projectById: Map<string, Change> | undefined;
  const getById = () => {
    if (!projectChanges) return undefined;
    if (!projectById) projectById = new Map(projectChanges.map(c => [c.id, c]));
    return projectById;
  };
  const markerSpots = new Map<string, boolean[] | null>();
  const isMarkerRef = (ref: EditRef): boolean => {
    const byId = getById();
    const prev = byId?.get(ref.changeId);
    if (!prev || prev.approvedSpots || prev.appliedReview || prev.restoredCuts?.length || !prev.ops?.length) return false;
    let flags = markerSpots.get(prev.id);
    if (flags === undefined) {
      const named = prev.timelineEdits;
      const clocks = read
        ? { before: read(prev.fromVersion), after: read(prev.toVersion), media, fps }
        : { media, fps };
      const unlisted = unlistedTodoMarkers(prev, clocks);
      if (!named?.length && !unlisted.length) {
        flags = null;
      } else {
        const ranges = named ? named.map(e => e.range) : [];
        const classified = ranges.length ? classifyEdits(prev, ranges, clocks) : undefined;
        flags = ranges.map((_, spot) => !!classified?.markers[spot] && classified.kinds[spot] === "other" &&
          !prev.leftOut?.joins.some(j => j.at >= ranges[spot]!.start - NAMED_SLACK && j.at <= ranges[spot]!.end + NAMED_SLACK));
        for (const todo of unlisted) flags[todo.spot] = true;
      }
      markerSpots.set(prev.id, flags);
    }
    return !!flags?.[ref.spot];
  };
  // An edit another request made comes first, as it was in the video before this request's own: a revision this
  // request then makes of it takes its place. So does one its own request or any other made since (`replaces`): the
  // list shows the edit as it is now, never a version that has left the video.
  for (const change of thread.flagged ?? []) {
    yield;
    for (const edit of savedEdits({ changes: [change] }, visible, read, fps, media, projectChanges)) {
      const replaces = change.timelineEdits?.[edit.spot]?.replaces;
      const prior = replaces ? edits.findIndex(e => matchesEdit(e, replaces)) : -1;
      const group = flagsOn(change, edit.spot);
      if (prior < 0 && !group?.flags.length) continue;
      raise(edit, group, false);
      edit.elsewhere = true;
      if (prior < 0) {
        edits.push(edit);
        continue;
      }
      inheritReplacedEdit(edit, edits[prior]!, skipsAutomaticReview(change), change);
      edits[prior] = edit;
    }
  }
  for (const change of thread.changes) {
    const appliedVersion = change.appliedVersion ?? change.toVersion;
    if (change.state !== "approved" || !visible(appliedVersion)) continue;
    yield;
    const dialogue = !change.approvedSpots && !change.appliedReview ? dialogueEdits(change) : undefined;
    const rawNamed = namedEdits(change, () => dialogue);
    // A save applied whole is read on the clock it was made on, even where it went in on a video that had moved: the
    // times it names, those in its steps and the joins it left out are all on that clock.
    const own = readAsMade(change, !!rawNamed);
    const applied = own ? change : appliedReviewChange(change);
    // A save of the whole video has no steps to read. What it took out and put back is read from the versions either side.
    // A change that built the video from the pieces to keep never had the rest on its timeline. The engine read what
    // it left out between them once it was applied, with a version that plays it.
    // A change that took its footage out as cuts, with or without the fades that smooth them, is read from those.
    const steps = dialogue ?? (!change.approvedSpots && !change.appliedReview ? dialogueEdits(change, true) : undefined);
    const rippled = steps && meetingCuts(steps, rawNamed ?? []);
    // What a save took out doesn't depend on how Scarlet made it or on its naming its edits: one model names every
    // cut, another saves the video with one sentence about it, another trims and moves clips step by step. A save
    // nothing else reads is read from the versions either side of it (2026-11-23).
    const unnamed = !rawNamed && !dialogue && !change.approvedSpots && !change.appliedReview;
    // A first cut saved whole names no edits: every stretch of the recording it left out is one of its cuts, and they
    // are all it did. Listed as one row for the whole video, Matt's 28-minute recording cut to 15 showed none of its
    // 104 cuts and the request said 20 s had come out (2026-11-23).
    const whole = unnamed && !rippled && !!change.firstCut && !change.ops?.length;
    const rawBuilt = (rawNamed || unnamed) && !rippled && change.leftOut?.version && change.leftOut.joins.length
      ? { version: change.leftOut.version, joins: change.leftOut.joins } : undefined;
    // A save of the whole video has no steps to read. What it took out and put back is read from the versions either side.
    const saved = (rawNamed || unnamed) && !rippled && read ? { before: read(change.fromVersion), after: read(change.toVersion) } : undefined;
    const sides = saved?.before && saved.after ? { before: saved.before, after: saved.after } : undefined;
    const named = collapsedSweepNamed(change, rawNamed, sides, projectChanges ?? thread.changes);
    const savedRanges = named && change.ranges.length ? mergeRanges(change.ranges, NAMED_SLACK) : undefined;
    const beforeDur = sides ? timelineDuration(sides.before) : 0;
    const afterDur = sides ? timelineDuration(sides.after) : 0;
    const builtExcerpt = !!rawBuilt && !!sides && isExcerptRebuild(change, beforeDur, afterDur, rawBuilt.joins, named);
    const built = builtExcerpt ? undefined : rawBuilt;
    // A take swapped for another took nothing out to join: the new take is where the old one was. A sliver read at its
    // edge is the swap. Matt's “Used your Claude opening” put his second opening in place of the first, and read as a
    // cut of “deal.” that opened on the whole recording with 19 minutes shaded and played 3 s (2026-11-29).
    const swaps = sides && !built ? replacedStretches(sides.before, sides.after, fps) : [];
    const inSwap = (at: number, removed: TimeRange) => swaps.some(s => at >= s.after.start - NAMED_SLACK && at <= s.after.end + NAMED_SLACK &&
      removed.start >= s.before.start - NAMED_SLACK && removed.end <= s.before.end + NAMED_SLACK);
    const lost = sides && !built ? removedJoins(sides.before, sides.after, fps).filter(join => !inSwap(join.at, join.removed)) : undefined;
    // A save made of steps is read so only when they took footage out and left the video shorter: its edits are
    // otherwise read from the steps. Steps that slide a picture a few frames to sit with its sound took nothing out.
    const shorter = sides && !built && afterDur < beforeDur - 0.5 / fps;
    const excerpt = builtExcerpt || (!!sides && !built && isExcerptRebuild(change, beforeDur, afterDur, lost!, named));
    const found = sides && !built && !excerpt && (!change.ops?.length || (lost!.length && shorter)) ? sides : undefined;
    // What the change says it did is about the footage it placed ("Kept the complete opening"), so a stretch it left
    // out and named nothing for goes by what it is.
    const taken = (found ? lost : built?.joins)?.map((join): Cut => ({ label: built || unnamed ? LEFT_OUT : change.description,
      range: { start: join.at, end: join.at }, removed: join.removed, replaces: undefined }));
    const returned = taken && found ? removedJoins(found.after, found.before, fps).map(join => join.removed) : undefined;
    const cuts = rippled ?? taken;
    const removals = new Map(cuts?.map(cut => [cut.range.start, cut]));
    const reasons = change.appliedReview && reviewReasons(change, change.appliedReview.joins);
    const summaries = change.appliedReview && reviewCutSummaries(change, change.appliedReview.joins);
    const kindRows = change.appliedReview && reviewKindRows(change, change.appliedReview.joins);
    const cutNotes = appliedCutNotes(change);
    const approved = approvedNotes(change, applied);
    const entries = named ?? (whole && built ? [] : applied.ranges).map((range, index) => {
      const plannedReasons = reasons?.[index];
      const planned = plannedReasons?.join(" · ");
      const reason = planned && (change.cutReasons || planned !== change.description) ? planned : undefined;
      const assessment = cutNotes?.[index]?.reason;
      const note = approved?.[index];
      const summary = cutNotes?.[index]?.summary ?? summaries?.[index] ?? note?.summary;
      const combined = reason && assessment && !plannedReasons?.includes(assessment)
        ? `${reason}${/[.!?]$/.test(reason) ? " " : ". "}${assessment}` : reason ?? assessment;
      return { range, kind: note?.kind, label: note?.label ?? summary ?? kindRows?.[index] ?? (planned || change.description), summary, reason: combined ?? note?.reason,
        check: note?.check, replaces: undefined };
    });
    // Prefer the explicit replacement so other edits in the same save stay as they were. Some requests
    // return just the new result without naming the earlier edit, including cuts read from the footage.
    const adjustment = isHandAdjustment(change) && !rejects(change);
    const manual = !!change.manualRevision && !rejects(change) && !change.appliedReview && !change.approvedSpots;
    const skipReview = skipsAutomaticReview(change);
    const manualReplacement = manual && !skipReview;
    const unlinked = manual && !!change.taskId && !entries.some(e => e.replaces);
    const reviewResult = unlinked && !skipReview;
    // An unlinked save can fold back into the same row. Retire just the earlier automatic request
    // for this target, leaving explicit questions, flags and to-dos on the timeline.
    if (unlinked && skipReview && (entries.length || cuts?.length)) {
      const { changeId, editIndex } = thread.tasks?.find(t => t.id === change.taskId)?.context ?? {};
      const previous = changeId && editIndex !== undefined ? edits.find(edit => matchesEdit(edit, { changeId, spot: editIndex })) : undefined;
      if (previous && automaticRevisionCheck(previous)) delete previous.check;
    }
    const ranges = entries.map(e => e.range);
    // A pure pass already computed the joins on its finished clock. Skipped calls are absent from that list.
    const rippleJoins = dialogue && !change.restoredCuts?.length ? dialogue : undefined;
    const clocks = !rippleJoins && read
      ? { before: read(own ? change.fromVersion : change.appliedOnto ?? change.fromVersion), after: read(own ? change.toVersion : appliedVersion), media, fps, ...(excerpt && { excerpt: true }) }
      : { media, fps, ...(excerpt && { excerpt: true }) };
    const joinsForClassify = rippleJoins ?? (taken && returned && [...taken,
      ...returned.map(range => ({ range, facet: "restore" as const }))]);
    const { classified, markerIds: markerIdsBySpot, placedClips: placedClipsBySpot } =
      readSteps(change, entries, clocks, joinsForClassify, !!named, !rippleJoins && !!change.ops?.length, files);
    const fromSteps = classified.kinds;
    // An edit named over a swapped take is that swap: it took nothing out to join, and Before plays the take it replaced.
    const swapped = (range: TimeRange) => found && swaps.some(s => range.end > range.start
      ? Math.min(range.end, s.after.end) - Math.max(range.start, s.after.start) > NAMED_SLACK
      : range.start > s.after.start + NAMED_SLACK && range.start < s.after.end - NAMED_SLACK);
    const kinds = (built && taken ? leftOutKinds(ranges, classified, taken) : fromSteps).map((kind, spot) => swapped(ranges[spot]!) ? "other" : kind);
    const ranged = named && cuts ? rangedJoins(ranges, kinds, cuts) : undefined;
    // A spot read as a cut took footage out there, whatever markers it also left.
    const marked = named ? classified.markers.map((marker, spot) => marker && kinds[spot] === "other") : [];
    // A cut named at a point is the join nearest it: an agent names times to the hundredth, and the join its removals
    // made can fall between ("271.28" for 271.2833), which read the cut as some other edit.
    const atJoin = taken?.length ? namedJoins(ranges, taken) : (named || own) && rippled?.length ? namedJoins(ranges, rippled) : undefined;
    const beforeVersion = change.appliedReview?.originalVersion ?? built?.version ?? change.fromVersion;
    /**
     * A new version of a cut is still that cut. It says all that its versions took out between them and is still out where
     * it is. It said what the last of them took, or that footage was put back where that one gave some of it back, and
     * Reject put back no more than that (2026-12-16).
     */
    const reviseCut = (edit: SavedEdit, replaced: SavedEdit) => {
      const earlier = replaced.versionsTook ?? (replaced.beforeCut && [replaced.beforeCut]), after = earlier && read?.(edit.version);
      if (!after) return;
      if (edit.affected || (edit.versionsTook && !edit.beforeCut)) {
        edit.versionsTook = [...earlier, ...edit.versionsTook ?? []];
        return;
      }
      const near = { start: edit.range.start - 2 / fps, end: edit.range.end + 2 / fps };
      const took = edit.beforeCut ? [edit.beforeCut] : !sides ? []
        : leftOutNear(after, near, unplayedRanges(sides.before, sides.after, fps).map(removed => ({ version: change.fromVersion, removed })), read!, fps);
      edit.versionsTook = [...earlier, ...took];
      // A frame or two given back is too little to read as footage put back, and a save that only adjusts cuts can leave this one as it was.
      const gaveBack = () => !!sides && !edit.marker && ((!!change.ops?.length && change.ops.every(op => op.op === "adjustCut")) || unplayedRanges(sides.after, sides.before, fps).some(r => r.start <= near.end && r.end >= near.start));
      // One that put some back on one side and took more on the other reads as a swap. A zoom or a level on the join is another kind of edit.
      const isCut = !!edit.beforeCut || edit.kind === "restore" || ((edit.kind === "cut" || edit.kind === "other") && (took.length > 0 || gaveBack()))
        || (!took.length && (edit.kind === "audio" || edit.kind === "zoom" || edit.kind === "reframe"));
      const whole = isCut ? versionsCut(after, near, edit.versionsTook, read!, fps, !edit.beforeCut) : undefined;
      if (whole && (!edit.beforeCut || whole.cut.removed.end - whole.cut.removed.start > edit.beforeCut.removed.end - edit.beforeCut.removed.start + 0.5 / fps)) {
        Object.assign(edit, { kind: "cut", range: { start: whole.at, end: whole.at }, beforeCut: whole.cut });
        delete edit.putBack;
        delete edit.still;
      }
    };
    const shown = new Map<Cut, SavedEdit>();
    const coveredMarkerIds = new Set<string>();
    for (const [spot, item] of entries.entries()) {
      // A revision that only took footage out inside an edit that wasn't a cut is still that edit: trimming a black frame
      // off the end of an inserted sponsor segment read as a one-frame cut at its end, and the segment left the list,
      // with nothing in the chat to open it by (2026-11-23).
      const trimmedOf = item.replaces ? edits.find(e => matchesEdit(e, item.replaces!)) : undefined;
      const trimmed = !!trimmedOf && !trimmedOf.beforeCut && trimmedOf.kind !== "cut" && kinds[spot] === "cut" && item.range.end > item.range.start;
      const joined = trimmed ? undefined : ranged?.joins.get(spot) ?? atJoin?.get(spot);
      const range = joined?.range ?? item.range;
      const edit: SavedEdit = { changeId: change.id, spot, label: item.label, range,
        version: named || own ? change.toVersion : appliedVersion, previous: [], ...(named && change.timelineEdits?.length && { named: true }) };
      const check = "check" in item ? item.check : undefined;
      if (check) edit.check = check;
      const sameSpot = cuts?.[spot];
      const cut = joined ?? (sameSpot?.range.start === range.start ? sameSpot : removals.get(range.start));
      const summary = item.summary ?? cut?.summary;
      if (summary) edit.summary = summary;
      const reason = item.reason ?? cut?.reason ?? change.reason;
      if (reason) edit.reason = reason;
      raise(edit, flagsOn(change, spot));
      // Two things Scarlet named on the one join are one cut: its row says both, and the footage is counted once.
      const shared = built && !joined && kinds[spot] === "cut" && taken ? taken.find(cut => shown.has(cut) &&
        cut.range.start >= item.range.start - NAMED_SLACK && cut.range.start <= item.range.end + NAMED_SLACK) : undefined;
      const first = shared && shown.get(shared);
      if (first && !item.replaces) {
        if (summary && summary !== first.summary) first.summary = first.summary ? `${first.summary} ${summary}` : summary;
        if (reason && reason !== first.reason) first.reason = first.reason ? `${first.reason} ${reason}` : reason;
        if (check && !first.check) first.check = check;
        continue;
      }
      if (built && joined) shown.set(joined, edit);
      // A save of the whole video, or of cuts alone: the join an edit is named on, as a point or a stretch, is that edit's.
      else if ((found || rippled) && cut && (joined || edit.beforeCut || range.start === range.end)) shown.set(cut, edit);
      const removed = change.appliedReview?.joins[spot]?.removed ?? cut?.removed;
      if (removed && range.start === range.end) edit.beforeCut = { version: beforeVersion, removed };
      const kind = edit.beforeCut ? "cut" : trimmed ? trimmedOf.kind : kinds[spot];
      if (kind) edit.kind = kind;
      // A sweep or a single description of several cuts still has one card. Keep the exact places
      // so a timeline overview needn't paint the untouched footage between them.
      const multiple = !trimmed && !joined && ranged?.multiple.get(spot);
      if (multiple) {
        edit.affected = multiple.map(c => ({ ...c.range, kind: "cut", removedSeconds: c.removed.end - c.removed.start }));
        edit.versionsTook = multiple.map(({ removed }) => ({ version: beforeVersion, removed }));
      }
      else if (rawNamed && named !== rawNamed) edit.affected = rawNamed.map(part => ({ ...part.range, kind: part.kind ?? kind }));
      else if (savedRanges && !trimmed && !joined && !edit.beforeCut && !marked[spot] && range.end > range.start) {
        const touched = savedRanges.flatMap(part => {
          const start = Math.max(range.start, part.start), end = Math.min(range.end, part.end);
          return end > start + 1e-6 ? [{ start, end, ...(kind && { kind }), split: true as const }] : [];
        });
        if (touched.length > 1) edit.affected = touched;
      }
      const inside = trimmed ? cuts?.filter(({ range: { start } }) => start >= range.start - NAMED_SLACK && start <= range.end + NAMED_SLACK) : undefined;
      // It isn't a cut, but one made of it later is to have what this one took out of it too.
      if (inside?.length) edit.versionsTook = inside.map(({ removed }) => ({ version: beforeVersion, removed }));
      const within = rippled && (multiple || inside);
      if (within) for (const cut of within) shown.set(cut, edit);
      if (kind === "zoom" || kind === "reframe") edit.framing = classified.framing?.get(spot);
      const around = "before" in clocks && clocks.before && clocks.after ? { before: clocks.before, after: clocks.after } : undefined;
      if (!named && change.ops?.length && !edit.beforeCut && kind !== "cut" && around && playsSame(around.before, around.after, range, fps)) edit.quiet = true;
      if (marked[spot] && !edit.beforeCut) {
        edit.marker = true;
        const markerIds = markerIdsBySpot?.[spot];
        if (markerIds?.length) {
          edit.markerIds = markerIds;
          for (const id of markerIds) coveredMarkerIds.add(id);
        }
        if (classified.reviewMoments?.has(spot) && edit.check) {
          // A requested moment has a marker to follow the footage, but nothing to add.
          edit.onlyCheck = true;
        } else {
          const todo = edit.check ?? classified.asks[spot];
          if (todo) edit.todo = todo;
          if (!edit.check && todo && !classified.restated[spot]) edit.markerSays = todo;
        }
      } else if (!edit.beforeCut) {
        const placedClips = placedClipsBySpot?.[spot];
        if (placedClips?.length) {
          edit.placedClips = placedClips;
          if (placedClips.every(p => !!p.range)) {
            const origStart = Math.min(...placedClips.map(p => p.range!.start));
            const origEnd = Math.max(...placedClips.map(p => p.range!.end));
            if (Math.abs(origStart - range.start) <= 0.5 && Math.abs(origEnd - range.end) <= 0.5) edit.placedSpan = true;
          }
        }
      }
      if (found && edit.named && kind === "other" && !edit.marker && range.start === range.end) edit.still = true;
      if (named && classified.nothing[spot] && kind === "other" && !edit.marker && edit.check) edit.onlyCheck = true;
      // Only a save that took footage out at the point can have moved a cut's join there. A punch-in or a title named on a
      // join changed no footage, and is an edit of its own. A save made of steps that left footage out at the join (`built`)
      // moved it too: on Matt's pass a later save rolled the edges of six cuts it had made, “Extend end of ‘subscription.’”,
      // and each cut showed twice, the first still flagged and playing its old clipped join (2026-11-20).
      if (!item.replaces && (found || built) && edit.named && range.start === range.end && edit.beforeCut) edit.resaved = true;
      const back = edit.named && kind === "restore" ? returned?.filter(r => r.start <= range.end + NAMED_SLACK && r.end >= range.start - NAMED_SLACK) : undefined;
      if (back?.length) edit.putBack = { start: Math.min(...back.map(r => r.start)), end: Math.max(...back.map(r => r.end)) };
      const prior = item.replaces
        ? edits.findIndex(e => matchesEdit(e, item.replaces!))
        : edit.marker && edit.markerIds?.length
          ? edits.findIndex(e => !e.rejected && e.marker && e.changeId !== change.id && !!e.markerIds?.length
            && e.markerIds.every(id => edit.markerIds!.includes(id)))
          : edit.placedClips?.length
            ? edits.findIndex(e => !e.rejected && !e.marker && e.changeId !== change.id && !!e.placedClips?.length
              && e.placedClips.every(p => p.mediaId !== undefined
                && edit.placedClips!.some(n => n.id === p.id && n.mediaId !== undefined && n.mediaId !== p.mediaId)))
            : -1;
      if (prior >= 0) {
        const replaced = edits[prior]!;
        const isRejected = rejects(change);
        inheritReplacedEdit(edit, replaced, isRejected || skipReview, change);
        if (!isRejected) reviseCut(edit, replaced);
        // Keep the original note, check and kind when the editor moves an edge.
        if (adjustment) {
          if (replaced.reason && !edit.reason) edit.reason = replaced.reason;
          if (replaced.summary && !edit.summary) edit.summary = replaced.summary;
          if (replaced.check && !edit.savedChecks && !(skipReview && automaticRevisionCheck(replaced))) {
            edit.check = replaced.check;
            edit.savedChecks = replaced.savedChecks;
            edit.recheck = replaced.recheck;
          }
          // Dragging its start moves its level or motion keys along, which reads as a level or a framing change of its own.
          if (replaced.kind && !edit.beforeCut && !replaced.beforeCut && (replaced.kind !== "other" || !edit.kind)) {
            edit.kind = replaced.kind;
            if (edit.kind !== "zoom" && edit.kind !== "reframe") delete edit.framing;
          }
        }
        // A rejected edit keeps its own words on its row, which then says it was rejected: nothing is left to check.
        if (isRejected) {
          edit.rejected = true;
          // The engine's own put-back is named as the row was when the editor rejected it, which for a cut is the words
          // beside it (`cutRowWords`): the saved label would turn its row back into "Shortened a pause". What Scarlet
          // put back, it named itself ("Restored…"), so that one reads as the edit it took out.
          if (!change.rejects) edit.label = replaced.label;
          if (replaced.summary) edit.summary = replaced.summary; else delete edit.summary;
          if (replaced.reason) edit.reason = replaced.reason; else delete edit.reason;
          if (replaced.check || replaced.wasCheck) edit.wasCheck = true;
          delete edit.check;
          delete edit.savedChecks;
        }
        edits[prior] = edit;
      } else {
        if (item.replaces) {
          // Cross-thread replacement: carry the replaced edit's lineage and review/to-do state when needed.
          const byId = getById();
          const chain: EditRef[] = [];
          const seen = new Set<string>();
          let cur: EditRef | undefined = item.replaces;
          while (cur) {
            const k = `${cur.changeId}:${cur.spot}`;
            if (seen.has(k)) break;
            seen.add(k);
            chain.unshift(cur);
            cur = byId?.get(cur.changeId)?.timelineEdits?.[cur.spot]?.replaces;
          }
          edit.previous = chain;
          if (!edit.marker && byId) {
            for (let i = chain.length - 1; i >= 0; i--) {
              if (isMarkerRef(chain[i]!)) { edit.priorMarkers = i + 1; break; }
            }
            if (!rejects(change)) {
              const changes = [...new Set(chain.map(ref => ref.changeId))].flatMap(id => byId.get(id) ?? []);
              const replaced = savedEdits({ changes }, visible, read, fps, media, projectChanges).find(e => matchesEdit(e, item.replaces!));
              if (replaced) reviseCut(edit, replaced);
            }
          }
          const prevChange = byId?.get(item.replaces.changeId);
          const prevItem = prevChange?.timelineEdits?.[item.replaces.spot];
          const prevTodo = !prevItem && prevChange ? unlistedTodos(prevChange, read, fps, media).find(t => t.spot === item.replaces!.spot) : undefined;
          const prevFlagged = !!prevItem?.check || !!prevTodo || (prevChange?.flags ?? []).some(f => f.spot === item.replaces!.spot);
          if (edit.marker) {
            const prevText = prevItem?.check ?? prevTodo?.text;
            if (prevText && (!edit.todo || edit.todo === edit.markerSays)) edit.todo = prevText;
          } else if (!skipReview && !rejects(change) && prevFlagged && !edit.check) {
            edit.check = REVISED_CHECK;
          }
        }
        edits.push(edit);
      }
      // A marker left for the editor asks them to do something, so it waits on them until they say it's done.
      if (edit.marker && !edit.check && edit.todo) edit.check = edit.todo;
      if (!edit.check && (reviewResult || (item.replaces && manualReplacement))) edit.check = REVISED_CHECK;
    }
    // The stretches it left out that Scarlet named no edit for are cuts all the same, listed after the ones it named.
    // So are the ones a save of the whole video took out: a first pass that rewrote the timeline to tighten the dialogue
    // named ten edits for some two hundred joins, and the rest could not be opened, revised or undone (2026-11-16).
    // One of those where an earlier cut already joins moved that cut's join, and is that cut (`resaved`).
    let nextSpot = entries.length;
    const listUnnamed = (cuts: Cut[]) => {
      for (const cut of cuts) {
        if (shown.has(cut)) continue;
        const edit: SavedEdit = { changeId: change.id, spot: nextSpot++, label: LEFT_OUT, range: cut.range, version: change.toVersion, previous: [],
          beforeCut: { version: beforeVersion, removed: cut.removed }, kind: "cut", ...(change.reason && { reason: change.reason }),
          ...(found && { resaved: true }) };
        raise(edit, flagsOn(change, edit.spot));
        if (!edit.check && reviewResult) edit.check = REVISED_CHECK;
        edits.push(edit);
      }
    };
    if ((built || found) && taken) listUnnamed(taken);
    // Any unresolved to-do marker added alongside other ops (for example placing a sponsor segue and marking where the
    // sponsor clip goes in the same save) still surfaces as its own To-do row in Needs review even if the save didn't
    // list a dedicated marker entry for it.
    if (!change.approvedSpots && !change.appliedReview && !rejects(change) && change.ops?.length) {
      const todos = addedTodoMarkers(change.ops);
      if (todos.length) {
        const afterTl = "after" in clocks ? clocks.after : undefined;
        for (const todo of todos) {
          if (coveredMarkerIds.has(todo.id)) continue;
          if (afterTl && !afterTl.markers.some(m => m.id === todo.id && m.kind === "todo" && !m.resolved)) continue;
          const edit: SavedEdit = {
            changeId: change.id,
            spot: nextSpot++,
            label: todo.label,
            range: todo.range,
            version: named || appliedWhole(change) ? change.toVersion : appliedVersion,
            previous: [],
            kind: "other",
            marker: true,
            markerIds: [todo.id],
            todo: todo.text,
            check: todo.text,
          };
          raise(edit, flagsOn(change, edit.spot));
          edits.push(edit);
        }
      }
    }
    // So are the ones a save made of cuts alone named nothing for (2026-12-16). They come after its to-dos, which older
    // projects have saved by their number.
    if (rippled) listUnnamed(rippled);
  }
  return edits;
}

/**
 * Marker IDs superseded by `other`'s ops: re-added, removed, resolved, changed away from a to-do, or taken over by a
 * marker edit of its own. Ripple-only `updateMarker` ops beside an unrelated cut keep the open to-do listed.
 */
function supersededMarkerIds(other: Change, active: ReadonlySet<string>, read?: (version: string) => Timeline | undefined): string[] {
  const ids = new Set<string>();
  const openUpdated = new Map<string, TimeRange | undefined>();
  for (const op of (other.ops ?? []) as Array<{ op?: string; markerId?: unknown; marker?: { id?: unknown }; patch?: Record<string, unknown> }>) {
    if (op.op === "addMarker" && typeof op.marker?.id === "string" && active.has(op.marker.id)) {
      ids.add(op.marker.id);
    } else if (op.op === "removeMarker" && typeof op.markerId === "string" && active.has(op.markerId)) {
      ids.add(op.markerId);
    } else if (op.op === "updateMarker" && typeof op.markerId === "string" && active.has(op.markerId)) {
      const patch = op.patch;
      if (patch?.resolved === true || (patch?.kind !== undefined && patch.kind !== "todo")) ids.add(op.markerId);
      else if (typeof patch?.time === "number") openUpdated.set(op.markerId, { start: patch.time, end: typeof patch.end === "number" && patch.end > patch.time ? patch.end : patch.time });
      else openUpdated.set(op.markerId, openUpdated.get(op.markerId));
    }
  }
  if (openUpdated.size) {
    const named = namedTimelineEdits(other);
    const own = readAsMade(other, !!named);
    const applied = own ? other : appliedReviewChange(other);
    const ranges = named ? named.map(e => e.range) : applied.ranges;
    if (ranges.length) {
      const clocks = read
        ? { before: read(own ? other.fromVersion : other.appliedOnto ?? other.fromVersion), after: read(own ? other.toVersion : other.appliedVersion ?? other.toVersion) }
        : {};
      const classified = classifyEdits(other, ranges, clocks);
      if (classified.markers.some(Boolean)) {
        const markerIds = editMarkerIds(other, ranges, clocks);
        for (let i = 0; i < ranges.length; i++) {
          const spotRange = ranges[i]!;
          if (!classified.markers[i] || named?.[i]?.kind === "cut") continue;
          for (const id of markerIds[i] ?? []) {
            if (!openUpdated.has(id)) continue;
            const at = openUpdated.get(id);
            if (!at || (at.end >= spotRange.start - NAMED_SLACK && at.start <= spotRange.end + NAMED_SLACK)) ids.add(id);
          }
        }
      }
    }
  }
  return [...ids];
}

/**
 * Drop edits that a later visible approved change on the working cut has superseded:
 * - Any edit explicitly replaced (`replaces`) by an active change outside this thread.
 * - Any marker edit whose marker(s) were all removed, resolved, changed away from a to-do, or taken over by a
 *   marker edit of a strictly later active change (even without `replaces`, such as updating B-roll To-dos from a
 *   follow-up request). Ripple-only time shifts beside an unrelated cut leave open to-dos alone.
 * - Any clip-placement edit whose placed clip(s) were all removed, disabled, or switched to a different media file
 *   by strictly later active changes (even without `replaces`, such as a follow-up replacing a graphic or B-roll clip).
 */
export function filterSupersededEdits(...args: Parameters<typeof filterSupersededEditSteps>): SavedEdit[] {
  return finishReview(filterSupersededEditSteps(...args));
}

export function* filterSupersededEditSteps(
  edits: SavedEdit[],
  thread: Pick<Thread, "changes"> & Partial<Pick<Thread, "flagged">>,
  visible: (version: string) => boolean,
  projectChanges: readonly Change[] | undefined,
  isAfter: (candidate: Change, origin: Change) => boolean,
  read?: (version: string) => Timeline | undefined,
  mutationsOf = clipMutations,
): Generator<void, SavedEdit[]> {
  if (!edits.length) return edits;
  // A framing edit follows the very same clip identities through later moves, splits and removals as a placement.
  edits = edits.map(edit => edit.framing ? { ...edit, placedClips: edit.framing.map(({ clip }) => ({ id: clip.id, mediaId: clip.mediaId })) } : edit);
  const allChanges = projectChanges ?? [...thread.changes, ...(thread.flagged ?? [])];
  if (!allChanges.length) return edits;
  const ownChangeIds = new Set([...thread.changes.map(c => c.id), ...(thread.flagged ?? []).map(c => c.id)]);
  const changeById = new Map<string, Change>();
  for (const c of allChanges) changeById.set(c.id, c);
  for (const c of thread.changes) changeById.set(c.id, c);
  for (const c of thread.flagged ?? []) changeById.set(c.id, c);
  const activeChanges = allChanges.filter(c => c.state === "approved" && !c.revertsVersion && visible(c.appliedVersion ?? c.toVersion));
  const replacedByOutside = new Map<string, Change[]>();
  const markerTouches: Array<{ change: Change; ids: string[] }> = [];
  const mutationsByChange = new Map<string, ClipMutations>();
  const activeMarkerIds = new Set(edits.flatMap(e => !e.rejected && e.marker && e.markerIds?.length ? e.markerIds : []));
  const markerOrigins = [...new Set(edits.flatMap(e => !e.rejected && e.marker && e.markerIds?.length ? [changeById.get(e.changeId)] : []).filter((c): c is Change => !!c))];
  const clipOrigins = [...new Set(edits.flatMap(e => !e.rejected && e.placedClips?.length ? [changeById.get(e.changeId)] : []).filter((c): c is Change => !!c))];
  const afterAny = (other: Change, origins: Change[]) => origins.some(origin => other.id !== origin.id && isAfter(other, origin));
  let hasFullTimelineSaves = false;
  for (const other of activeChanges) {
    yield;
    if (!ownChangeIds.has(other.id)) {
      for (const item of other.timelineEdits ?? []) {
        if (item.replaces) {
          const key = `${item.replaces.changeId}:${item.replaces.spot}`;
          const list = replacedByOutside.get(key);
          if (list) list.push(other);
          else replacedByOutside.set(key, [other]);
        }
      }
    }
    const ids = activeMarkerIds.size && afterAny(other, markerOrigins) && other.ops?.length
      ? supersededMarkerIds(other, activeMarkerIds, read)
      : [];
    if (read && !other.ops?.length && afterAny(other, markerOrigins)) {
      // A snapshot can finish a to-do without a removeMarker or updateMarker operation.
      // Rippled marker times alone don't finish it.
      const before = read(other.appliedOnto ?? other.fromVersion), after = read(other.appliedVersion ?? other.toVersion);
      if (before && after && before.markers !== after.markers) {
        const now = new Map(after.markers.map(m => [m.id, m]));
        for (const marker of before.markers) {
          const next = now.get(marker.id);
          if (!next || (!marker.resolved && next.resolved)) ids.push(marker.id);
        }
      }
    }
    if (ids.length) markerTouches.push({ change: other, ids });
    if (afterAny(other, clipOrigins)) {
      if (other.ops?.length) {
        const mut = mutationsOf(other, read);
        if (mut) mutationsByChange.set(other.id, mut);
      } else if (read) {
        hasFullTimelineSaves = true;
      }
    }
  }
  // What moved the video before a save went in can have cut through the save's own clips: the pieces each went in as.
  const landed = new Map<string, Map<string, string[]>>();
  for (const origin of clipOrigins) {
    if (!read || !landedElsewhere(origin) || !appliedWhole(origin)) continue;
    yield;
    const made = read(origin.toVersion), after = read(origin.appliedVersion ?? origin.toVersion), pieces = new Map<string, string[]>();
    if (made && after) sourceSplits(made, after, pieces);
    if (pieces.size) landed.set(origin.id, pieces);
  }
  const hasClipChecks = clipOrigins.length > 0 && (mutationsByChange.size > 0 || hasFullTimelineSaves || landed.size > 0);
  if (!replacedByOutside.size && !markerTouches.length && !hasClipChecks) return edits;
  const orderedActive = hasClipChecks
    ? [...activeChanges].sort((a, b) => isAfter(a, b) ? 1 : isAfter(b, a) ? -1 : 0)
    : activeChanges;
  const clipMaps = new WeakMap<Timeline, Map<string, Clip>>();
  const clipIn = (timeline: Timeline, id: string): Clip | undefined => {
    let map = clipMaps.get(timeline);
    if (!map) {
      map = new Map();
      for (const track of timeline.tracks) for (const clip of track.clips) {
        if (!map.has(clip.id)) map.set(clip.id, clip);
      }
      clipMaps.set(timeline, map);
    }
    return map.get(id);
  };
  // Follow all placements through one change at a time. A snapshot may touch hundreds
  // of clips. Reading the entire history once per clip would thrash a bounded reader.
  type Placement = { origin: Change; placed: PlacedClip; states: Map<string, "live" | "disabled" | "gone">; live: PlacedClip[] };
  const placements: Placement[] = [];
  const followed = new Map<SavedEdit, PlacedClip[]>();
  const kept: SavedEdit[] = [];
  for (const edit of edits) {
    yield;
    if (edit.rejected) { kept.push(edit); continue; }
    const origin = changeById.get(edit.changeId);
    if ([edit, ...edit.previous].some(ref =>
      replacedByOutside.get(`${ref.changeId}:${ref.spot}`)?.some(other => !origin || isAfter(other, origin)))) continue;
    if (edit.marker && edit.markerIds?.length) {
      if (origin) {
        const touchedAfter = new Set<string>();
        for (const { change: other, ids } of markerTouches) {
          if (other.id === origin.id || !isAfter(other, origin)) continue;
          for (const id of ids) touchedAfter.add(id);
        }
        if (edit.markerIds.every(id => touchedAfter.has(id))) continue;
      }
    }
    if (hasClipChecks && origin && edit.placedClips?.length) {
      const live: PlacedClip[] = [];
      for (const placed of edit.placedClips) {
        const ids = [placed.id, ...landed.get(origin.id)?.get(placed.id) ?? []];
        placements.push({ origin, placed, states: new Map(ids.map(id => [id, "live"])), live });
      }
      followed.set(edit, live);
    }
    kept.push(edit);
  }
  for (const other of orderedActive) {
    yield;
    const mut = mutationsByChange.get(other.id);
    if (other.ops?.length && !mut) continue;
    let before: Timeline | undefined, after: Timeline | undefined;
    const splits = new Map<string, string[]>();
    for (const { origin, placed, states } of placements) {
      if (other.id === origin.id || !isAfter(other, origin)) continue;
      if (mut) {
        // Iterate the live map: a child can itself be split later in this batch.
        for (const [id, st] of states) {
          if (st === "gone") continue;
          for (const child of mut.splits.get(id) ?? []) {
            if (!states.has(child)) states.set(child, st);
          }
        }
        if (placed.trackId && mut.removedTracks.has(placed.trackId)) {
          for (const id of states.keys()) states.set(id, "gone");
          continue;
        }
        for (const [id, st] of [...states]) {
          if (st === "gone") continue;
          if (mut.removed.has(id)) {
            states.set(id, "gone");
          } else if (placed.mediaId !== undefined && mut.replacedMedia.has(id) && mut.replacedMedia.get(id) !== placed.mediaId) {
            states.set(id, "gone");
          } else if (mut.disabled.has(id)) {
            states.set(id, "disabled");
          } else if (st === "disabled" && mut.enabled.has(id)) {
            states.set(id, "live");
          }
        }
      } else if (read) {
        if (!before || !after) {
          before = read(other.appliedOnto ?? other.fromVersion);
          after = read(other.appliedVersion ?? other.toVersion);
          if (!before || !after || before.tracks === after.tracks) break;
          // A whole-timeline save names no splits: its pieces are found by the footage they play.
          sourceSplits(before, after, splits);
        }
        for (const [id, st] of states) {
          if (st === "gone") continue;
          for (const child of splits.get(id) ?? []) {
            if (!states.has(child)) states.set(child, st);
          }
        }
        for (const [id, st] of [...states]) {
          if (st === "gone") continue;
          const prev = clipIn(before, id);
          if (!prev) {
            // A newly split child wasn't in `before`; honor a disable written on it in the same snapshot.
            if (clipIn(after, id)?.enabled === false) states.set(id, "disabled");
            continue;
          }
          if (placed.mediaId !== undefined && (prev.kind !== "media" || prev.mediaId !== placed.mediaId)) continue;
          const next = clipIn(after, id);
          if (!next || (placed.mediaId !== undefined && (next.kind !== "media" || next.mediaId !== placed.mediaId))) {
            states.set(id, "gone");
          } else if (next.enabled === false) {
            states.set(id, "disabled");
          } else if (st === "disabled") {
            states.set(id, "live");
          }
        }
      }
    }
  }
  for (const { placed, states, live } of placements) {
    for (const [id, st] of states) {
      if (st === "live") live.push({ id, ...(id !== placed.id && { originalId: placed.id }), ...(placed.mediaId !== undefined && { mediaId: placed.mediaId }), ...(placed.trackId && { trackId: placed.trackId }) });
    }
  }
  return kept.flatMap(edit => {
    const live = followed.get(edit);
    return !live ? [edit] : live.length ? [{ ...edit, placedClips: live }] : [];
  });
}

/** A saved edit as it is listed, without what only placing it on the working cut needs. */
const listed = ({ version: _version, named: _named, still: _still, resaved: _resaved, putBack: _putBack,
  versionsTook: _versionsTook, markerSays: _markerSays, markerIds: _markerIds, framing: _framing, placedClips: _placedClips, placedSpan: _placedSpan, savedChecks, quiet: _quiet, ...edit }: SavedEdit): Omit<ThreadEdit, "at"> =>
  savedChecks && savedChecks.length > 1 ? { ...edit, checks: savedChecks.map(({ check, at }) => ({ check, ...(at && { at }) })) } : edit;

/** The edits one applied change made, read after what it revised. */
function savedBy(change: Change, read?: (version: string) => Timeline | undefined, fps?: number, changeById?: (id: string) => Change | null | undefined) {
  const changes: Change[] = [], seen = new Set<string>();
  const add = (at: Change) => {
    seen.add(at.id);
    for (const { replaces } of at.timelineEdits ?? []) {
      const revised = replaces && !seen.has(replaces.changeId) && changeById?.(replaces.changeId);
      if (revised) add(revised);
    }
    changes.push(at);
  };
  add(change);
  return savedEdits({ changes }, () => true, read, fps).filter(edit => edit.changeId === change.id);
}

/**
 * The edits one applied change made, in its own clock, as History lists them under its version. With `read`, also the
 * cuts only the versions either side of it show. A cut inside a longer edit it revised can be listed on its own, so
 * `changeById` finds what the change revised, to be read first.
 */
export function changeEdits(...args: Parameters<typeof savedBy>): Omit<ThreadEdit, "at">[] {
  return savedBy(...args).map(listed)
    .sort((a, b) => (a.beforeCut?.removed.start ?? a.range.start) - (b.beforeCut?.removed.start ?? b.range.start));
}

/** What each version of a cut took out, up to the one `change` made. A revised cut's row can say only part of it. */
export function cutTook(spot: number, ...args: Parameters<typeof savedBy>): CutOut[] {
  const cut = savedBy(...args).find(edit => edit.spot === spot);
  return cut?.versionsTook ?? (cut?.beforeCut ? [cut.beforeCut] : []);
}

/**
 * Every applied edit in a thread, from its saved changes, with each revision in the place of the edit it replaces.
 * It sorts by each change's own clock, so it only approximates the timeline's order and includes undone work:
 * show it until threadTimeline's list for the working cut arrives, and number edits from that.
 */
export function threadEditList(thread: Thread, media?: ProjectFiles, projectChanges?: readonly Change[]): Omit<ThreadEdit, "at">[] {
  const edits = savedEdits(thread, () => true, undefined, 30, media, projectChanges);
  const filtered = filterSupersededEdits(edits, thread, () => true, projectChanges,
    (other, origin) => (Date.parse(other.createdAt ?? "") || 0) > (Date.parse(origin.createdAt ?? "") || 0));
  return groupReviewEdits(filtered.map(listed), thread.changes).sort((a, b) => a.range.start - b.range.start);
}
