import { applyOpInPlace, cutSliverLimit, frameAlignedRemoval, makeTimeMap, mergeRanges, onFrame, removedJoins, snapRangeToCutJoins, sourceToTimeline, timelineCutJoins, timelineDuration, type Timeline, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import type { Task } from "./tasks.js";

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
    return end > start ? [{ start: at(start), end: at(end) }] : [];
  });
}

/** Bound timeline removals to the editor's selection, including trimmed or reused source clips. */
export function cutScope(tl: Timeline, anchor: Task["context"] | undefined, requested?: TimeRange, local = false): TimeRange {
  const duration = timelineDuration(tl);
  const selected = selectedRange(anchor);
  if (local && !requested && !(selected && !anchor?.mediaId)) throw new Error("Supply the local timeline range for the pause edit.");
  if (anchor?.mediaId && selected && !requested) throw new Error("Map the selected source range to timeline seconds.");
  const scope = requested ?? selected ?? { start: 0, end: duration };
  if (scope.start < 0 || scope.start >= scope.end || scope.end > duration) throw new Error("Choose a nonempty range inside the timeline.");
  if (!anchor?.mediaId) {
    if (selected && (scope.start < selected.start || scope.end > selected.end)) throw new Error("Stay inside the selected timeline range.");
    if (local && !selected && anchor?.time !== undefined && (anchor.time < scope.start || anchor.time > scope.end))
      throw new Error("The local range must contain the pinned playhead.");
    return scope;
  }
  if (!selected && !(local && anchor.time !== undefined)) return scope;
  const placements = selectionPlacements(tl, anchor);
  if (selected) {
    const placement = mergeRanges(placements).find(p => scope.start >= p.start - 1e-6 && scope.end <= p.end + 1e-6);
    if (placement && placement.end > scope.start && placement.start < scope.end)
      return { start: Math.max(scope.start, placement.start), end: Math.min(scope.end, placement.end) };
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
      return { start, end };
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
    if (op.op !== "rippleDelete" || op.trackIds || op.end <= op.start || op.start < scope.start - 1e-6 || op.end > askedEnd + 1e-6)
      throw new Error("Ripple operations must stay inside the selected timeline range as it shortens.");
    const shifted = drift.place(op);
    const placed = { start: Math.min(Math.max(shifted.start, scope.start), end), end: Math.max(Math.min(shifted.end, end), scope.start) };
    const met = cur && placed.end > placed.start
      ? snapRangeToCutJoins(placed, timelineCutJoins(cur), sliver, { min: scope.start, max: end })
      : { range: placed, snapped: [] };
    const aligned = frameAlignedRemoval(met.range, fps, { start: scope.start, end });
    if (met.snapped.some(s => s.side === "start")) aligned.start = Math.max(scope.start, onFrame(met.range.start, fps));
    if (met.snapped.some(s => s.side === "end")) aligned.end = Math.min(end, onFrame(met.range.end, fps));
    if (runsToEnd && Math.abs(met.range.end - end) < 1e-6) aligned.end = end;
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
