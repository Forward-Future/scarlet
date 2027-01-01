import { clipEnd, firstIndex, intervalCandidates, mainFootage, makeTimeMap, timelineDuration, type TimeMap, type TimeRange, type Timeline } from "@scarlet/timeline";

export interface Removal {
  /** The footage that came out, in the clock of the earlier version. */
  removed: TimeRange;
  /** Where it joins in the later version. */
  at: number;
}

/**
 * The footage `before` has that `now` doesn't, wherever `now` jumps over it, each passage in `before`'s clock with its
 * join on `now`. Footage `now` added or holds in another order isn't counted.
 */
export function removedSince(before: Timeline, now: Timeline, fps: number): Removal[] {
  return since(before, now, fps).removals.map(({ removed, at }) => ({ removed: { ...removed }, at }));
}

/** `makeTimeMap(now, before, fps)`, shared with `removedSince`. */
export function timeMapBack(before: Timeline, now: Timeline, fps: number): TimeMap {
  return since(before, now, fps).toBefore;
}

/** Every cut of a pass is prepared against the same two versions, so each earlier one keeps its last comparison. */
const compared = new WeakMap<Timeline, { now: Timeline; fps: number; toBefore: TimeMap; removals: Removal[] }>();

function since(before: Timeline, now: Timeline, fps: number) {
  let pair = compared.get(before);
  if (!pair || pair.now !== now || pair.fps !== fps) {
    const toBefore = makeTimeMap(now, before, fps);
    pair = { now, fps, toBefore, removals: readRemovals(before, now, fps, toBefore) };
    compared.set(before, pair);
  }
  return pair;
}

function readRemovals(before: Timeline, now: Timeline, fps: number, toBefore: TimeMap): Removal[] {
  const end = timelineDuration(now), beforeEnd = timelineDuration(before);
  const points = new Set([0, end]);
  for (const track of now.tracks) for (const clip of track.clips) {
    if (clip.kind === "media" && clip.enabled !== false) { points.add(clip.timelineIn); points.add(clipEnd(clip)); }
  }
  // Where each stretch of `now`'s picture starts in `before`'s clock. A removal runs from its join's left side to the next
  // of these at most: a take `now` moved to the front plays footage from late in `before` first, and everything up to it
  // read as one removal. Matt's second opening, moved there from 18:55, shaded 19 minutes as one cut (2026-11-29).
  const played = (mainFootage(now)?.clips ?? []).flatMap(c => c.kind !== "media" || c.enabled === false ? []
    : [toBefore(c.timelineIn, "right")]).filter((t): t is number => t !== null).sort((a, b) => a - b);
  const out: Removal[] = [];
  for (const at of [...points].sort((a, b) => a - b)) {
    if (at < 0 || at > end + 1e-6) continue;
    const from = at <= 1e-6 ? 0 : toBefore(at, "left");
    const right = at >= end - 1e-6 ? beforeEnd : toBefore(at, "right");
    if (from === null || right === null) continue;
    const to = Math.min(right, played[firstIndex(played, t => t > from + 0.5 / fps)] ?? right);
    if (to - from < 0.5 / fps) continue;
    const last = out.at(-1);
    if (last && from <= last.removed.end + 1e-6 && to >= last.removed.start - 1e-6) {
      last.removed = { start: Math.min(last.removed.start, from), end: Math.max(last.removed.end, to) };
    } else out.push({ removed: { start: from, end: to }, at });
  }
  return out;
}

/** A cut passage already shown on the timeline, optionally paired with its join time on the working cut. */
export type ShownRemoval = TimeRange | { removed: TimeRange; at?: number };

/** What is left of each removal once the passages already shown are taken out, leaving out slivers under a few frames. */
export function besides(removals: Removal[], shown: readonly ShownRemoval[], fps: number): Removal[] {
  const normalized = shown.map(item => "removed" in item ? item : { removed: item, at: undefined });
  // A long pass compares hundreds of gaps with hundreds of already-shown cuts. Only overlaps and
  // cuts shifted by up to a second (below) can change a gap. Keep their original subtraction order.
  const nearby = intervalCandidates(normalized, s => s.removed.start, s => s.removed.end);
  const tol = 2 / fps;
  const out: Removal[] = [];
  for (const { removed, at } of removals) {
    // A removal rigidly shifted by a small picture-sync offset from an already-shown cut of the same length is that
    // same cut in another track's clock — not a separate neighboring sliver beside its edge.
    const candidates = nearby(removed.start - 1, removed.end + 1);
    const sameShiftedCut = candidates.some(s => {
      const dStart = removed.start - s.removed.start;
      const dEnd = removed.end - s.removed.end;
      if (dStart * dEnd <= 0 || Math.abs(dStart - dEnd) > tol) return false;
      if (s.at !== undefined) return Math.abs(at - s.at) <= tol && Math.abs(dStart) <= 1;
      return Math.abs(dStart) <= 0.5 && removed.start < s.removed.end && removed.end > s.removed.start;
    });
    if (sameShiftedCut) continue;
    let pieces: TimeRange[] = [removed];
    for (const { removed: s } of candidates) pieces = pieces.flatMap(p => s.end <= p.start || s.start >= p.end ? [p]
      : [{ start: p.start, end: s.start }, { start: s.end, end: p.end }].filter(q => q.end > q.start));
    for (const piece of pieces) if (piece.end - piece.start >= 3 / fps) out.push({ removed: piece, at });
  }
  return out;
}
