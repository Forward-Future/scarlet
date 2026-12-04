import { firstIndexBy, type TimeRange } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { editPlaybackRange } from "../../lib/editPlaybackRange";
import type { CutToPrepare } from "./usePrepareNextCut";

export type ReviewTarget = CutToPrepare | { key: string; version: string; times: number[] };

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
    const key = JSON.stringify(["passage", version, times]);
    targets.set(key, { key, version, times });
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
