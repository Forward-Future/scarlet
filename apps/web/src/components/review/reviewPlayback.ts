import { firstIndexBy, type TimeRange } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { editPlaybackRange } from "../../lib/editPlaybackRange";
import type { CutToPrepare } from "./usePrepareNextCut";

export interface PlaybackBatch { key: string; version: string; times: number[] }
export type ReviewTarget = CutToPrepare | PlaybackBatch;

function playbackBatch(version: string, times: number[]): PlaybackBatch {
  return { key: JSON.stringify(["passage", version, times]), version, times };
}

/** A long Before is seekable throughout, even when its default audition skips the middle.
 * Keep both ends in the first request, then fill each intervening player section once. */
export function beforeBatches(version: string, sections: readonly TimeRange[], range: TimeRange, cut: TimeRange) {
  const first = firstIndexBy(sections, section => section.end > range.start);
  const end = firstIndexBy(sections, section => section.start >= range.end);
  const indices = new Set([first, firstIndexBy(sections, section => section.end > cut.end),
    firstIndexBy(sections, section => section.end > cut.start)]);
  for (let i = first; i < end; i++) indices.add(i);
  const times = Array.from(indices).filter(i => i < end).map(i => sections[i]!.start);
  const batches: PlaybackBatch[] = [];
  for (let i = 0; i < times.length; i += 3) batches.push(playbackBatch(version, times.slice(i, i + 3)));
  return batches;
}

/** Ordinary edits play the working timeline, including the lead-in and tail used by the player. */
export function reviewPassage(edit: ThreadEdit, duration: number, range = edit.range, check?: TimeRange) {
  return check ? editPlaybackRange(check, duration) : edit.at === undefined ? editPlaybackRange(range, duration) : edit.range;
}

/**
 * Use the player's section boundaries, so an edit and its neighbors can share the same work.
 * Give every row a start before filling long passages. The engine takes up to three positions per request.
 */
export function reviewPlaybackQueue(version: string, sections: readonly TimeRange[]) {
  const targets = new Map<string, ReviewTarget>();
  const seen = new Set<number>();
  const tails: { from: number; end: number }[] = [];
  function batch(from: number, end: number) {
    const times: number[] = [];
    for (let i = from; i < end; i++) {
      if (seen.has(i)) continue;
      seen.add(i);
      times.push(sections[i]!.start);
    }
    if (!times.length) return;
    const target = playbackBatch(version, times);
    targets.set(target.key, target);
  }
  return {
    addCut(key: string, target: CutToPrepare) {
      if (!targets.has(key)) targets.set(key, { ...target, key });
    },
    addPassage(range: TimeRange) {
      if (!(range.end > range.start)) return;
      const first = firstIndexBy(sections, section => section.end > range.start);
      const end = firstIndexBy(sections, section => section.start >= range.end);
      const through = Math.min(first + 3, end);
      batch(first, through);
      if (through < end) tails.push({ from: through, end });
    },
    finish() {
      for (const { from, end } of tails) {
        for (let i = from; i < end; i += 3) batch(i, Math.min(i + 3, end));
      }
      return [...targets.values()];
    },
  };
}
