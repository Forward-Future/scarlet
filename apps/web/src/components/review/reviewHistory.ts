import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { clipEnd, intervalCandidates, mainFootage, mergeRanges, sourceAt, sourceToTimeline, subtractRanges,
  type MediaClip, type Timeline, type TimeRange } from "@scarlet/timeline";
import { editKey } from "../../lib/editMoments";
import { readChoice, rememberChoice } from "../../lib/localChoice";
import { usePlayerStore } from "../../stores/player";
import type { ReviewBarMark } from "./reviewBarMarks";

type Coverage = Map<string, TimeRange[]>;
const empty: Coverage = new Map();

function read(entries: [string, TimeRange[]][]): Coverage {
  return new Map(entries.filter(([key, spans]) => typeof key === "string" && Array.isArray(spans)
    && spans.every(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start)));
}

/** Pending playback is saved locally but only a successful prompt changes the displayed marks. */
export class ReviewHistory {
  private watched: Coverage = new Map();
  private pending: Coverage = new Map();
  private listeners = new Set<() => void>();
  private dirty = false;
  constructor(private key: string) {
    try {
      const saved = JSON.parse(readChoice(key) ?? "null");
      if (saved) {
        this.watched = read(saved.watched);
        this.pending = read(saved.pending);
      }
    } catch { /* An unreadable history leaves the edits visible. */ }
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  snapshot = () => this.watched;

  record(key: string, range: TimeRange) {
    const spans = this.pending.get(key) ?? [];
    const last = spans.at(-1);
    if (last && last.start <= range.start && range.start <= last.end + 1e-6) {
      if (range.end <= last.end) return;
      last.end = range.end;
    } else {
      this.pending.set(key, mergeRanges([...spans, range], 1e-6));
    }
    this.dirty = true;
  }

  save = () => {
    if (!this.dirty) return;
    rememberChoice(this.key, JSON.stringify({ watched: [...this.watched], pending: [...this.pending] }));
    this.dirty = false;
  };

  // Snapshot before waiting for attachments or the server. Later playback belongs to the next prompt.
  atSend = () => {
    if (!this.pending.size) return;
    const sent = structuredClone(this.pending);
    return () => {
      const next = new Map(this.watched);
      for (const [key, spans] of sent) {
        next.set(key, mergeRanges([...(next.get(key) ?? []), ...spans], 1e-6));
        const rest = subtractRanges(this.pending.get(key) ?? [], spans);
        if (rest.length) this.pending.set(key, rest);
        else this.pending.delete(key);
      }
      this.watched = next;
      this.dirty = true;
      this.save();
      for (const fn of this.listeners) fn();
    };
  };
}

interface Piece extends TimeRange { key: string; clip?: MediaClip }

/** Follow the recording when an earlier cut shifts or splits an edit. A new edit over
 * the very same frames has its own identity. Non-media gaps use edit-relative time. */
export function reviewCoverage(marks: ReviewBarMark[], timeline: Timeline) {
  const footage = mainFootage(timeline)?.clips.filter((c): c is MediaClip =>
    c.kind === "media" && c.enabled !== false && !c.freezeFrame && !c.reverse && !c.speedKeyframes?.length) ?? [];
  const clipsAt = intervalCandidates(footage, c => c.timelineIn, clipEnd);
  const byMark = new Map<ReviewBarMark, Piece[]>();
  for (const mark of marks) {
    if (!mark.edit || mark.kind === "asset") continue;
    const id = mark.partKey ?? editKey(mark.edit);
    const start = mark.start, end = mark.end ?? start;
    if (mark.kind === "cut") {
      byMark.set(mark, [{ key: id + "/cut", start, end }]);
      continue;
    }
    const pieces: Piece[] = [];
    const lastSource = new Map<string, { end: number; take: number }>();
    let at = start;
    for (const clip of clipsAt(start, end)) {
      const left = Math.max(at, clip.timelineIn), right = Math.min(end, clipEnd(clip));
      if (right <= left) continue;
      if (at < left) pieces.push({ key: id, start: at, end: left });
      // Repeated footage within one edit still needs to be watched at each occurrence.
      const last = lastSource.get(clip.mediaId);
      const take = last ? last.take + Number(sourceAt(clip, left) < last.end - 1e-6) : 0;
      lastSource.set(clip.mediaId, { end: sourceAt(clip, right), take });
      pieces.push({ key: id + "/" + clip.mediaId + "/" + take, start: left, end: right, clip });
      at = right;
    }
    if (at < end) pieces.push({ key: id, start: at, end });
    byMark.set(mark, pieces);
  }
  const pieces = [...byMark].flatMap(([mark, parts]) => parts.map(part => ({ ...part, mark })));
  const hits = intervalCandidates(pieces, p => p.start, p => p.end);
  return {
    play(history: ReviewHistory, from: number, to: number) {
      for (const { key, clip, start, end, mark } of hits(from, to)) {
        if (mark.kind === "cut") {
          if (from < start || start === 0) history.record(key, { start: 0, end: 0 });
          continue;
        }
        const left = Math.max(start, from), right = Math.min(end, to);
        if (right > left) history.record(key, {
          start: clip ? sourceAt(clip, left) : left - mark.start,
          end: clip ? sourceAt(clip, right) : right - mark.start,
        });
      }
    },
    remaining(watched: Coverage) {
      if (!watched.size) return marks;
      const intervals = new Map<string, (start: number, end: number) => TimeRange[]>();
      return marks.flatMap(mark => {
        const pieces = byMark.get(mark);
        if (!pieces) return [mark];
        if (mark.kind === "cut") return watched.has(pieces[0]!.key) ? [] : [mark];
        const seen: TimeRange[] = [];
        for (const { key, clip, start, end } of pieces) {
          const ranges = watched.get(key);
          if (!ranges) continue;
          let lookup = intervals.get(key);
          if (!lookup) {
            lookup = intervalCandidates(ranges, r => r.start, r => r.end);
            intervals.set(key, lookup);
          }
          const overlapping = clip ? lookup(sourceAt(clip, start), sourceAt(clip, end)) : ranges;
          for (const range of overlapping) {
            const left = Math.max(start, clip ? sourceToTimeline(clip, range.start) : mark.start + range.start);
            const right = Math.min(end, clip ? sourceToTimeline(clip, range.end) : mark.start + range.end);
            if (right > left) seen.push({ start: left, end: right });
          }
        }
        if (!seen.length) return [mark];
        return subtractRanges([{ start: mark.start, end: mark.end! }], seen)
          .filter(r => r.end - r.start > 1e-6).map(r => ({ ...mark, ...r }));
      });
    },
  };
}

const noSubscription = () => () => {};
const noHistory = () => empty;
export function useUnseenMarks(history: ReviewHistory | undefined, marks: ReviewBarMark[] | undefined,
  timeline: Timeline | null, watching: boolean, timeAt?: (t: number) => number) {
  const watched = useSyncExternalStore(history?.subscribe ?? noSubscription, history?.snapshot ?? noHistory);
  const coverage = useMemo(() => history && marks && timeline ? reviewCoverage(marks, timeline) : undefined, [history, marks, timeline]);
  useLayoutEffect(() => {
    if (!coverage || !history || !watching) return;
    const stop = usePlayerStore.subscribe((now, was) => {
      if (!now.playing || !now.playbackReady || !was.playbackReady || now.scrubGesture || was.scrubGesture
        || now.seeks !== was.seeks || document.hidden) {
        history.save();
        return;
      }
      if (now.time === was.time) return;
      const from = timeAt ? timeAt(was.time) : was.time;
      const to = timeAt ? timeAt(now.time) : now.time;
      if (to > from && to - from <= 1) coverage.play(history, from, to);
    });
    window.addEventListener("pagehide", history.save);
    return () => { stop(); window.removeEventListener("pagehide", history.save); history.save(); };
  }, [coverage, history, watching, timeAt]);
  return useMemo(() => coverage?.remaining(watched) ?? marks, [coverage, watched, marks]);
}
