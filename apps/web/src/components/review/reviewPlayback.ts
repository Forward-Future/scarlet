import { firstIndexBy, type TimeRange } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { editPlaybackRange } from "../../lib/editPlaybackRange";
import type { CutToPrepare } from "./usePrepareNextCut";

export interface PlaybackBatch { key: string; version: string; times: number[] }
export type ReviewTarget = CutToPrepare | PlaybackBatch;

function playbackBatch(version: string, times: number[]): PlaybackBatch {
  return { key: JSON.stringify(["passage", version, times]), version, times };
}

/** Prepare what the default Before actually plays first. A staged long cut
 * jumps to the last few seconds inside the cut, which can be a different
 * section from the join. Its skipped middle remains available for seeks. */
export function beforeBatches(version: string, sections: readonly TimeRange[], range: TimeRange & { skips: readonly TimeRange[] }, cut: TimeRange) {
  const at = (time: number) => firstIndexBy(sections, section => section.end > time);
  const first = at(range.start);
  const end = firstIndexBy(sections, section => section.start >= range.end);
  const skip = range.skips[0];
  const indices = new Set([first, at(skip?.end ?? cut.end)]);
  if (skip) {
    for (let i = first; i < end && sections[i]!.start < skip.start; i++) indices.add(i);
    for (let i = at(skip.end); i < end; i++) indices.add(i);
  } else indices.add(at(cut.start));
  const edgeCount = Math.ceil(indices.size / 3);
  for (let i = first; i < end; i++) indices.add(i);
  const times = Array.from(indices).filter(i => i < end).map(i => sections[i]!.start);
  const batches: PlaybackBatch[] = [];
  for (let i = 0; i < times.length; i += 3) batches.push(playbackBatch(version, times.slice(i, i + 3)));
  return { edges: batches.slice(0, edgeCount), middle: batches.slice(edgeCount) };
}

/** Prioritize the section under a settled playhead and those ahead of it. Split an
 * untouched batch if it would start by preparing earlier footage. Keep the array
 * in time order for the next seek, and never split work already owned or finished. */
export function focusBefore(batches: PlaybackBatch[], section: number, started: (key: string) => boolean) {
  const index = firstIndexBy(batches, batch => batch.times[0]! > section) - 1;
  const batch = batches[index];
  if (!batch) return -1;
  const at = batch.times.indexOf(section);
  if (at < 0) return -1; // Already covered by the default listen.
  if (!at || started(batch.key)) return index;
  batches.splice(index, 1, playbackBatch(batch.version, batch.times.slice(0, at)), playbackBatch(batch.version, batch.times.slice(at)));
  return index + 1;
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

/**
 * A cut can hold two connections for the entire render. Share two between all
 * preparations, leaving two for stills and two for the player's own sections.
 * A queued side of the open card goes first, even if it started as a guess.
 */
export function reviewRequests() {
  let active = 0;
  const waiting = new Set<{ urgent(): boolean; start(): Promise<void> }>();
  function next() {
    while (active < 2 && waiting.size) {
      const first = [...waiting].find(job => job.urgent()) ?? waiting.values().next().value!;
      waiting.delete(first);
      active++;
      void first.start();
    }
  }
  return function run<T>(signal: AbortSignal, urgent: () => boolean, request: () => Promise<T>) {
    return new Promise<T>((resolve, reject) => {
      signal.throwIfAborted();
      const job = { urgent, async start() {
        try { resolve(await request()); }
        catch (error) { reject(error); }
        finally { release(); }
      } };
      let done = false;
      function release() {
        if (done) return;
        done = true;
        signal.removeEventListener("abort", cancel);
        if (!waiting.delete(job)) active--;
        queueMicrotask(next);
      }
      function cancel() { release(); reject(signal.reason); }
      signal.addEventListener("abort", cancel, { once: true });
      waiting.add(job);
      next();
    });
  };
}
