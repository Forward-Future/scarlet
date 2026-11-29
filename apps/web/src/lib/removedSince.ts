import { clipEnd, makeTimeMap, timelineDuration, type TimeRange, type Timeline } from "@scarlet/timeline";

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
  const toBefore = makeTimeMap(now, before, fps);
  const end = timelineDuration(now), beforeEnd = timelineDuration(before);
  const points = new Set([0, end]);
  for (const track of now.tracks) for (const clip of track.clips) {
    if (clip.kind === "media" && clip.enabled !== false) { points.add(clip.timelineIn); points.add(clipEnd(clip)); }
  }
  const out: Removal[] = [];
  for (const at of [...points].sort((a, b) => a - b)) {
    if (at < 0 || at > end + 1e-6) continue;
    const from = at <= 1e-6 ? 0 : toBefore(at, "left");
    const to = at >= end - 1e-6 ? beforeEnd : toBefore(at, "right");
    if (from === null || to === null || to - from < 0.5 / fps) continue;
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
  const tol = 2 / fps;
  const out: Removal[] = [];
  for (const { removed, at } of removals) {
    // A removal rigidly shifted by a small picture-sync offset from an already-shown cut of the same length is that
    // same cut in another track's clock — not a separate neighboring sliver beside its edge.
    const sameShiftedCut = normalized.some(s => {
      const dStart = removed.start - s.removed.start;
      const dEnd = removed.end - s.removed.end;
      if (dStart * dEnd <= 0 || Math.abs(dStart - dEnd) > tol) return false;
      if (s.at !== undefined) return Math.abs(at - s.at) <= tol && Math.abs(dStart) <= 1;
      return Math.abs(dStart) <= 0.5 && removed.start < s.removed.end && removed.end > s.removed.start;
    });
    if (sameShiftedCut) continue;
    let pieces: TimeRange[] = [removed];
    for (const { removed: s } of normalized) pieces = pieces.flatMap(p => s.end <= p.start || s.start >= p.end ? [p]
      : [{ start: p.start, end: s.start }, { start: s.end, end: p.end }].filter(q => q.end > q.start));
    for (const piece of pieces) if (piece.end - piece.start >= 3 / fps) out.push({ removed: piece, at });
  }
  return out;
}
