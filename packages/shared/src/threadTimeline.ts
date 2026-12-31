import { clipEnd, clipRange, findClip, firstIndex, firstIndexBy, historyLineage, makeStagedCutMapper, makeTimeMap, mergeRanges, sourceAt, sourceToTimeline, straightenJoinFades, subtractRanges, timelineDuration, unplayedRanges, withHandles, type Change, type Clip, type MediaClip, type Timeline, type TimeRange } from "@scarlet/timeline";
import { framedPassage, type clipMutations } from "./editKind.js";
import { groupReviewEdits } from "./reviewGroups.js";
import type { Thread } from "./threads.js";
import { filterSupersededEditSteps, finishReview, isManualRevisionRequest, matchesEdit, NAMED_SLACK, savedEditSteps, type EditCheck, type EditRef, type ProjectFiles, type SavedEdit, type ThreadEdit } from "./threadEdits.js";
import { piecesOf as piecesOn, playedAt, takenOut, type CutOut, type Footage, type MediaPiece, type RemovedPiece } from "./cutFootage.js";

/** How far apart, in seconds on the working cut, two named edits can sit and still be the same place. */
const SAME_PLACE = 1;
/** Above this share of the video, highlighting the whole edit says nothing about where to look (matches SimpleProgress). */
const MOST_OF_THE_VIDEO = 0.8;
/** Normal clips and graphics shorter than this highlight the entire edit when checked; longer sections keep localized check windows. */
const LONG_CHECK_EDIT_SECONDS = 60;

/** Map a range onto the working cut using inclusive side fallbacks at each edge. */
function mapRange(map: ReturnType<typeof makeTimeMap>, range: TimeRange): { start: number | null; end: number | null } {
  const start = map(range.start, "right") ?? map(range.start, "left");
  const end = range.start === range.end ? start : map(range.end, "left") ?? map(range.end, "right");
  return { start, end };
}

export type ReviewVersionLink = Parameters<typeof historyLineage>[0][number] & { createdAt?: string };

const CLOCK = /\b(?:\d+:)?\d+:[0-5]\d(?:\.\d+)?(?![\d:]|\.\d)/g;
const seconds = (clock: string) => clock.split(":").reduce((total, part) => total * 60 + Number(part), 0);

/**
 * The span a flag's own words name inside the passage it flagged, and the words without those times. On Matt's pass a
 * flag on "Pricing and model names" gave the whole 56 seconds of it as its passage, and its words said where the doubt
 * was: "Check the ends of ‘GLM 5.3’ and the Lithos pickup and prices at 18:58.5–19:01.6" (2026-11-16). Every time it
 * names must fall in that passage, so a time about something else, or the source recording, leaves it as flagged.
 */
function namedSpan(check: string, flagged: TimeRange): { range: TimeRange; says: string } | undefined {
  if (/\b(?:source|raw)\b/i.test(check)) return;
  const times = [...check.matchAll(CLOCK)].map(match => seconds(match[0]));
  if (!times.length || times.some(t => t < flagged.start - 0.5 || t > flagged.end + 0.5)) return;
  const range = { start: Math.max(flagged.start, Math.min(...times)), end: Math.min(flagged.end, Math.max(...times)) };
  const time = CLOCK.source;
  const says = check.replace(new RegExp(`\\s*(?:\\b(?:at|around|near|from|between)\\s+)?${time}(?:\\s*(?:–|—|-|to|and)\\s*${time})?`, "gi"), "")
    .replace(/\(\s*\)/g, "").replace(/\s+([.,;:!?])/g, "$1").replace(/\s{2,}/g, " ").trim();
  return { range, says };
}

/** Older flags can name a single explicit timeline time in their check without storing its version. */
function reviewTimeIn(check: string) {
  const matches = [...check.matchAll(CLOCK)];
  if (matches.length !== 1) return;
  const match = matches[0]!;
  const before = check.slice(0, match.index);
  const after = check.slice(match.index + match[0].length);
  if (!/\b(?:at|near|around)\s+$/i.test(before) || /\b(?:source|raw)\b/i.test(before) ||
      /^\s+(?:in|on|of)\s+(?:the\s+)?(?:source|raw)\b/i.test(after)) return;
  return seconds(match[0]);
}

/** The stretch of its recording a clip plays between two times. */
function played(clip: MediaClip, from: number, to: number): TimeRange {
  const a = sourceAt(clip, from), b = sourceAt(clip, to);
  return { start: Math.min(a, b), end: Math.max(a, b) };
}

/**
 * Whether `head` plays all the footage `before` plays through `span`, picture and sound each on a track of its kind.
 * Read clip by clip and not through a time map: the version that shows a cut's footage can lay the sound that
 * followed the cut under the picture it put back, and a map then finds that stretch on the working cut by its sound.
 */
function playsAll(before: Timeline, span: TimeRange, head: Timeline, between: TimeRange, fps: number) {
  const slack = 1 / fps;
  let any = false;
  for (const track of before.tracks) for (const clip of track.clips) {
    if (clip.kind !== "media" || clip.enabled === false || (track.kind === "audio" ? track.muted : track.hidden)) continue;
    let placed: TimeRange;
    try { placed = clipRange(clip); } catch { continue; }
    const from = Math.max(span.start, placed.start), to = Math.min(span.end, placed.end);
    if (to - from <= slack / 2) continue;
    any = true;
    const need = played(clip, from, to);
    const have = head.tracks.filter(other => other.kind === track.kind && !(other.kind === "audio" ? other.muted : other.hidden)).flatMap(other => other.clips)
      .flatMap(other => {
        if (other.kind !== "media" || other.enabled === false || other.mediaId !== clip.mediaId) return [];
        let placed: TimeRange;
        try { placed = clipRange(other); } catch { return []; }
        const start = Math.max(placed.start, between.start), end = Math.min(placed.end, between.end);
        return end > start ? [played(other, start, end)] : [];
      })
      .sort((x, y) => x.start - y.start);
    let reach = need.start;
    for (const piece of have) {
      if (piece.end <= reach) continue;
      if (piece.start > reach + slack) break;
      reach = piece.end;
    }
    if (reach < need.end - slack) return false;
  }
  return any;
}

/** The current footage of calls whose proposed cut was left out. A missing passage has no playable range. */
export type KeptCallRanges = Record<string, TimeRange | null>;

/**
 * A join of the working cut as a jump on a version, from the last moment that plays before it to the first after it.
 * Shots laid in there since play from `from` to `to` on the working cut, and both ends of them make the same jump.
 */
interface Jump extends TimeRange { at: number; from: number; to: number }

/** A reader for one fixed history can share split calculations across its threads. */
export type ReviewVersionReader = ((version: string) => Timeline | undefined) & { clipMutations?: typeof clipMutations };

interface Lineage { lineage: ReadonlySet<string>; undone: ReadonlySet<string>; lineageList: readonly string[]; lineageDepth: ReadonlyMap<string, number> }
const lineages = new WeakMap<ReviewVersionLink[], { head: string; known: Lineage }>();

/** Every thread of a list is read against the same history and head, so what they come to is worked out once for all of them. */
function lineageOf(links: ReviewVersionLink[], head: string): Lineage {
  const last = lineages.get(links);
  if (last?.head === head) return last.known;
  const { lineage, undone } = historyLineage(links, head);
  const lineageList = [...lineage];
  const known = { lineage, undone, lineageList, lineageDepth: new Map(lineageList.map((version, i) => [version, lineageList.length - 1 - i])) };
  lineages.set(links, { head, known });
  return known;
}

/** Return playable ranges on the working cut, never mixing clocks from different versions or branches. */
export function threadTimeline(...args: Parameters<typeof threadTimelineSteps>): ThreadEdit[] {
  return finishReview(threadTimelineSteps(...args));
}

export function* threadTimelineSteps(thread: Thread, head: Timeline, links: ReviewVersionLink[],
  readVersion: ReviewVersionReader, fps: number, media?: ProjectFiles, projectChanges?: readonly Change[], keptCalls?: KeptCallRanges): Generator<void, ThreadEdit[]> {
  const { lineage, undone, lineageList, lineageDepth } = lineageOf(links, head.version);
  const duration = timelineDuration(head);
  if (!duration) return [];
  // The reader already budgets decoded history across threads. Keep only the immediate
  // working set here: a save's before/after and its applied pair. Evict its derived indexes
  // together with the source, since each clock can retain all the clips in that version.
  interface Source {
    timeline: Timeline | undefined;
    forward?: ReturnType<typeof makeTimeMap>;
    back?: ReturnType<typeof makeTimeMap>;
    passage?: ReturnType<typeof makeStagedCutMapper>;
    unplayed?: TimeRange[];
    jumps?: Jump[];
  }
  const current: Source = { timeline: head, forward: t => t };
  const recent = new Map<string, Source>();
  const known = new Set([head.version]);
  const sourceFor = (version: string): Source => {
    if (version === head.version) return current;
    let source = recent.get(version);
    if (source) recent.delete(version);
    else {
      source = { timeline: readVersion(version) };
      if (source.timeline) known.add(version);
      if (recent.size >= 4) recent.delete(recent.keys().next().value!);
    }
    recent.set(version, source);
    return source;
  };
  const read = (version: string) => sourceFor(version).timeline;
  const visible = (v: string) => !undone.has(v) && (v === head.version || lineage.has(v));
  const isAfter = (other: Change, origin: Change) => {
    const a = lineageDepth.get(other.appliedVersion ?? other.toVersion);
    const b = lineageDepth.get(origin.appliedVersion ?? origin.toVersion);
    if (a !== undefined && b !== undefined && a !== b) return a > b;
    return (Date.parse(other.createdAt ?? "") || 0) > (Date.parse(origin.createdAt ?? "") || 0);
  };
  const edits = yield* filterSupersededEditSteps(
    yield* savedEditSteps(thread, visible, read, fps, media, projectChanges),
    thread,
    visible,
    projectChanges,
    isAfter,
    read,
    readVersion.clipMutations,
  );
  const headClips = new Map<string, Clip>();
  const pictures = new Set<string>();
  for (const track of head.tracks) for (const clip of track.clips) {
    if (!headClips.has(clip.id)) headClips.set(clip.id, clip);
    if (track.kind === "video" && !track.hidden) pictures.add(clip.id);
  }
  const currentClipSpans = (placedClips: SavedEdit["placedClips"]): TimeRange[] => {
    const spans: TimeRange[] = [];
    for (const placed of placedClips ?? []) {
      const clip = headClips.get(placed.id);
      if (!clip || clip.enabled === false) continue;
      if (placed.mediaId !== undefined && (clip.kind !== "media" || clip.mediaId !== placed.mediaId)) continue;
      try {
        const r = clipRange(clip);
        const start = Math.max(0, r.start), end = Math.min(duration, r.end);
        if (end > start) spans.push({ start, end });
      } catch { /* ignore invalid clip bounds */ }
    }
    return spans.length > 1 ? mergeRanges(spans) : spans;
  };
  const mapFrom = (version: string): ReturnType<typeof makeTimeMap> | undefined => {
    // Framing can be placed directly from surviving clip IDs. Don't read its source
    // again or build a full clock index unless there's an actual time to translate.
    if (!known.has(version) && !read(version)) return;
    return (time, side) => {
      const source = sourceFor(version);
      return source.timeline ? (source.forward ??= makeTimeMap(source.timeline, head, fps))(time, side) : null;
    };
  };
  const locatePassage = (version: string, span: TimeRange) => {
    const source = sourceFor(version);
    if (source.timeline) return (source.passage ??= makeStagedCutMapper(source.timeline, head, fps))(span);
  };
  if (keptCalls) for (const change of thread.changes) {
    for (const choice of change.cutChoices ?? []) {
      yield;
      if (change.state !== "approved" || choice.choice !== "keep") continue;
      const key = `${change.id}/${choice.index}`;
      if (!visible(change.appliedVersion ?? change.toVersion)) {
        keptCalls[key] = null;
        continue;
      }
      // Assessments and choices use the staged review's clock, even when the pass was carried onto
      // another version at approval. A first assembly can have a separate original review timeline.
      const revised = change.cutEdits?.find(edit => edit.index === choice.index);
      const stagedVersion = change.appliedOnto && change.appliedOnto !== change.fromVersion ? change.fromVersion
        : change.appliedReview?.originalVersion ?? change.fromVersion;
      const version = revised?.version ?? stagedVersion;
      const map = mapFrom(version);
      if (!map) continue;
      const span = revised?.range ?? change.cutAssessments?.find(a => a.index === choice.index) ?? choice;
      const { start, end } = mapRange(map, span);
      if (start !== null && end !== null && end >= start) {
        keptCalls[key] = { start, end };
      } else {
        // A later cut can take one edge of the passage, or both. Locate what still plays or the join left there.
        const located = locatePassage(version, span);
        if (located?.kind === "gone") keptCalls[key] = { start: located.at, end: located.at };
        else if (located?.range) keptCalls[key] = located.range;
        else if ((start === null) !== (end === null)) {
          const at = start ?? end!;
          keptCalls[key] = { start: at, end: at };
        } else keptCalls[key] = null;
      }
    }
  }
  const linksByVersion = new Map(links.map(link => [link.version, link]));
  const legacyLocation = (check: string, flaggedAt: string) => {
    const time = reviewTimeIn(check);
    if (time === undefined) return;
    const raised = Date.parse(flaggedAt);
    for (const version of lineage) {
      const createdAt = linksByVersion.get(version)?.createdAt;
      if (!createdAt || Date.parse(createdAt) > raised) continue;
      const source = read(version);
      if (source && time <= timelineDuration(source)) return { version, range: { start: time, end: time } };
      return;
    }
  };
  const placeReview = (edit: ThreadEdit, { check, at, location }: NonNullable<SavedEdit["savedChecks"]>[number], placedClips?: SavedEdit["placedClips"]) => {
    if (edit.at !== undefined || edit.beforeCut || edit.kind === "cut" || edit.marker) return;
    const saved = location ?? (at && legacyLocation(check, at));
    if (!saved) return;
    const map = mapFrom(saved.version);
    if (!map) return;
    // The editor checks what the words point at, and the card says where that is now.
    const named = location && namedSpan(check, location.range);
    const flagged = named?.range ?? saved.range;
    // A check on the overlay itself travels with its clip. The general map follows the underlying shot,
    // which can stay put when a title, graphic or music cue is moved independently.
    if (placedClips?.length && saved.version !== head.version) {
      const source = read(saved.version);
      let anchored = false, start = Infinity, end = -Infinity;
      for (const placed of placedClips) {
        const before = source && (findClip(source, placed.id) ?? (placed.originalId && findClip(source, placed.originalId)));
        const current = headClips.get(placed.id);
        const beforeEnd = before ? clipEnd(before) : -Infinity;
        if (!before || !current || before.kind !== current.kind || flagged.start < before.timelineIn - 1e-5 || flagged.end > beforeEnd + 1e-5) continue;
        anchored = true;
        const flaggedStart = Math.max(before.timelineIn, Math.min(beforeEnd, flagged.start));
        const flaggedEnd = Math.max(flaggedStart, Math.min(beforeEnd, flagged.end));
        if (before.kind === "media" && current.kind === "media" && !before.freezeFrame && !current.freezeFrame) {
          if (before.mediaId !== current.mediaId) continue;
          const a = sourceAt(before, flaggedStart), b = sourceAt(before, flaggedEnd);
          const lo = Math.max(current.sourceIn, Math.min(a, b)), hi = Math.min(current.sourceOut, Math.max(a, b));
          if (hi < lo || (hi === lo && flaggedEnd > flaggedStart)) continue;
          const first = sourceToTimeline(current, lo), last = sourceToTimeline(current, hi);
          start = Math.min(start, first, last);
          end = Math.max(end, first, last);
        } else {
          const from = current.timelineIn + flaggedStart - before.timelineIn;
          const to = Math.min(clipEnd(current), current.timelineIn + flaggedEnd - before.timelineIn);
          if (from <= to) { start = Math.min(start, from); end = Math.max(end, to); }
        }
      }
      if (anchored) return end >= start ? { range: { start, end }, says: named?.says, named: !!named || !location } : undefined;
    }
    const mapped = mapRange(map, flagged);
    // Where a later cut took the first or last moment of the place, what still plays of it is what's left to look at.
    const { start, end } = (mapped.start === null || mapped.end === null) && flagged.end > flagged.start && stillPlays(saved.version, flagged) || mapped;
    if (start === null && end === null) return;
    const from = start ?? end!;
    const to = end ?? from;
    // A legacy time may refer to something outside this edit. A structured location was validated when saved.
    if (to < from || from < 0 || to > duration || (!location && (from < edit.range.start || to > edit.range.end))) return;
    return { range: { start: from, end: to }, says: named?.says, named: !!named || !location };
  };
  /**
   * Normal clips and graphics highlight their whole edit when checked, rather than an arbitrary 1-second slice.
   * Only narrow to a sub-passage inside a much longer section (>= 60 s or most of the video), when multiple distinct
   * spots are flagged on the same edit, or when the note itself named a specific time that was stripped into `reviewSays`.
   */
  const widenReviewRanges = (
    edit: ThreadEdit,
    checks: Array<EditCheck & { named?: boolean }>,
  ) => {
    if (edit.at !== undefined || edit.beforeCut || edit.kind === "cut" || edit.marker) return checks;
    const editSpan = edit.range.end - edit.range.start;
    const longSection = editSpan >= LONG_CHECK_EDIT_SECONDS || (duration > 0 && editSpan >= duration * MOST_OF_THE_VIDEO);
    if (!(editSpan > 0) || longSection) return checks;
    const distinct = new Set(checks.flatMap(c => c.reviewRange ? [`${c.reviewRange.start.toFixed(3)}:${c.reviewRange.end.toFixed(3)}`] : []));
    if (distinct.size > 1) return checks;
    return checks.map(c => {
      if (!c.reviewRange || c.named) return c;
      const r = c.reviewRange;
      if (r.start > edit.range.end + 1e-3 || r.end < edit.range.start - 1e-3) return c;
      return { ...c, reviewRange: { start: Math.min(r.start, edit.range.start), end: Math.max(r.end, edit.range.end) } };
    });
  };
  const result: ThreadEdit[] = [];
  // A request that saves the video again often lists every edit it has made so far, not only what that save changed:
  // a dialogue pass saved three times listed the same 100 edits three times, and "N need you" counted each flagged one
  // once per save (2026-11-11). An edit Scarlet names again, under the same words at the same place on the working
  // cut, is the edit already listed. It keeps its first identity, which is the change that made it and plays its
  // Before and After, and takes the latest reason to look.
  const listedAs = new Map<string, Array<{ at: number; changeId: string; edit: ThreadEdit }>>();
  // A run that saves the video again also words the edits it lists again: on Matt's pass each save named the same
  // 2.1 seconds of a cube solve it had held, flagged, as "Kept the cube solve animation", then "Held the cube solve
  // animation", then "Held the cube solve", and with the reason to look said again in other words. Each listed as a
  // new edit to check, so keeping it brought the next one up (2026-11-16). A flagged edit its own run names again on
  // the very same footage is the edit already listed, whatever the words, and asks nothing new: the editor's answer
  // stands. A doubt a later request raises, or one about an edit its save moved or changed, still asks again.
  const runOf = new Map(thread.changes.map(item => [item.id, item.taskId]));
  const revisions = new Set(thread.tasks.filter(isManualRevisionRequest).map(t => t.id));
  const sameRun = (a: ThreadEdit, b: ThreadEdit) => !!runOf.get(a.changeId) && runOf.get(a.changeId) === runOf.get(b.changeId);
  // A save's kind for a stretch says what that save did there, so the hold read as "restore" in the save that put its
  // footage back. What's in the video is the same; a zoom, a caption or a sound fix on those frames is another edit.
  const footageKind = (kind: ThreadEdit["kind"]) => !kind || kind === "cut" || kind === "restore" || kind === "other" ? "footage" : kind;
  const sameFootage = (a: ThreadEdit, b: ThreadEdit) => footageKind(a.kind) === footageKind(b.kind) &&
    Math.abs(a.range.start - b.range.start) <= 1 / fps && Math.abs(a.range.end - b.range.end) <= 1 / fps;
  const restated = (first: ThreadEdit, later: ThreadEdit) => !!first.check && !!later.check && !later.recheck &&
    first.changeId !== later.changeId && sameRun(first, later) && sameFootage(first, later);
  const flaggedSoFar: ThreadEdit[] = [];
  const sameAs = (edit: ThreadEdit, named: boolean | undefined) => {
    // Distinct To dos can ask different things at the same time. Marker updates already follow their IDs.
    if (!named || edit.previous.length || edit.marker) return undefined;
    const words = edit.label.trim().toLowerCase(), at = edit.at ?? edit.range.start;
    const listed = listedAs.get(words) ?? [];
    // Two saves which actually took footage out have distinct identities. The join pass below
    // combines them only if the current cut really joins their two removals at one place.
    const same = listed.find(other => other.changeId !== edit.changeId && !(other.edit.beforeCut && edit.beforeCut) && Math.abs(other.at - at) <= SAME_PLACE)?.edit ??
      flaggedSoFar.find(other => !(other.beforeCut && edit.beforeCut) && restated(other, edit));
    if (!same) {
      listedAs.set(words, [...listed, { at, changeId: edit.changeId, edit }]);
      if (edit.check) flaggedSoFar.push(edit);
    }
    return same;
  };
  // A pass also names cuts an earlier save of its request made, to say they need a look: on Matt's interview the cut
  // of "This is, what do I say?" was made by one save and flagged by the next, and showed as two edits, the flagged one
  // with no footage to show (2026-11-11). An edit named on a join where its own save moved nothing is the cut already there.
  const note = (first: ThreadEdit, later: ThreadEdit) => {
    // Two things one save named on the same edit are both said, as they are for a cut it made itself.
    const sameSave = first.reviewChangeId === later.changeId;
    if (later.check || later.summary || later.reason) first.reviewChangeId = later.changeId;
    if (later.check) {
      // A new request needs its own Keep even when it returns the same label and check at the same place.
      const run = runOf.get(later.changeId);
      const fresh = run && revisions.has(run) && run !== runOf.get(first.reviewRef?.changeId ?? first.changeId);
      const changed = fresh || (later.check !== first.check && !restated(first, later));
      if (changed) first.reviewRef = { changeId: later.changeId, spot: later.spot };
      if (changed || later.recheck) {
        first.recheck = later.recheck;
        if (first.at === undefined && !first.beforeCut && first.kind !== "cut" && !first.marker) {
          if (later.checks) {
            const widened = widenReviewRanges(first, later.checks.map(c => ({ ...c, named: !!c.reviewSays })))
              .map(({ named: _named, ...cue }) => cue);
            first.checks = widened;
            first.reviewRange = widened.at(-1)?.reviewRange;
          } else if (later.reviewRange) {
            const [widened] = widenReviewRanges(first, [{ check: later.check, reviewRange: later.reviewRange, reviewSays: later.reviewSays, named: !!later.reviewSays }]);
            first.reviewRange = widened!.reviewRange;
          } else {
            first.reviewRange = undefined;
          }
        }
      }
      if ((later.checks || changed || later.recheck) && !(first.at === undefined && !first.beforeCut && first.kind !== "cut" && !first.marker && (changed || later.recheck) && later.checks)) {
        first.checks = later.checks;
      }
      first.check = later.check;
      if (later.reviewSays) first.reviewSays = later.reviewSays;
      else delete first.reviewSays;
    }
    if (later.todo) first.todo = later.todo;
    if (later.summary) first.summary = sameSave && first.summary && first.summary !== later.summary ? `${first.summary} ${later.summary}` : later.summary;
    if (later.reason) first.reason = sameSave && first.reason && first.reason !== later.reason ? `${first.reason} ${later.reason}` : later.reason;
  };
  const cutThere = (edit: ThreadEdit) => result.find(other => other.beforeCut && other.changeId !== edit.changeId &&
    Math.abs(other.at! - edit.at!) <= NAMED_SLACK);
  // A pass that listens back to its cut saves the video again with a join moved a few frames: on Matt's DeepSeek
  // video each such save put a breath back or took a little more out at a cut the pass had made, and showed as an
  // edit of its own, "Added" at a single point on a red line (2026-11-14). A save that only moved the join of a cut
  // already listed revised that cut. The cut keeps its identity and its row, takes the save's sentence and reason to
  // look, and what it removed is read again from the working cut, in the clock of the version it was cut from.
  const backTo = (version: string) => {
    const source = sourceFor(version);
    if (source.timeline) return source.back ??= makeTimeMap(head, source.timeline, fps);
  };
  // Where the working cut jumps in its footage. Two clips that carry on from one another are not a join.
  // Straighten audio crossfades and asymmetric join fades first so fade overhangs don't register as early joins or shorten cut gaps.
  // Most requests have no cut to place. Only scan the tracks when an edit needs a join or a gap.
  /** Where in its recording a shot starts to play, and where it stops: one that plays backwards goes from its end to its start. */
  const opensOn = (clip: MediaClip) => clip.reverse ? clip.sourceOut : clip.sourceIn, closesOn = (clip: MediaClip) => clip.reverse ? clip.sourceIn : clip.sourceOut;
  let straightened: Timeline["tracks"] | undefined;
  const headTracks = () => straightened ??= straightenJoinFades(head, fps);
  const joinsOf = (track: Timeline["tracks"][number]) => {
    const placed = track.clips.flatMap(clip => {
      try { return [{ clip, ...clipRange(clip) }]; } catch { return []; }
    }).sort((x, y) => x.start - y.start);
    return placed.flatMap((item, i) => {
      const last = placed[i - 1], next = placed[i + 1];
      const carriesOn = (x: typeof item, y: typeof item) => Math.abs(y.start - x.end) <= 1e-6 && "mediaId" in x.clip && "mediaId" in y.clip &&
        x.clip.mediaId === y.clip.mediaId && Math.abs(opensOn(y.clip) - closesOn(x.clip)) <= 0.5 / fps;
      return [...(last && carriesOn(last, item) ? [] : [item.start]), ...(next && carriesOn(item, next) ? [] : [item.end])];
    });
  };
  const findJoins = () => [...new Set(headTracks().flatMap(joinsOf))].sort((x, y) => x - y);
  let joinTimes: number[] | undefined;
  /** The joins within `slack` of a time, nearest first: it was named or mapped a hair off one and so sits inside the clip beside it. */
  const joinsNear = (t: number, slack = NAMED_SLACK) => {
    const joins = joinTimes ??= findJoins();
    const low = firstIndex(joins, j => j >= t - slack);
    const near: number[] = [];
    for (let i = low; i < joins.length && joins[i]! <= t + slack; i++) near.push(joins[i]!);
    return near.sort((x, y) => Math.abs(x - t) - Math.abs(y - t));
  };
  const joinNear = (t: number, slack = NAMED_SLACK) => joinsNear(t, slack)[0];
  const unplayedFrom = (version: string) => {
    const source = sourceFor(version);
    return source.unplayed ??= source.timeline ? unplayedRanges(source.timeline, head, fps) : [];
  };
  /** Every join of the working cut that a version plays footage on either side of, as a jump on that version. */
  const jumpsFrom = (version: string): Jump[] => {
    const source = sourceFor(version), back = backTo(version), edge = 0.5 / fps;
    if (!source.timeline || !back) return [];
    if (source.jumps) return source.jumps;
    const whole = timelineDuration(source.timeline);
    const leaves = (t: number) => t <= edge ? 0 : back(t, "left"), meets = (t: number) => t >= duration - edge ? whole : back(t, "right");
    let laidIn: TimeRange[] | undefined;
    return source.jumps = (joinTimes ??= findJoins()).flatMap(at => {
      let from = at, to = at, start = leaves(at), end = meets(at);
      // Footage beside it that the version doesn't play was laid in there since.
      const since = start !== null && end !== null ? undefined : (laidIn ??= unplayedRanges(head, source.timeline!, fps)).find(r => r.start <= at + edge && r.end >= at - edge);
      if (start === null && since) start = leaves(from = since.start);
      if (end === null && since) end = meets(to = since.end);
      return start !== null && end !== null && end > start ? [{ at, start, end, from, to }] : [];
    });
  };
  /** What a jump from one moment of a version to another leaves out where a cut took `removed` out of it. */
  const skippedIn = (version: string, { start, end }: TimeRange, removed: TimeRange): TimeRange | undefined => {
    if (end - start <= 0.5 / fps || !(start < removed.end && end > removed.start)) return;
    // A join beside a moved clip jumps across footage that still plays in `head`. Keep only the unplayed
    // stretch anchored to an edge of this join that overlaps what `cut` removed.
    const frame = 1 / fps;
    for (const gap of unplayedFrom(version)) {
      if (gap.end <= start + 1e-6) continue;
      if (gap.start >= end - 1e-6) break;
      const from = Math.max(start, gap.start);
      const to = Math.min(end, gap.end);
      if (to - from <= 0.5 / fps) continue;
      if (from > start + frame && to < end - frame) continue;
      if (from < removed.end && to > removed.start) return { start: from, end: to };
    }
  };
  const removedAt = (cut: ThreadEdit, join: number): TimeRange | undefined => {
    const { version, removed } = cut.beforeCut!;
    const back = backTo(version);
    const start = back?.(join, "left"), end = back?.(join, "right");
    if (typeof start === "number" && typeof end === "number") return skippedIn(version, { start, end }, removed);
  };
  /** The cuts other saves made with their joins in `span`, latest first. */
  const cutsIn = (edit: ThreadEdit, span: TimeRange) => result.filter(cut => cut.beforeCut && cut.at !== undefined && cut.changeId !== edit.changeId &&
    cut.at >= span.start - NAMED_SLACK && cut.at <= span.end + NAMED_SLACK).reverse();
  /**
   * The latest of those cuts, moved to where one of `at` shows what it still removes. A save that swapped one take for
   * another leaves the cut between them with its join somewhere else, so with no cut at the place itself (`span`
   * left out) it is the latest cut anywhere that took out footage still missing there.
   */
  const revised = (edit: ThreadEdit, at: number[], span?: TimeRange) => {
    const cuts = span ? cutsIn(edit, span) : result.filter(cut => cut.beforeCut && cut.at !== undefined && cut.changeId !== edit.changeId).reverse();
    // Each track has its own joins, and a save can roll one track's edge a frame and leave another's: on Matt's pass the
    // camera's join after “modeling,” moved and the screen's didn't, so the nearest join read as no cut at all (2026-11-20).
    for (const cut of cuts) if (stoodFor(cut, edit)) for (const t of at) for (const join of [...joinsNear(t), t]) {
      const removed = removedAt(cut, join);
      if (!removed) continue;
      cut.at = join;
      cut.range = withHandles({ start: join, end: join }, 1.5, duration);
      cut.beforeCut = { ...cut.beforeCut!, removed };
      return cut;
    }
  };
  /** A cut whose footage the stretch `span` of the working cut plays again, all of it: the cut is no longer in the video. */
  const putBackWhole = (edit: ThreadEdit, span: TimeRange) => cutsIn(edit, span).find(cut => {
    const back = backTo(cut.beforeCut!.version), { removed } = cut.beforeCut!;
    const start = back?.(span.start, "right"), end = back?.(span.end, "left");
    return typeof start === "number" && typeof end === "number" && start <= removed.start + 0.5 / fps && end >= removed.end - 0.5 / fps;
  });
  // The same words can flag several cuts. Follow the review's identity when its cut is gone.
  const flagKey = (edit: ThreadEdit) => {
    const ref = edit.reviewRef ?? edit;
    return `${ref.changeId}/${ref.spot}`;
  };
  const flaggedAt = new Map<string, NonNullable<NonNullable<Change["flags"]>[number]["location"]>>();
  const placeChecks = (placed: ThreadEdit, savedChecks: SavedEdit["savedChecks"], placedClips?: SavedEdit["placedClips"]) => {
    if (!savedChecks?.length) return;
    const raw = savedChecks.map(cue => {
      const review = placeReview(placed, cue, placedClips);
      return { check: cue.check, ...(cue.at && { at: cue.at }), ...(review && { reviewRange: review.range }), ...(review?.says && { reviewSays: review.says }), ...(review?.named && { named: true }) };
    });
    const checks = widenReviewRanges(placed, raw).map(({ named: _named, ...cue }) => cue);
    if (checks.length > 1) placed.checks = checks;
    const latest = checks.at(-1)!;
    if (latest.reviewRange) placed.reviewRange = latest.reviewRange;
    if (latest.reviewSays) placed.reviewSays = latest.reviewSays;
    const location = savedChecks.at(-1)?.location;
    if (location) flaggedAt.set(flagKey(placed), location);
  };
  /** What the working cut still plays of a version's stretch after a later cut took its first or last moment: it starts or ends at that cut's join. */
  const stillPlays = (version: string, span: TimeRange): TimeRange | undefined => {
    const map = mapFrom(version), back = backTo(version), near = 0.5 / fps;
    if (!map || !back) return;
    // The joins with footage of the stretch on this side of them, and when the version played it.
    const joins = (side: "left" | "right") => (joinTimes ??= findJoins()).flatMap(at => {
      const was = back(at, side);
      return was !== null && was > span.start - near && was < span.end + near ? [{ at, was }] : [];
    });
    let { start, end } = mapRange(map, span);
    start ??= joins("right").filter(j => end === null || j.at < end).sort((a, b) => a.was - b.was)[0]?.at ?? null;
    end ??= joins("left").filter(j => start === null || j.at > start).sort((a, b) => b.was - a.was)[0]?.at ?? null;
    return start !== null && end !== null && end - start > near ? { start, end } : undefined;
  };
  /** Where a to-do's markers are now. A cut over one leaves it at the cut's join. */
  const markedAt = (ids: readonly string[] | undefined): TimeRange | undefined => {
    const markers = head.markers.filter(m => ids?.includes(m.id) && !m.resolved);
    return markers.length ? { start: Math.min(...markers.map(m => m.time)), end: Math.max(...markers.map(m => m.end ?? m.time)) } : undefined;
  };
  const adrift: Omit<ThreadEdit, "at">[] = [];
  /** Where in the history the version a cut is read from stands. One laid out for a save (`leftOut`) is not in it: that save is. */
  const readFrom = (cut: ThreadEdit | Omit<ThreadEdit, "at">, { version } = cut.beforeCut!) => {
    const known = lineageDepth.get(version);
    if (known !== undefined) return known;
    const id = (cut.previous[0] ?? cut).changeId, save = [...thread.changes, ...(thread.flagged ?? [])].find(c => c.id === id);
    return ((save && lineageDepth.get(save.appliedVersion ?? save.toVersion)) ?? lineageList.length) - 0.5;
  };
  /** Whether a cut's footage was still out when the save that made `edit` was made: one put back by then is no version of it. */
  const stoodFor = (cut: ThreadEdit, edit: ThreadEdit) => {
    const save = thread.changes.find(c => c.id === edit.changeId), own = (save && lineageDepth.get(save.appliedVersion ?? save.toVersion)) ?? Infinity;
    if (readFrom(cut) >= own) return false;
    const { version, removed } = cut.beforeCut!, before = read(version), onto = save && (save.appliedOnto ?? save.fromVersion), on = onto ? read(onto) : undefined;
    if (!before || !on || before.tracks === on.tracks) return true;
    const map = makeTimeMap(before, on, fps), l = removed.start <= 0.5 / fps ? 0 : map(removed.start, "left"), r = removed.end >= timelineDuration(before) - 0.5 / fps ? timelineDuration(on) : map(removed.end, "right");
    const start = l ?? (r !== null ? r - (removed.end - removed.start) : null), end = r ?? (l !== null ? l + removed.end - removed.start : null);
    return !(start !== null && end !== null && end > start && playsAll(before, removed, on, { start, end }, fps));
  };
  /** Of what a join leaves out on the version laid out for a save, the stretch the version it was made on still played: what that save took. */
  const ownPart = (changeId: string, cut: CutOut): CutOut => {
    const save = thread.changes.find(c => c.id === changeId), on = save && !save.firstCut ? read(save.appliedOnto ?? save.fromVersion) : undefined, laid = on && read(cut.version);
    if (!on || !laid) return cut;
    const played = piecesOn(straightenJoinFades(on, fps)).flat(), inside = (r: TimeRange) => ({ start: Math.max(r.start, cut.removed.start), end: Math.min(r.end, cut.removed.end) });
    // The track the cut is on is the one that gave the most: B-roll laid there before can play a part of the stretch too.
    const took = piecesOn(straightenJoinFades(laid, fps)).map(track => mergeRanges(takenOut([track], cut.removed).flat().flatMap(({ mediaId, start, end }) =>
      subtractRanges([{ start, end }], subtractRanges([{ start, end }], played.flatMap(p => p.mediaId === mediaId ? [{ start: p.sourceIn, end: p.sourceOut }] : [])))
        .flatMap(r => playedAt(track, { mediaId, ...r }))).map(inside).filter(r => r.end - r.start > 0.5 / fps), 1 / fps));
    const size = (rs: TimeRange[]) => rs.reduce((sum, r) => sum + r.end - r.start, 0), most = took.sort((x, y) => size(y) - size(x))[0];
    if (most?.length === 1 && size(most) < cut.removed.end - cut.removed.start - 0.5 / fps) return { ...cut, removed: { start: most[0]!.start, end: most[0]!.end } };
    return cut;
  };
  /** What each version of a revised cut took out, by the edit (`versionsTook`). */
  const versionsOf = new Map<string, CutOut[]>(), editKey = ({ changeId, spot }: EditRef) => `${changeId}:${spot}`;
  /** Cuts named on a join their save re-made (`resaved`): that save moved a cut already there, and may have taken nothing out. */
  const reshaped = new Set<ThreadEdit>();
  /** Places of a save Scarlet named no edit for where the video plays as it did (`quiet`): they finished other edits. */
  const quietly = new Set<ThreadEdit>();
  for (const { version, named, still, resaved, putBack, versionsTook, markerSays: _markerSays, markerIds, framing, placedClips: descendants, placedSpan, savedChecks, quiet, ...edit } of edits) {
    yield;
    // Review can load this conversation before the change that settled its To do. The current
    // timeline already knows the outcome, even if the old time still maps onto the video.
    if (edit.marker && !edit.rejected && markerIds?.length && markerIds.every(id => {
      const marker = head.markers.find(m => m.id === id);
      if (marker) return marker.resolved;
      // Incomplete history isn't proof of removal. Confirm it existed in the original save.
      return read(version)?.markers.some(m => m.id === id && m.kind === "todo");
    })) continue;
    if (versionsTook) versionsOf.set(editKey(edit), versionsTook);
    let placedClips = descendants;
    const map = mapFrom(version);
    if (!map) continue;
    const mappedBack = putBack ? mapRange(map, putBack) : undefined;
    const back = mappedBack && typeof mappedBack.start === "number" && typeof mappedBack.end === "number" && mappedBack.end > mappedBack.start
      ? { start: mappedBack.start, end: mappedBack.end } : putBack && edit.check ? stillPlays(version, putBack) : undefined;
    // Footage put back and since taken out again is not in the video, as with any edit whose footage is gone.
    if (putBack && !back) continue;
    if (back && !edit.rejected) {
      // Footage put back on the left of a join leaves the join at its end, and on the right at its start.
      const trimmed = revised(edit, [back.end, back.start], back);
      if (trimmed) {
        placeChecks(edit, savedChecks, placedClips);
        note(trimmed, edit);
        continue;
      }
      // Putting back all a cut of this request took out leaves the video as it was there: neither is an edit to it.
      const gone = putBackWhole(edit, back);
      if (gone) {
        result.splice(result.indexOf(gone), 1);
        continue;
      }
    }
    // Named at a point, footage put back is still a stretch of the video, and is drawn as one.
    if (back && edit.range.start === edit.range.end) edit.range = putBack!;
    const point = edit.range.end === edit.range.start;
    let framed: TimeRange | undefined;
    if (!point && !edit.rejected && version !== head.version && framing) {
      // Project each surviving descendant from the original named source interval. Mapping the old
      // timeline endpoints here would follow the camera under a moved overlay or a different replay.
      const live = [];
      for (const placed of placedClips ?? []) {
        const current = headClips.get(placed.id);
        const origin = framing.find(f => f.clip.id === (placed.originalId ?? placed.id));
        if (!origin || current?.kind !== "media" || !pictures.has(current.id)) continue;
        const part = framedPassage(origin, current, edit.range);
        if (!part) continue;
        live.push(placed);
        framed = framed ? { start: Math.min(framed.start, part.start), end: Math.max(framed.end, part.end) } : part;
      }
      if (!framed) continue;
      placedClips = live;
    }
    const right = framed?.start ?? map(edit.range.start, "right"), left = point || right === null ? map(edit.range.start, "left") : null;
    // Footage put back since on the right of a join moved the frame after it along. The join is where the frame before it ends.
    let start = point && right !== null && left !== null && left < right - 1e-6 && joinNear(left, 1e-4) !== undefined && joinNear(right, 1e-4) === undefined
      ? left : right ?? left;
    const mapped = point ? start : framed?.end ?? map(edit.range.end, "left");
    // Nothing plays before a version's start, so a cut there has no frame either side to follow to the working cut: it
    // is at the start for as long as its footage stays out (`playsAgain`). The talk before Matt's first line, 2:15 of a
    // 28-minute recording, went unlisted once picture sync had moved the first frame along (2026-11-23).
    const opening = point && !!edit.beforeCut && start === null && edit.range.start <= 0.5 / fps;
    let end = opening ? 0 : mapped;
    if (opening) start = 0;
    const spans = !edit.rejected && !edit.beforeCut && !edit.marker && placedSpan ? currentClipSpans(placedClips) : undefined;
    // A later cut took its first or last moment. What asks the editor something stays listed while any of it is in the video.
    const rest = (start === null || end === null) && edit.check && !edit.rejected && !edit.beforeCut
      ? edit.marker ? markedAt(markerIds)
        : spans ? spans.length ? { start: spans[0]!.start, end: spans.at(-1)!.end } : undefined
        : point ? undefined : stillPlays(version, edit.range)
      : undefined;
    if (rest) ({ start, end } = rest);
    // A cut with no frame left either side of it: later cuts took those out too. Its footage is still out (see `adrift`).
    if (point && edit.beforeCut && !edit.rejected && start === null) {
      placeChecks(edit, savedChecks, placedClips);
      adrift.push(edit);
    }
    // The save that cut up to the end can leave the video a frame shorter than the time it names for the cut.
    if (start === null || end === null || start > end + 1e-6 || start > duration + (point && edit.beforeCut ? 2 / fps : 1e-6)) continue;
    if (edit.range.end > edit.range.start && end <= start && !rest) continue;
    // The time of a cut of the end of the video can come out a rounding error past where the video ends now.
    const mappedRange = { start: Math.min(duration, Math.max(0, start)), end: Math.min(duration, Math.max(start, end)) };
    const range = spans?.length ? { start: spans[0]!.start, end: spans.at(-1)!.end } : mappedRange;
    // A removal has a join but no surviving frames of its own. Audition the join with context.
    const placed: ThreadEdit = range.end === range.start ? { ...edit, at: range.start, range: withHandles(range, 1.5, duration) } : { ...edit, range };
    if (spans?.length) {
      // Subdivided or moved clips define the live spans, even if the original save was a single range.
      if (spans.length > 1) placed.affected = spans.map(span => ({ ...span, kind: edit.kind }));
      else delete placed.affected;
    } else if (edit.affected && version !== head.version) {
      placed.affected = edit.affected.flatMap(part => {
        const { start, end } = mapRange(map, part);
        if (start === null || end === null || start > end || start > duration + 1e-6) return [];
        if (part.kind === "cut" && start === end) {
          const at = joinNear(start);
          return at === undefined ? [] : [{ ...part, start: at, end: at }];
        }
        return end > start ? [{ ...part, start, end }] : [];
      });
    }
    placeChecks(placed, savedChecks, placedClips);
    // A rejected edit is listed where it was, as it was: it is no part of another edit.
    if (placed.rejected) {
      result.push(placed);
      continue;
    }
    const first = (resaved && placed.at !== undefined ? revised(placed, [placed.at], { start: placed.at, end: placed.at }) ?? revised(placed, [placed.at]) : undefined) ??
      (still && placed.at !== undefined ? cutThere(placed) : undefined) ?? sameAs(placed, named);
    if (first) {
      note(first, placed);
      continue;
    }
    // A point has no footage of its own to call added. One named where the save re-made a join is an edit at that join.
    if (placed.at !== undefined && placed.kind === "restore") placed.kind = "other";
    // With no cut of this request there before, what the join already skipped was another request's, or the first cut's.
    if (placed.beforeCut && placed.at !== undefined && !placed.previous.length && !lineageDepth.has(placed.beforeCut.version)) placed.beforeCut = ownPart(placed.changeId, placed.beforeCut);
    if (resaved) reshaped.add(placed);
    if (quiet) quietly.add(placed);
    result.push(placed);
  }
  const originChangeById = new Map([...thread.changes, ...(thread.flagged ?? [])].map(c => [c.id, c]));
  // Only reassess outstanding reviews after a later save. Kept decisions and history stay as they were.
  const pendingCutReview = (cut: ThreadEdit) => {
    if (!cut.check || !cut.beforeCut || cut.at === undefined || cut.rejected) return false;
    const origin = originChangeById.get(cut.changeId);
    if (!origin || (origin.appliedVersion ?? origin.toVersion) === head.version) return false;
    if (!cut.recheck && !cut.reviewRef && (origin.appliedReview || origin.approvedSpots)) return false;
    const target = cut.reviewRef ?? cut;
    return !originChangeById.get(target.changeId)?.kept?.some(k =>
      k.threadId === thread.id && k.spot === target.spot && k.recheck === cut.recheck);
  };
  // A cut is in the video while footage it took out is missing from it. A pass can put a cut's footage back with a save
  // of the whole timeline that never names the cut: one trimmed a pause that held the “5.5” of “Opus 5.5”, put the words
  // back three saves later as “Restored the complete Opus 5.5 model name”, and the cut stayed listed, red on the
  // timeline over words the video played, carrying a flag raised about the join beside it (2026-11-16). A restored
  // cut loses its original review. A separate check raised later goes to the cut that is
  // at the flagged place now, kept under the flag's own identity, or stays as a passage to check when there is none.
  const playsAgain = (cut: Omit<ThreadEdit, "at">, on = head, map = mapFrom(cut.beforeCut!.version)) => {
    const { version, removed } = cut.beforeCut!, before = read(version);
    // A version that reads as the working cut's own tracks has nothing taken out to compare.
    if (!before || before.tracks === on.tracks || removed.end - removed.start <= 0.5 / fps) return false;
    // The footage must play between the original neighbours. An alternate take or a replay
    // later in the program can use every missing frame while this join still skips all of them.
    if (!map) return false;
    const left = removed.start <= 0.5 / fps ? 0 : map(removed.start, "left");
    const right = removed.end >= timelineDuration(before) - 0.5 / fps ? timelineDuration(on) : map(removed.end, "right");
    // Where one of the two is out as well, it plays right beside the other.
    const start = left ?? (right !== null ? right - (removed.end - removed.start) : null);
    const end = right ?? (left !== null ? left + removed.end - removed.start : null);
    return start !== null && end !== null && end > start && playsAll(before, removed, on, { start, end }, fps);
  };
  // A later flag may point to footage of its own. Only carry it forward if that passage still plays.
  const survivingFlag = (cut: ThreadEdit) => {
    const location = flaggedAt.get(flagKey(cut));
    if (!location) return;
    const { version, range } = location;
    if (version === head.version) return range;
    if (range.start === range.end) {
      const map = mapFrom(version);
      if (!map) return;
      const left = map(range.start, "left"), right = map(range.start, "right");
      if (left !== null && right !== null && Math.abs(left - right) <= 0.5 / fps) return { start: right, end: right };
      return;
    }
    const passage = locatePassage(version, range);
    return passage?.kind === "exact" ? passage.range : undefined;
  };
  const reviewPassage = (cut: ThreadEdit, flagged: TimeRange) => {
    delete cut.beforeCut;
    delete cut.at;
    cut.kind = "other";
    cut.range = flagged.end > flagged.start ? flagged : withHandles(flagged, 1.5, duration);
    cut.reviewRange = flagged;
  };
  const piecesCache = new WeakMap<Timeline, MediaPiece[][]>();
  const piecesOf = (timeline: Timeline) => {
    let cached = piecesCache.get(timeline);
    if (!cached) {
      cached = piecesOn(timeline === head ? headTracks() : straightenJoinFades(timeline, fps));
      piecesCache.set(timeline, cached);
    }
    return cached;
  };
  /** The footage a cut took out, on each track of the version it was cut from. */
  const taken = new Map<ThreadEdit | Omit<ThreadEdit, "at">, RemovedPiece[][]>();
  const takenBy = (cut: ThreadEdit | Omit<ThreadEdit, "at">) => {
    if (!taken.has(cut)) {
      const { version, removed } = cut.beforeCut!, source = read(version);
      taken.set(cut, source ? takenOut(piecesOf(source), removed) : []);
    }
    return taken.get(cut)!;
  };
  const gone = new Set<ThreadEdit>();
  for (const edit of result) {
    if (!edit.beforeCut || edit.at === undefined) continue;
    yield;
    if (playsAgain(edit)) gone.add(edit);
  }
  // One whose footage a later cut took out again, from a version that played it, was over by then: what is out is the
  // later one's. A cut made in two goes is rejected as one, by the name of the first, and the second came back with
  // part of whatever was cut there next (2026-12-16).
  type Cut = Omit<ThreadEdit, "at"> & { at?: number };
  const standing: Cut[] = [...result.filter(edit => edit.beforeCut && edit.at !== undefined && !edit.rejected && !gone.has(edit)), ...adrift];
  /** The version a cut was made on: the one it is read from, or for one laid out for its save the one that save was made on. */
  const onOf = (cut: Cut) => {
    const { version } = cut.beforeCut!;
    if (lineageDepth.has(version)) return version;
    const save = originChangeById.get((cut.previous[0] ?? cut).changeId);
    return save?.appliedOnto ?? save?.fromVersion ?? version;
  };
  const madeOn = (cut: Cut) => lineageDepth.get(onOf(cut)) ?? -1;
  const madeIn = (cut: Cut) => { const save = originChangeById.get(cut.changeId); return (save && lineageDepth.get(save.appliedVersion ?? save.toVersion)) ?? Infinity; };
  const footage = standing.flatMap(cut => takenBy(cut).flat().map(({ mediaId, start, end }) => ({ mediaId, start, end, cut })))
    .sort((x, y) => x.mediaId < y.mediaId ? -1 : x.mediaId > y.mediaId ? 1 : x.start - y.start);
  const takenAgain = new Map<string, Array<{ cut: Cut; later: Cut }>>();
  for (const [i, one] of footage.entries()) {
    yield;
    for (let j = i + 1; j < footage.length && footage[j]!.mediaId === one.mediaId && footage[j]!.start < one.end - 0.5 / fps; j++) {
      const [cut, later] = [one.cut, footage[j]!.cut].sort((x, y) => madeOn(x) - madeOn(y)) as [Cut, Cut];
      if (madeOn(later) < madeIn(cut)) continue;
      const key = `${cut.beforeCut!.version} ${onOf(later)}`;
      takenAgain.set(key, [...takenAgain.get(key) ?? [], { cut, later }]);
    }
  }
  const over = new Map<Cut, Cut>();
  for (const pairs of takenAgain.values()) {
    yield;
    const before = read(pairs[0]!.cut.beforeCut!.version), on = read(onOf(pairs[0]!.later)), map = before && on && makeTimeMap(before, on, fps);
    if (map) for (const { cut, later } of pairs) if (playsAgain(cut, on, map)) over.set(cut, later);
  }
  // Where a cut made while it was out is at that join too, only its own version shows all that is out there as one.
  for (const [cut, later] of [...over]) if (standing.some(other => !over.has(other) && madeOn(other) >= madeIn(cut) && madeOn(other) < madeOn(later) &&
    Math.abs((other.at ?? later.at ?? 0) - (later.at ?? other.at ?? 0)) <= 2 / fps)) over.delete(cut);
  for (const edit of result) if (over.has(edit)) gone.add(edit);
  for (const cut of gone) {
    yield;
    if (!cut.check) continue;
    const passage = survivingFlag(cut);
    if (!passage && !cut.reviewRef && pendingCutReview(cut)) continue;
    const flagged = passage ?? cut.range;
    const there = result.findLast(other => !gone.has(other) && other.beforeCut && other.at !== undefined && !other.check &&
      other.at >= flagged.start - NAMED_SLACK && other.at <= flagged.end + NAMED_SLACK);
    if (there) {
      there.check = cut.check;
      there.checks = cut.checks;
      if (cut.recheck) there.recheck = cut.recheck;
      if (cut.reviewSays) there.reviewSays = cut.reviewSays;
      there.reviewRef = cut.reviewRef ?? { changeId: cut.changeId, spot: cut.spot };
      there.reviewChangeId = cut.reviewChangeId ?? cut.changeId;
    } else {
      // Nothing is cut there now: what is left to check is how the passage plays.
      gone.delete(cut);
      reviewPassage(cut, flagged);
    }
  }
  // What the cuts say came out is what the working cut leaves out, counted once. Each cut is read in the clock of its
  // own version, so nothing ties two of them to the same footage: on Matt's talking head a save that took one flashed
  // frame from between two cuts read as a 7.3 s cut over footage five earlier cuts had already taken, three cuts
  // whose neighbours later cuts took out weren't listed at all, and two sat a few frames inside a clip, off the join
  // their footage is missing at. The request's total was 6 s out against a recording 13:10 shorter (2026-11-23).
  const listed = result.filter(edit => !gone.has(edit));
  const savedAt = new Map(thread.changes.map((item, i) => [item.id, i]));
  const order = (cut: ThreadEdit) => (savedAt.get(cut.changeId) ?? thread.changes.length) * 1e6 + cut.spot;
  const length = (range: TimeRange) => range.end - range.start;
  // The footage the working cut skips at each place, track by track: before its first piece, between two pieces of one
  // recording, and after its last. A join in the picture is a few edges, one a track, a millisecond or a frame or two
  // apart (a crossfade moves the sound's), so nearby edges on separate tracks may be one place.
  // Two distinct edges on the same track have surviving footage between them, even if it is only one frame.
  // Footage that still plays elsewhere on the same track (e.g. a later clip moved earlier) is never skipped.
  // Two shots that a join brings together from apart in their recording each skip footage of their own there (`apart`).
  type Skipped = { track: number; gaps: Footage[] };
  const skips: Array<{ at: number; apart: boolean; skipped: Skipped }> = [];
  const needsGaps = adrift.length > 0 || listed.some(edit => edit.beforeCut && edit.at !== undefined && !edit.rejected);
  if (needsGaps) piecesOf(head).forEach((track, trackIndex) => {
    const halfFrame = 0.5 / fps;
    const usedByMedia = new Map<string, TimeRange[]>();
    for (const piece of track) {
      if (piece.freezeFrame) continue;
      const span = { start: piece.sourceIn, end: piece.sourceOut };
      const list = usedByMedia.get(piece.mediaId);
      if (list) list.push(span);
      else usedByMedia.set(piece.mediaId, [span]);
    }
    for (const [id, list] of usedByMedia) usedByMedia.set(id, mergeRanges(list, halfFrame));
    const unplayedBefore = (mediaId: string, sourceIn: number): Footage | undefined => {
      const used = usedByMedia.get(mediaId)!;
      const idx = firstIndexBy(used, r => r.end >= sourceIn - halfFrame);
      const cur = used[idx];
      if (!cur || cur.start < sourceIn - halfFrame) return;
      const prevEnd = idx > 0 ? used[idx - 1]!.end : -Infinity;
      if (sourceIn - prevEnd > halfFrame) return { mediaId, start: prevEnd, end: sourceIn };
    };
    const unplayedAfter = (mediaId: string, sourceOut: number): Footage | undefined => {
      const used = usedByMedia.get(mediaId)!;
      const idx = firstIndexBy(used, r => r.end >= sourceOut - halfFrame);
      const cur = used[idx];
      if (!cur || cur.end > sourceOut + halfFrame) return;
      const nextStart = idx + 1 < used.length ? used[idx + 1]!.start : Infinity;
      if (nextStart - sourceOut > halfFrame) return { mediaId, start: sourceOut, end: nextStart };
    };
    /** A frame held from footage the track skips stands at the join that skips it: all of it is out on either side. */
    const unplayedAround = (mediaId: string, source: number): Footage | undefined => {
      const used = usedByMedia.get(mediaId) ?? [], idx = firstIndexBy(used, r => r.end > source + halfFrame);
      const start = used[idx - 1]?.end ?? -Infinity, end = used[idx]?.start ?? Infinity;
      if (end >= source - halfFrame && end - start > halfFrame) return { mediaId, start, end };
    };
    const before = (piece: MediaPiece) => piece.freezeFrame ? unplayedAround(piece.mediaId, piece.sourceIn)
      : piece.reverse ? unplayedAfter(piece.mediaId, piece.sourceOut) : unplayedBefore(piece.mediaId, piece.sourceIn);
    const after = (piece: MediaPiece) => piece.freezeFrame ? unplayedAround(piece.mediaId, piece.sourceIn)
      : piece.reverse ? unplayedBefore(piece.mediaId, piece.sourceIn) : unplayedAfter(piece.mediaId, piece.sourceOut);
    const first = track[0]!, last = track.at(-1)!;
    if (first.timelineIn <= halfFrame) {
      const gap = before(first);
      if (gap) skips.push({ at: 0, apart: false, skipped: { track: trackIndex, gaps: [gap] } });
    }
    if (last.end >= duration - 2 / fps) {
      const gap = after(last);
      if (gap) skips.push({ at: duration, apart: false, skipped: { track: trackIndex, gaps: [gap] } });
    }
    for (let i = 1; i < track.length; i++) {
      const left = track[i - 1]!, right = track[i]!;
      if (left.mediaId !== right.mediaId || right.timelineIn - left.end > 2 / fps) continue;
      // Footage that runs right on, into a held frame too, skips nothing.
      if (Math.abs(closesOn(left) - opensOn(right)) <= halfFrame) continue;
      const afterLeft = after(left);
      const beforeRight = before(right);
      const same = !!afterLeft && !!beforeRight && Math.abs(afterLeft.start - beforeRight.start) <= halfFrame && Math.abs(afterLeft.end - beforeRight.end) <= halfFrame;
      const gaps = [afterLeft, ...same ? [] : [beforeRight]].flatMap(gap => gap ?? []);
      if (gaps.length) skips.push({ at: right.timelineIn, apart: !same, skipped: { track: trackIndex, gaps } });
    }
  });
  skips.sort((x, y) => x.at - y.at);
  type Spot = { start: number; end: number; apart: boolean; tracks: Skipped[] };
  const spots: Spot[] = [];
  for (const { at, apart, skipped } of skips) {
    let merged: Spot | undefined;
    for (let i = spots.length - 1; i >= 0 && at - spots[i]!.end <= 2 / fps; i--) {
      const spot = spots[i]!;
      if (!spot.tracks.some(other => other.track === skipped.track) &&
          (at < duration - 0.5 / fps) === (spot.end < duration - 0.5 / fps) &&
          (spot.start > 0.5 / fps) === (at > 0.5 / fps)) {
        merged = spot;
        break;
      }
    }
    if (merged) {
      merged.end = Math.max(merged.end, at);
      merged.apart &&= apart;
      merged.tracks.push(skipped);
    } else spots.push({ start: at, end: at, apart, tracks: [skipped] });
  }
  spots.sort((a, b) => a.start - b.start || a.end - b.end);
  let maxSpotEnd = -Infinity;
  const spotEnds = spots.map(spot => maxSpotEnd = Math.max(maxSpotEnd, spot.end));
  /** The tracks that play a recording on the working cut's track `index`, or every track when none does. */
  const onItsTrack = <T extends { mediaId: string }>(tracks: T[][], index: number, gaps: Footage[], trackOf: (piece: T) => string) => {
    const id = piecesOf(head)[index]![0]!.track;
    const own = tracks.filter(track => track.some(piece => trackOf(piece) === id && gaps.some(gap => gap.mediaId === piece.mediaId)));
    return own.length ? own : tracks;
  };
  /**
   * What a cut took out, to read against what one track of the working cut skips: from that same track where the cut's
   * version plays the recording on it. A picture moved to sit with its sound plays its recording a few frames off it,
   * so what the sound lost begins that much too soon by the picture's gap: read across the two, the cuts at the end of
   * a video looked moved, and left the list with the question Scarlet asked about one of them (2026-12-17).
   */
  const takenFor = (cut: ThreadEdit | Omit<ThreadEdit, "at">, { track, gaps }: Skipped) => onItsTrack(takenBy(cut), track, gaps, piece => piece.clip.track);
  /**
   * How much of what a cut took out the working cut still skips at a place, with where that is in the cut's version.
   * A track the cut's version didn't have is read against each it had: a picture moved a few frames to sit with its
   * sound skips the same seconds a little later in its recording.
   */
  const outAt = (cut: ThreadEdit | Omit<ThreadEdit, "at">, spot: Spot, availableSource = Infinity, counted: Footage[] = []) => {
    let best: { seconds: number; sourceSeconds: number; range: TimeRange; parts: TimeRange[]; track: RemovedPiece[]; footage: Footage[] } | undefined;
    for (const skipped of spot.tracks) for (const track of takenFor(cut, skipped)) {
      const { gaps } = skipped;
      const parts: TimeRange[] = [], footage: Footage[] = [];
      let seconds = 0, sourceSeconds = 0, start = Infinity, end = -Infinity;
      for (const piece of track) for (const gap of gaps) for (const { start: from, end: to } of piece.mediaId !== gap.mediaId || Math.min(piece.end, gap.end) <= Math.max(piece.start, gap.start) ? []
        : subtractRanges([{ start: Math.max(piece.start, gap.start), end: Math.min(piece.end, gap.end) }], counted.filter(c => c.mediaId === gap.mediaId))) {
        if (to - from <= 1e-6) continue;
        const sourceLength = Math.min(to - from, availableSource - sourceSeconds);
        if (sourceLength <= 0) break;
        const a = sourceToTimeline(piece.clip, piece.clip.reverse ? to : from);
        const b = sourceToTimeline(piece.clip, piece.clip.reverse ? to - sourceLength : from + sourceLength);
        sourceSeconds += sourceLength;
        seconds += Math.abs(b - a);
        start = Math.min(start, a, b);
        end = Math.max(end, a, b);
        parts.push({ start: Math.min(a, b), end: Math.max(a, b) });
        footage.push({ mediaId: gap.mediaId, start: from, end: to });
      }
      if (seconds > (best?.seconds ?? 0)) best = { seconds, sourceSeconds, range: { start, end }, parts, track, footage };
    }
    return best;
  };
  /** The jump on a cut's version at a time of the working cut. */
  const jumpAt = (cut: ThreadEdit, t = cut.at!) => jumpsFrom(cut.beforeCut!.version).find(({ at }) => Math.abs(at - t) <= 1e-6);
  /** What a cut took out that is still out at the join it is at, by what its version plays either side of that join. */
  const outThere = (cut: ThreadEdit): TimeRange | undefined => {
    const { version, removed } = cut.beforeCut!, jump = jumpAt(cut), out = jump && skippedIn(version, jump, removed);
    return out && { start: Math.max(out.start, removed.start), end: Math.min(out.end, removed.end) };
  };
  /** The other cuts at a jump, at the join itself or at either end of shots laid in there since. */
  const cutsAt = ({ from, to }: Pick<Jump, "from" | "to">, cut: ThreadEdit | Omit<ThreadEdit, "at">) => listed.filter(other => other !== cut && other.beforeCut && other.at !== undefined &&
    !other.rejected && other.at >= from - 1 / fps && other.at <= to + 1 / fps);
  /**
   * What else of a cut is out at a join that skips `parts` of it: a shot of another recording that it took whole, or,
   * where the two shots at the join are apart in their recording, what it took of the one on the far side.
   */
  const outBeside = (cut: ThreadEdit, parts: TimeRange[]): TimeRange[] => {
    const jump = jumpAt(cut), out = outThere(cut);
    if (!jump || !out) return [];
    // At the far end of shots laid in there since, what that join skips is in the row of the cut that is there.
    const far = cutsAt(jump, cut).flatMap(other => { const spot = spotAt(other.at!, other); return spot && outAt(cut, spot)?.parts || []; });
    return subtractRanges([out], [...parts, ...far]).filter(r => length(r) > 0.5 / fps);
  };
  /** Where the working cut jumps over all that a cut took, and over what later cuts took on either side of it. */
  const jumpOver = (cut: ThreadEdit | Omit<ThreadEdit, "at">): number | undefined => {
    const { version, removed } = cut.beforeCut!, slack = 0.5 / fps;
    const over = jumpsFrom(version).filter(jump => jump.start <= removed.start + slack && jump.end >= removed.end - slack);
    // Several can: both ends of shots laid in there since, or joins of shots that changed places. The cut is at the one that
    // skips the most of its footage, else where another cut is.
    const most = nearest(cut, over.flatMap(({ at }) => spotAt(at, cut) ?? []));
    return ((most ? over.find(({ at }) => spotAt(at, cut) === most) : over.find(({ at }) => cutsAt({ from: at, to: at }, cut).length)) ?? over[0])?.at;
  };
  const spotAt = (t: number, cut?: ThreadEdit) => {
    const nearby = firstIndex(spotEnds, end => end >= t - 2 / fps);
    const hits: Array<{ spot: Spot; distance: number }> = [];
    for (let i = nearby; i < spots.length && spots[i]!.start <= t + 2 / fps; i++) {
      const spot = spots[i]!;
      const distance = Math.max(spot.start - t, t - spot.end, 0);
      if (distance <= 2 / fps) hits.push({ spot, distance });
    }
    if (hits.length <= 1) return hits[0]?.spot;
    if (cut?.beforeCut) {
      hits.sort((a, b) => (outAt(cut, b.spot)?.seconds ?? 0) - (outAt(cut, a.spot)?.seconds ?? 0) || a.distance - b.distance);
      return hits[0]?.spot;
    }
    hits.sort((a, b) => a.distance - b.distance);
    return hits[0]?.spot;
  };
  const moveTo = (cut: ThreadEdit, at: number) => {
    cut.at = at;
    cut.range = withHandles({ start: at, end: at }, 1.5, duration);
  };
  const nearest = (cut: ThreadEdit | Omit<ThreadEdit, "at">, near: Spot[], from?: number) => near.map(spot => ({ spot, seconds: outAt(cut, spot)?.seconds ?? 0 }))
    .filter(found => found.seconds > 0.5 / fps)
    .sort((x, y) => y.seconds - x.seconds || (from === undefined ? 0 : Math.abs(x.spot.start - from) - Math.abs(y.spot.start - from)))[0]?.spot;
  /** Where a cut whose own place skips none of its footage is: beside a shot it left, else at the join that jumps over it, or that skips the most of it. */
  const placeOf = (cut: ThreadEdit | Omit<ThreadEdit, "at">, from?: number): number | undefined => {
    const { version, removed } = cut.beforeCut!, source = read(version), map = mapFrom(version), back = backTo(version), slack = 0.5 / fps;
    // Nothing plays before the first shot or after the last: there the video itself starts or stops beside the cut.
    const beside = [removed.start <= slack ? 0 : map?.(removed.start, "left"),
      source && removed.end >= timelineDuration(source) - slack ? duration : map?.(removed.end, "right")].filter(t => typeof t === "number");
    // One of the two may be at a join that skips some of it. Otherwise it stays where a shot beside it stops or starts,
    // whatever is laid in on the other side: inside a shot, what played runs right on.
    const own = nearest(cut, beside.flatMap(t => spotAt(t, cut) ?? []), from);
    if (own) return own.start;
    const edge = beside.filter(t => {
      const l = back?.(t, "left") ?? null, r = back?.(t, "right") ?? null;
      if (l !== null && r !== null) return Math.abs(r - l) > slack;
      // Its version can stop there where the video now plays right on: what another go had taken is back.
      const media = new Set(takenBy(cut).flat().map(({ mediaId }) => mediaId));
      return headTracks().some(track => track.clips.some(clip => "mediaId" in clip && media.has(clip.mediaId)) && joinsOf(track).some(join => Math.abs(join - t) <= slack));
    });
    if (edge.length) return from !== undefined && edge.some(t => Math.abs(t - from) <= slack) ? from : edge[0];
    const jump = jumpOver(cut);
    return jump === undefined ? nearest(cut, spots, from)?.start : spotAt(jump, cut)?.start ?? jump;
  };
  // A cut the working cut has no frame beside, or one that sits inside a clip, is at the join its footage is missing at.
  // If a later edit from another request removed or replaced the whole surrounding section (or pushed an interior cut
  // off the start/end of the video) and this request has no surviving cut at that join, retire the outdated cut so the
  // editor isn't asked to review footage that is no longer in the video.
  const threadChangeIds = new Set(thread.changes.map(c => c.id));
  const hasLaterOutsideChange = (cut: Omit<ThreadEdit, "at">) => {
    if (!projectChanges?.length) return false;
    const origin = originChangeById.get(cut.changeId);
    if (!origin) return false;
    return projectChanges.some(other => !threadChangeIds.has(other.id) && other.state === "approved"
      && visible(other.appliedVersion ?? other.toVersion) && isAfter(other, origin));
  };
  for (const cut of adrift) {
    yield;
    if (over.has(cut)) continue;
    const at = placeOf(cut), spot = at === undefined ? undefined : spotAt(at, cut);
    if (at === undefined) continue;
    const ownCutThere = cutsAt({ from: at, to: at }, cut).length > 0 ||
      !!spot && listed.some(other => other.beforeCut && other.at !== undefined && !other.rejected && spotAt(other.at, other) === spot);
    if (!ownCutThere) {
      const beforeTl = cut.beforeCut ? read(cut.beforeCut.version) : undefined;
      const beforeDur = beforeTl ? timelineDuration(beforeTl) : 0;
      const wasInterior = !!cut.beforeCut && cut.beforeCut.removed.start > 0.5 / fps && beforeDur > 0 && cut.beforeCut.removed.end < beforeDur - 0.5 / fps;
      const atEdge = at <= 0.5 / fps || (spot?.end ?? at) >= duration - 0.5 / fps;
      if (hasLaterOutsideChange(cut) || (wasInterior && atEdge)) continue;
    }
    const placed: ThreadEdit = { ...cut, at };
    moveTo(placed, at);
    listed.push(placed);
  }
  for (const cut of listed) {
    yield;
    if (!cut.beforeCut || cut.at === undefined || cut.rejected || spotAt(cut.at, cut)) continue;
    const at = placeOf(cut, cut.at);
    if (at !== undefined) moveTo(cut, at);
  }
  /** What of a cut at a join the join itself doesn't skip (`outBeside`). */
  const besides = new Map<ThreadEdit, { beside: TimeRange[]; track: RemovedPiece[] }>();
  const footageBeside = (cut: ThreadEdit): Footage[] => {
    const { beside, track } = besides.get(cut) ?? { beside: [], track: [] };
    return beside.flatMap(range => track.flatMap(({ mediaId, clip }) => {
      const from = Math.max(clip.timelineIn, range.start), to = Math.min(clipEnd(clip), range.end);
      if (to - from <= 1e-6) return [];
      const a = sourceAt(clip, from), b = sourceAt(clip, to);
      return [{ mediaId, start: Math.min(a, b), end: Math.max(a, b) }];
    }));
  };
  /**
   * Where everything `cuts` took out at `spot` plays in the version `into`, one of them, was cut from as `first`, when that
   * version plays it as one stretch holding what was taken out of it then.
   */
  const wholeOut = (into: ThreadEdit, first: CutOut, cuts: ThreadEdit[], spot: Spot): TimeRange | undefined => {
    const source = read(first.version);
    if (!source) return;
    // Compare one head track's gaps at a time (best-matching track first) so a later picture-sync offset between
    // video and audio of the same recording never unions their shifted gaps into a stretch longer than the cut.
    const versions = cuts.flatMap(cut => [cut, ...versionsOf.get(editKey(cut))?.map(beforeCut => ({ ...cut, beforeCut })) ?? []]);
    const trackGaps = spot.tracks.map(skipped => {
      const { track, gaps } = skipped, takenPieces = versions.flatMap(cut => takenFor(cut, skipped).flat());
      let seconds = 0;
      for (const piece of takenPieces) for (const gap of gaps) {
        if (piece.mediaId !== gap.mediaId) continue;
        const start = Math.max(piece.start, gap.start), end = Math.min(piece.end, gap.end);
        if (end - start > 1e-6) seconds += end - start;
      }
      return { track, gaps, takenPieces, seconds };
    }).sort((a, b) => b.seconds - a.seconds);
    const own = first.removed;
    // The track that still shows the most of it says how much is out: a picture moved since to sit with its sound shows less.
    let most: TimeRange | undefined;
    for (const { track: index, gaps, takenPieces } of trackGaps) {
      const out = takenPieces.flatMap(piece => gaps.flatMap(gap => {
        const start = Math.max(piece.start, gap.start), end = Math.min(piece.end, gap.end);
        return gap.mediaId === piece.mediaId && end - start > 1e-6 ? [{ mediaId: gap.mediaId, start, end }] : [];
      })).concat(cuts.flatMap(cut => cut === into ? [] : footageBeside(cut)));
      for (const track of onItsTrack(piecesOf(source), index, gaps, piece => piece.track)) {
        const placed = out.map(footage => playedAt(track, footage));
        const whole = mergeRanges([...placed.flat(), ...besides.get(into)?.beside ?? []], 1 / fps).find(r => r.start <= own.start + 1 / fps && r.end >= own.end - 1 / fps);
        // A version can play the same footage twice, in a teaser and in the talk: once in the stretch is enough.
        if (whole && placed.every(parts => subtractRanges(parts.map(r => r.source), parts.flatMap(r => r.start >= whole.start - 1e-6 && r.end <= whole.end + 1e-6 ? [r.source] : []))
          .every(r => length(r) <= 1 / fps)) && (!most || length(whole) > length(most) + 1e-6)) most = { start: whole.start, end: whole.end };
      }
    }
    return most;
  };
  /** `from`'s reason to look, on `into`, kept under `from`'s identity so keeping `into` before doesn't settle it. */
  const takeDoubt = (into: ThreadEdit, from: ThreadEdit) => {
    if (!from.check) return;
    const asked = !!into.check;
    if (into.checks || from.checks) {
      const cues = [...(into.checks ?? (into.check ? [{ check: into.check, ...(into.recheck && { at: into.recheck }) }] : [])), ...(from.checks ?? [{ check: from.check, ...(from.recheck && { at: from.recheck }) }])];
      into.checks = cues.filter((cue, i) => cues.findIndex(c => c.check === cue.check &&
        c.reviewRange?.start === cue.reviewRange?.start && c.reviewRange?.end === cue.reviewRange?.end) === i);
    }
    into.check = into.check && into.check !== from.check ? `${into.check}${/[.!?]$/.test(into.check) ? " " : ". "}${from.check}` : from.check;
    // `into` can be the later of the two (a revision its neighbour is folded into): what it asks is the newer question.
    if (asked && order(into) > order(from)) return;
    if (from.recheck) into.recheck = from.recheck;
    if (from.reviewSays) into.reviewSays = from.reviewSays;
    into.reviewRef = from.reviewRef ?? { changeId: from.changeId, spot: from.spot };
    into.reviewChangeId = from.reviewChangeId ?? from.changeId;
  };
  /** Two cuts at one join said as one: both their reasons, and a reason to look either raised. */
  const joinWords = (into: ThreadEdit, from: ThreadEdit) => {
    const reason = into.reason && from.reason && !into.reason.includes(from.reason)
      ? `${into.reason}${/[.!?]$/.test(into.reason) ? " " : ". "}${from.reason}` : into.reason ?? from.reason;
    if (reason) into.reason = reason;
    if (from.check && (from.check !== into.check || from.checks)) takeDoubt(into, from);
  };
  // The cuts at one join share the footage missing there. Each has what the join still skips of its own, the earliest
  // save first and a save that only reshaped a cut already there last. One left with nothing took nothing of its own
  // out: the cut before it takes its sentence and its reason to look.
  const atJoin = new Map<Spot, ThreadEdit[]>();
  for (const cut of listed) {
    yield;
    if (!cut.beforeCut || cut.at === undefined || cut.rejected) continue;
    const spot = spotAt(cut.at, cut);
    if (spot) {
      atJoin.set(spot, [...atJoin.get(spot) ?? [], cut]);
      continue;
    }
    // Where one recording gives way to another the join skips nothing of either: what is out is what the version played there.
    const out = outThere(cut);
    if (out && length(out) < length(cut.beforeCut.removed) - 0.5 / fps) cut.beforeCut = { ...cut.beforeCut, removed: out };
  }
  const folded = new Set<ThreadEdit>();
  /** `from` is one cut with `into` now: whatever names it, or its earlier versions, finds `into`. */
  const fold = (into: ThreadEdit, from: ThreadEdit) => {
    const refs = [{ changeId: from.changeId, spot: from.spot }, ...from.previous, ...from.joined ?? []];
    into.joined = [...into.joined ?? [], ...refs.filter(ref => !matchesEdit(into, ref))];
    folded.add(from);
  };
  for (const [spot, cuts] of atJoin) {
    yield;
    const skipped = Math.max(...spot.tracks.map(({ gaps }) => gaps.reduce((sum, gap) => sum + gap.end - gap.start, 0)));
    let left = skipped, last: ThreadEdit | undefined;
    const counted: Footage[] = [];
    // Of the saves that reshaped it, one that asks for a look is read last, so its words and its reason stay together.
    for (const cut of cuts.sort((x, y) => Number(reshaped.has(x)) - Number(reshaped.has(y)) || (reshaped.has(x) ? Number(!!x.check) - Number(!!y.check) : 0) || order(x) - order(y))) {
      const { removed } = cut.beforeCut!, out = outAt(cut, spot);
      // A cut whose version doesn't show the join's footage is left as it is, with what it says it took.
      if (!out || out.seconds <= 0.5 / fps) {
        besides.set(cut, { beside: outBeside(cut, []), track: takenBy(cut).find(track => track.length) ?? [] });
        last = cut;
        continue;
      }
      // The join's remaining capacity is in source seconds. The label, transcript and preview use
      // the clock of the cut's before version, which can run at a different speed.
      const available = !last ? out : outAt(cut, spot, left, counted);
      counted.push(...available?.footage ?? []);
      const here = Math.min(available?.seconds ?? 0, length(removed));
      const beside = here < length(removed) - 0.5 / fps ? outBeside(cut, out.parts) : [];
      const take = here + beside.reduce((sum, range) => sum + length(range), 0);
      if (beside.length) besides.set(cut, { beside, track: out.track });
      left -= available?.sourceSeconds ?? 0;
      if (take <= 0.5 / fps && last) {
        note(last, cut);
        fold(last, cut);
        continue;
      }
      if (take < length(removed) - 0.5 / fps) {
        // What is still out, where its own version shows it; otherwise that much from where it began.
        const stretches = [...available ? [available.range] : [], ...beside];
        const whole = { start: Math.min(...stretches.map(r => r.start)), end: Math.max(...stretches.map(r => r.end)) };
        const still = Math.abs(length(whole) - take) <= 1 / fps ? whole : { start: removed.start, end: removed.start + take };
        cut.beforeCut = { ...cut.beforeCut!, removed: still };
      }
      last = cut;
    }
    // Saves that each took footage out at one join made one cut: the join plays once, and the editor keeps or rejects
    // what it leaves out as one. On Matt's "reimann 2" the first edit left out the talk before a take, a later save
    // took the first try at its line out beside it, and the list showed nine joins twice, each with half the footage
    // that went (2026-11-23). The earliest keeps its identity and shows it all, from its own version, when that version
    // plays it as one stretch. A dragged edge is saved last and read from the version of the cut it carries on: taken for
    // the latest, a cut that had grown said half of what it took once one was dragged (2026-12-16).
    const each = cuts.filter(cut => !folded.has(cut) && !cut.elsewhere).sort((x, y) => readFrom(x) - readFrom(y) || order(x) - order(y));
    // A revised cut that ran into its neighbour is read from the first of its versions too.
    const firsts = [...each.slice(0, 1).map(cut => ({ cut, first: cut.beforeCut! })), ...each.flatMap(cut => (versionsOf.get(editKey(cut)) ?? []).map(first => ({ cut, first })))]
      .sort((x, y) => readFrom(x.cut, x.first) - readFrom(y.cut, y.first));
    for (const { cut: into, first } of each.length > 1 || (each.length && cuts.some(cut => folded.has(cut) && versionsOf.has(editKey(cut)))) ? firsts : []) {
      // One folded with nothing left to name can have versions that took more: that is part of what is out too.
      const removed = wholeOut(into, first, cuts.filter(cut => !cut.elsewhere), spot);
      if (!removed) continue;
      const rest = each.filter(cut => cut !== into);
      // Its row says what the cut that took the most out said, which names the larger part of what went.
      const most = each.reduce((best, cut) => length(cut.beforeCut!.removed) > length(best.beforeCut!.removed) ? cut : best);
      into.beforeCut = { version: first.version, removed };
      // It took all of it out now: read by its own first piece, a cut with a question left the list (`staleJoin`).
      taken.delete(into);
      for (const cut of rest) {
        joinWords(into, cut);
        fold(into, cut);
      }
      if (most.summary) into.summary = most.summary;
      else delete into.summary;
      break;
    }
  }
  // A single surviving edge can place an old cut on the wrong side of a newly inserted take. Check the
  // finished join after folding revisions, so a widened cut still gets credit for the whole passage it skips.
  // A caption or transition can prevent dragging without changing either side of the cut.
  const staleJoin = (cut: ThreadEdit) => {
    if (!cut.beforeCut || cut.at === undefined || !pendingCutReview(cut)) return false;
    const { version, removed } = cut.beforeCut;
    const before = read(version), map = mapFrom(version);
    if (!before || !map) return false;
    const halfFrame = 0.5 / fps;
    // A frame given back at the end of the video leaves the cut's own time a frame short of the join it is at.
    const spot = spotAt(cut.at, cut), at = spot ?? { start: cut.at, end: cut.at };
    // At the end of a recording only one edge is real. Never treat a displaced interior cut as a trim. A save can lose
    // the recording's last frame to a rounding: what later cuts took up to there then ends a frame short of the first
    // version's end, and the cut at the end of a video left the list with the question Scarlet asked about it (2026-12-18).
    const opening = at.start <= halfFrame, closing = at.end >= duration - halfFrame;
    if (opening !== removed.start <= (opening ? 2 / fps : halfFrame) ||
      closing !== removed.end >= timelineDuration(before) - (closing ? 2 / fps : halfFrame)) return true;
    // At either end of the video, the frame or two beside the cut can have gone the same way.
    const edge = (t: number, side: "left" | "right") => (opening || closing ? [0, 1, 2] : [0])
      .map(frames => map(side === "left" ? t - frames / fps : t + frames / fps, side)).find(at => at !== null) ?? null;
    const left = opening ? 0 : edge(removed.start, "left"), right = closing ? duration : edge(removed.end, "right");
    if (left !== null && right !== null && Math.abs(left - right) <= halfFrame && Math.abs(left - at.start) <= 1 / fps + 1e-6) return false;
    if (opening || closing) return true;
    // An adjacent cut can meet this one. They still share a real gap on the same recording, or one join between the
    // two shots its own version played there, unlike the gaps on opposite sides of an insertion.
    const jump = jumpAt(cut), there = outThere(cut);
    const out = Math.max(spot && !spot.apart ? outAt(cut, spot)?.seconds ?? 0 : 0, jump && there && jump.to - jump.from <= halfFrame ? length(there) : 0);
    return out < length(removed) - halfFrame;
  };
  for (const edit of listed) {
    yield;
    if (folded.has(edit) || !staleJoin(edit)) continue;
    const passage = survivingFlag(edit);
    if (passage) reviewPassage(edit, passage);
    else folded.add(edit);
  }
  // A save Scarlet named no edit for, where the video plays as it did (`quietly`), finished the edits round it: on
  // Matt's "reimann 2" a pass that had cut and placed the interviews then moved their sound to the dialogue track and
  // eased fourteen joins with two-frame fades, and the list showed nineteen more edits to look at, a frame or two each
  // at a join or the length of a clip already listed (2026-11-23). Such a place has no row. A doubt Scarlet raised
  // about it goes to the edit there, a cut whose join it is at before one it lies in or touches, and stays listed
  // when there is none.
  const near = 2 / fps;
  const stretchOf = (edit: ThreadEdit) => edit.at !== undefined ? { start: edit.at, end: edit.at } : edit.range;
  const others = listed.filter(edit => !folded.has(edit) && !quietly.has(edit) && !edit.rejected);
  for (const edit of listed) {
    yield;
    if (!quietly.has(edit) || folded.has(edit) || edit.marker || edit.elsewhere || edit.previous.length) continue;
    if (edit.check) {
      const own = stretchOf(edit), spans = (other: ThreadEdit, slack: number) => {
        const it = stretchOf(other);
        return it.start <= own.end + slack && own.start <= it.end + slack;
      };
      const into = others.find(other => other.beforeCut && spans(other, near)) ??
        others.find(other => { const it = stretchOf(other); return it.start <= own.start + near && own.end <= it.end + near; }) ??
        others.find(other => spans(other, near));
      if (!into) continue;
      takeDoubt(into, edit);
    }
    folded.add(edit);
  }
  return groupReviewEdits(listed.filter(edit => !folded.has(edit)), thread.changes)
    .sort((a, b) => (a.at ?? a.range.start) - (b.at ?? b.range.start));
}
