import { applyOpInPlace, cutSliverLimit, frameAlignedRemoval, LIMIT_SLACK, makeTimeMap, mergeRanges, removedJoins, snapRangeToCutJoins, sourceToTimeline, stopAtCutJoins, timelineCutJoins, timelineDuration, type CutEditPlaced, type ProposedOp, type Timeline, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import type { Task } from "./tasks.js";
import { NAMED_SLACK } from "./threadEdits.js";

/**
 * The range the editor selected for a request, in the seconds its context gives. A request sent from an applied edit
 * carries where that edit plays (for a cut, its join and a moment either side). That is what the editor had open, not
 * a selection: "take out the sentence before this too" reaches outside it.
 */
export function selectedRange(anchor: Task["context"] | undefined): TimeRange | undefined {
  if (anchor?.time === undefined || anchor.end === undefined) return undefined;
  return anchor.changeId && anchor.editIndex !== undefined ? undefined : { start: anchor.time, end: anchor.end };
}

/** Translate the selected passage or pinned playhead to the version about to be edited. */
export function cutAnchorOn(anchor: Task["context"], timeline: Timeline, original?: Timeline): Task["context"] {
  const saved = anchor.dialogueRange;
  const selected = saved ? { ...anchor, mediaId: undefined, changeId: undefined, time: saved.start, end: saved.end } : anchor;
  if (selected.mediaId || selected.time === undefined || !original || original.version === timeline.version) return selected;
  const map = makeTimeMap(original, timeline);
  const back = makeTimeMap(timeline, original);
  let joins: ReturnType<typeof removedJoins> | undefined;
  const edge = (time: number, side: "left" | "right") => {
    // The same source time can survive in another copy of the clip. Confirm this is the editor's placement.
    for (const direction of [side, side === "left" ? "right" : "left"] as const) {
      const mapped = map(time, direction);
      const returned = mapped === null ? null : back(mapped, direction);
      if (mapped !== null && returned !== null && Math.abs(returned - time) < 1e-6) return mapped;
    }
    // A previous part may have removed the frame at the original edge. That edge now sits at its join.
    joins ??= removedJoins(original, timeline);
    return joins.find(j => j.removed.start <= time && time <= j.removed.end)?.at ?? null;
  };
  const start = edge(selected.time, "right");
  const end = selected.end === undefined ? undefined : edge(selected.end, "left");
  if (start === null || end === null || (end !== undefined && start > end))
    throw new Error("The selected passage changed. Inspect its current location and ask the editor to select it again.");
  return { ...selected, time: start, end };
}

/** All timeline placements of a selection; a source playhead maps to zero-length placements. */
export function selectionPlacements(tl: Timeline, anchor: Task["context"]): TimeRange[] {
  const selected = selectedRange(anchor) ?? (anchor.time === undefined ? undefined : { start: anchor.time, end: anchor.time });
  if (!selected) return [];
  if (!anchor.mediaId) return [selected];
  return tl.tracks.flatMap(track => track.clips).flatMap(clip => {
    if (clip.kind !== "media" || !clip.enabled || clip.mediaId !== anchor.mediaId) return [];
    const at = (t: number) => sourceToTimeline(clip, t);
    if (selected.start === selected.end) {
      const pin = selected.start;
      return pin >= clip.sourceIn && pin <= clip.sourceOut ? [{ start: at(pin), end: at(pin) }] : [];
    }
    const start = Math.max(selected.start, clip.sourceIn), end = Math.min(selected.end, clip.sourceOut);
    if (end <= start) return [];
    // A clip that plays backward reaches the later source time first.
    const [a, b] = [at(start), at(end)];
    return [{ start: Math.min(a, b), end: Math.max(a, b) }];
  });
}

/**
 * How far from a limit an edge the model gives still is that limit, in seconds. A request says the marked stretch to the
 * hundredth and the tools say times to four decimals, so the edge comes back up to 5 ms off, to either side.
 */
const TOLD_SLACK = 0.005 + 1e-6;

/** `r` with an edge the model read off `limits` put back on it exactly. */
export function onLimits(r: TimeRange, limits: TimeRange): TimeRange {
  const near = (t: number, limit: number) => Math.abs(t - limit) <= TOLD_SLACK ? limit : t;
  return { start: near(r.start, limits.start), end: near(r.end, limits.end) };
}

/** The marked stretch wherever it plays, for a save that does more than cut. One kept to the millisecond reaches the end of the video as `cutScope`'s does. */
export function markedStretches(tl: Timeline, anchor: Task["context"]): TimeRange[] {
  const video = { start: 0, end: timelineDuration(tl) };
  return mergeRanges(selectionPlacements(tl, anchor), 1e-6).map(m => onLimits(m, video));
}

/**
 * `limits` out to a join a rounding past either end. A join can sit between two frames, and then only the join tells
 * which time the limit was read off. It never comes in, so what was asked for inside the limits still is.
 */
function toJoins(limits: TimeRange, joins: readonly number[]): TimeRange {
  return {
    start: joins.find(j => j <= limits.start && limits.start - j <= LIMIT_SLACK) ?? limits.start,
    end: joins.find(j => j >= limits.end && j - limits.end <= LIMIT_SLACK) ?? limits.end,
  };
}

/** `r` back inside `limits` where a frame took it a little past them, as the frame of a mark kept to the millisecond can. */
export function insideLimits(r: TimeRange, limits: TimeRange): TimeRange {
  const past = (by: number) => by > 0 && by <= 0.001;
  return { start: past(limits.start - r.start) ? limits.start : r.start, end: past(r.end - limits.end) ? limits.end : r.end };
}

/** Where `r` plays once `removed` is out of every track: a time inside that is at its join. */
export function afterRemoval(r: TimeRange, removed: TimeRange): TimeRange {
  const at = (t: number) => t <= removed.start ? t : Math.max(removed.start, t - (removed.end - removed.start));
  return { start: at(r.start), end: at(r.end) };
}

/** A range as a refusal names it, to the digits the tools give times in. */
const named = (r: TimeRange) => `${+r.start.toFixed(4)}–${+r.end.toFixed(4)} s`;

/** Bound timeline removals to the editor's selection, including trimmed or reused source clips. */
export function cutScope(tl: Timeline, anchor: Task["context"] | undefined, requested?: TimeRange, local = false): TimeRange {
  const duration = timelineDuration(tl), video = { start: 0, end: duration };
  const selected = selectedRange(anchor);
  if (local && !requested && !(selected && !anchor?.mediaId)) throw new Error("Supply the local timeline range for the pause edit.");
  if (anchor?.mediaId && selected && !requested) throw new Error("Map the selected source range to timeline seconds.");
  const limits = selected && !anchor?.mediaId ? onLimits(selected, video) : video;
  const scope = onLimits(requested ? toJoins(requested, timelineCutJoins(tl)) : limits, limits);
  if (scope.start < 0 || scope.start >= scope.end || scope.end > duration) throw new Error("Choose a nonempty range inside the timeline.");
  if (!anchor?.mediaId) {
    if (scope.start < limits.start || scope.end > limits.end) throw new Error(`Stay inside the selected timeline range. It is ${named(limits)}.`);
    if (local && !selected && anchor?.time !== undefined && (anchor.time < scope.start || anchor.time > scope.end))
      throw new Error("The local range must contain the pinned playhead.");
    return scope;
  }
  if (!selected && !(local && anchor.time !== undefined)) return scope;
  const placements = selectionPlacements(tl, anchor);
  if (selected) {
    for (const placement of mergeRanges(placements)) {
      const inside = onLimits(scope, placement);
      if (inside.start >= placement.start && inside.end <= placement.end && inside.end > inside.start) return inside;
    }
  } else if (placements.some(p => scope.start <= p.start && p.start <= scope.end)) return scope;
  throw new Error("Stay within the selected source placement on the timeline.");
}

/**
 * Ripple removals run in order, each written on the edit the ones before it leave as they were asked. Each goes on
 * whole frames on its own, so it takes out a little less (or, under a frame, more) than asked, and everything after
 * it plays that much later than the next removal's times assume. `place` moves a later range by what each earlier
 * removal before it left (asked length less removed length) before it goes on frames; `removed` records each
 * all-track removal as asked and as made. Without this every cut came out about a frame early on the footage for
 * each cut before it: at 30 fps, 10.010–12.020 s took out 10.0333–12.0 s, and the next removal, at 20–21 s,
 * landed 0.0433 s early.
 *
 * A start at an earlier removal's join is the first footage kept after it and moves; an end there is the footage
 * before it and stays.
 */
export function rippleDrift() {
  /** Where each earlier removal joins, on the edit as asked, and how much later than asked everything after it plays. */
  const marks: Array<{ at: number; shift: number }> = [];
  const EPS = 1e-9;
  return {
    place(r: TimeRange): TimeRange {
      let start = r.start, end = r.end;
      for (const m of marks) {
        if (m.at <= r.start + EPS) start += m.shift;
        if (m.at < r.end - EPS) end += m.shift;
      }
      // A removal under a frame at the very start goes out to a whole one, more than was asked.
      return { start: Math.max(0, start), end: Math.max(0, end) };
    },
    removed(asked: TimeRange, removed: TimeRange) {
      const length = asked.end - asked.start;
      // Earlier joins after this removal come nearer by what it was asked to take out; one inside it is at its join.
      for (const m of marks) m.at = m.at >= asked.end ? m.at - length : m.at > asked.start ? asked.start : m.at;
      const shift = length - (removed.end - removed.start);
      if (Math.abs(shift) > EPS) marks.push({ at: asked.start, shift });
    },
    /** A gap opened across every track, as asked: earlier joins after it go later by its length. */
    inserted(at: number, duration: number) {
      for (const m of marks) if (m.at >= at - EPS) m.at += duration;
    },
    /**
     * A cut put back or moved, as `expandCutEdits` placed it: earlier joins after it go later by what it gives back, and
     * everything after it by what whole frames added to that. Returns where its join was, on the edit as asked.
     */
    moved({ on, shift, asked }: CutEditPlaced): number {
      const at = marks.toSorted((a, b) => a.at - b.at).reduce((t, m) => m.at <= t - m.shift + EPS ? t - m.shift : t, on);
      for (const m of marks) if (m.at > at + EPS) m.at += asked.shift;
      if (Math.abs(shift - asked.shift) > EPS) marks.push({ at: at + asked.by, shift: shift - asked.shift });
      return at;
    },
  };
}

/**
 * Any other op with times in the save is written on the edit the earlier removals leave as asked too: a caption, a
 * clip, a marker or a split after a removal that went onto frames moves by what it left in, as a later removal does,
 * or it lands early on the footage (about a frame for each removal before it). Nothing moves before the first such
 * removal, and the times keep their distances from each other (a crossfade's overhang stays where it was on its join).
 */
export function driftOp<T extends { op: string }>(op: T, drift: ReturnType<typeof rippleDrift>): T {
  const at = (t: unknown) => typeof t === "number" ? drift.place({ start: t, end: t }).start : t;
  const by = (t: unknown) => typeof t === "number" ? (at(t) as number) - t : 0;
  const o = op as unknown as Record<string, unknown>;
  const moveWords = (words: unknown, delta: number) => Array.isArray(words) && delta
    ? words.map(w => w && typeof w === "object" && typeof (w as { start?: unknown }).start === "number"
      ? { ...w, start: (w as { start: number }).start + delta, end: (w as { end: number }).end + delta } : w)
    : words;
  const moveClipTimes = (clip: unknown) => {
    if (!clip || typeof clip !== "object") return clip;
    const c = clip as Record<string, unknown>;
    const delta = by(c.timelineIn);
    if (!delta) return clip;
    return { ...c, timelineIn: (c.timelineIn as number) + delta,
      ...(typeof c.timelineOut === "number" && { timelineOut: c.timelineOut + delta }),
      ...(c.words !== undefined && { words: moveWords(c.words, delta) }) };
  };
  const moved = (patch: Record<string, unknown>) => ({ ...op, ...patch }) as T;
  switch (op.op) {
    case "addClip": return moved({ clip: moveClipTimes(o.clip) });
    // A new track can come with its clips, each written on that same edit.
    case "addTrack": {
      const track = o.track as { clips?: unknown } | undefined;
      return Array.isArray(track?.clips) ? moved({ track: { ...track, clips: track.clips.map(moveClipTimes) } }) : op;
    }
    case "updateClip": return o.patch && typeof o.patch === "object" && typeof (o.patch as Record<string, unknown>).timelineIn === "number"
      ? moved({ patch: moveClipTimes(o.patch) }) : op;
    case "moveClip": return moved({ timelineIn: at(o.timelineIn) });
    case "splitClip": return moved({ at: at(o.at) });
    case "rippleInsertGap": return moved({ at: at(o.at) });
    case "addMarker": case "updateMarker": {
      const key = op.op === "addMarker" ? "marker" : "patch";
      const m = o[key] as Record<string, unknown> | undefined;
      if (!m || typeof m.time !== "number") return op;
      const range = drift.place({ start: m.time, end: typeof m.end === "number" ? m.end : m.time });
      return moved({ [key]: { ...m, time: range.start, ...(typeof m.end === "number" && { end: Math.max(range.start, range.end) }) } });
    }
    default: return op;
  }
}

/**
 * The names of a save's edits, written on the video its removals leave as asked, where those edits are once the removals
 * are on whole frames: `made` is `asked` step for step, and `cutEdits` where its cuts put back or moved went. A cut is
 * named at its join and goes to the one its removal made. Any other name moves as the save's other steps do. Left as
 * written, the names of all but the first few cuts were too far from their joins for the rows to find them, and those
 * rows had no Before and no Reject.
 */
export function namesOnFrames<T extends { kind?: string; range: TimeRange }>(edits: readonly T[], asked: readonly ProposedOp[], made: readonly ProposedOp[], cutEdits: readonly CutEditPlaced[] = []): T[] {
  const drift = rippleDrift();
  let joins: Array<{ asked: number; made: number }> = [], asWritten = true, nth = 0;
  const same = (a: number, b: number) => Math.abs(a - b) < 1e-5;
  const past = (at: number, removed: TimeRange) => afterRemoval({ start: at, end: at }, removed).start;
  const opened = (at: number, gap: { at: number; duration: number }) => at >= gap.at - 1e-9 ? at + gap.duration : at;
  for (const [i, op] of asked.entries()) {
    const step = made[i];
    if (op.op === "rippleDelete" && step?.op === "rippleDelete" && !op.trackIds) {
      joins = [...joins.map(j => ({ asked: past(j.asked, op), made: past(j.made, step) })), { asked: op.start, made: step.start }];
      drift.removed(op, step);
      asWritten &&= same(op.start, step.start) && same(op.end, step.end);
    } else if (op.op === "rippleInsertGap" && step?.op === "rippleInsertGap" && !op.trackIds) {
      joins = joins.map(j => ({ asked: opened(j.asked, op), made: opened(j.made, step) }));
      drift.inserted(op.at, op.duration);
    } else if (op.op === "restoreCut" || op.op === "adjustCut") {
      const cut = cutEdits[nth++];
      if (!cut) continue;
      const { on, by, shift } = cut, at = drift.moved(cut);
      joins = joins.map(j => j.made > on + 1e-6 ? { asked: j.asked + cut.asked.shift, made: j.made + shift } : j);
      if (!cut.restored) joins.push({ asked: at + cut.asked.by, made: on + by });
      asWritten &&= same(cut.asked.by, by) && same(cut.asked.shift, shift);
    }
  }
  // The save's other steps are moved only where it removes something, and so are their names.
  const stepsMove = asked.some(op => op.op === "rippleDelete");
  return edits.map(edit => {
    const { start, end } = edit.range;
    // The save refuses a range written backward, in the times it was given. One already on frames keeps its names: the
    // engine is sent a cut put back as the clips it moves, and wouldn't know the joins after it went later.
    if (asWritten || end < start) return edit;
    const off = (j: { asked: number }) => Math.abs(j.asked - start);
    const join = start === end && (edit.kind ?? "cut") === "cut"
      ? joins.filter(j => off(j) <= NAMED_SLACK + 1e-6).sort((a, b) => off(a) - off(b))[0] : undefined;
    const at = join ? { start: join.made, end: join.made } : stepsMove ? drift.place(edit.range) : edit.range;
    return { ...edit, range: { start: at.start, end: Math.max(at.start, at.end) } };
  });
}

/**
 * Each synchronized ripple shortens the selected passage for the next one. Check and measure the ranges that will play.
 * A removal is checked against the selection as the removals before it were asked, which is the edit it was written on,
 * and placed inside the selection as they were made: an earlier removal rounded out to a whole frame can carry a later
 * one's start a little before the selection's, where it is held.
 */
export function boundedRippleOps(ops: readonly TimelineOp[], scope: TimeRange, fps: number, duration: number, base?: Timeline) {
  let end = scope.end, askedEnd = scope.end;
  const runsToEnd = Math.abs(duration - end) < 1e-6;
  const drift = rippleDrift();
  const sliver = cutSliverLimit(fps);
  // Only the next removal needs a working copy to locate its neighboring joins.
  let cur = base && ops.length > 1 ? structuredClone(base) : base;
  return ops.map((op, i) => {
    const left = { start: scope.start, end: askedEnd };
    const outside = () => new Error(`Ripple operations must stay inside the selected timeline range as it shortens. For ops[${i}] it is ${named(left)}.`);
    if (op.op !== "rippleDelete" || op.trackIds || op.end <= op.start) throw outside();
    const asked = onLimits(op, left);
    if (asked.start < left.start || asked.end > left.end || asked.end <= asked.start) throw outside();
    const shifted = drift.place(op), joins = cur ? timelineCutJoins(cur) : [];
    const limits = toJoins({ start: scope.start, end }, joins);
    // An edge at the selection's own is wherever the removals before this one left that.
    const placed = {
      start: asked.start === left.start ? limits.start : Math.min(Math.max(shifted.start, limits.start), limits.end),
      end: asked.end === left.end ? limits.end : Math.max(Math.min(shifted.end, limits.end), limits.start),
    };
    const met = placed.end > placed.start ? snapRangeToCutJoins(placed, joins, sliver, { min: limits.start, max: limits.end }).range : placed;
    const aligned = stopAtCutJoins(met, frameAlignedRemoval(met, fps, limits), joins, fps);
    if (runsToEnd && Math.abs(met.end - end) < 1e-6) aligned.end = end;
    const nextOp = { ...op, ...aligned };
    if (cur && i + 1 < ops.length) {
      try { cur = applyOpInPlace(cur, nextOp); } catch { cur = undefined; }
    }
    drift.removed(op, aligned);
    end -= aligned.end - aligned.start;
    askedEnd -= op.end - op.start;
    return nextOp;
  });
}
