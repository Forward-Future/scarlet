import { clipEnd, firstIndexBy, makeTimeMap, timelineDuration, type Timeline } from "@scarlet/timeline";
import { clock, playbackClock, preciseRange } from "./format";

const EPS = 1e-6;
const BOUNDARY_EPS = 1e-5;
const MERGE_EPS = 1e-4;

/** A kept stretch of the displayed (earlier) timeline and where that same footage sits on the working video. */
export interface DisplaySegment {
  viewStart: number;
  viewEnd: number;
  /** Working time at viewStart; this is later than workEnd for reversed footage. */
  workStart: number;
  workEnd: number;
}

/** Where a point on the displayed timeline sits on the working video's clock. */
export interface DisplaySample {
  /** Time on the current working video. */
  time: number;
  /** Seconds past the start of a removed stretch when the point lies strictly inside cut footage. */
  cutOffset?: number;
}

/**
 * Translates between an earlier timeline drawn on screen (so removed cut footage stays visible as bands and gaps)
 * and the current working video's clock that the Edits list, gap badges, and chat timestamps use.
 */
export interface TimelineDisplayClock {
  /** Total duration of the working video, for the `/ MM:SS` transport denominator. */
  duration: number;
  /** Ordered, non-overlapping kept stretches of the displayed timeline that survive in the working video. */
  segments: readonly DisplaySegment[];
  /** Map a displayed-timeline time to its working-video time (plus `cutOffset` inside removed footage). */
  sample(viewTime: number): DisplaySample;
  /** Map a displayed-timeline time to its working-video time. */
  toDisplay(viewTime: number): number;
  /** Map a working-video time back to the displayed timeline (for typed timestamps and chat seeks). */
  toView(displayTime: number, nearView?: number): number | undefined;
}

function mediaEdges(timeline: Timeline): number[] {
  const edges: number[] = [0, timelineDuration(timeline)];
  for (const track of timeline.tracks) {
    if (track.kind !== "video" && track.kind !== "audio") continue;
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false) continue;
      const end = clipEnd(clip);
      edges.push(clip.timelineIn, end);
      for (const key of clip.speedKeyframes ?? []) {
        const at = clip.timelineIn + key.time;
        if (at > clip.timelineIn && at < end) edges.push(at);
      }
    }
  }
  return edges;
}

function dedupeSorted(values: number[], max: number): number[] {
  values.sort((a, b) => a - b);
  const out: number[] = [];
  for (const raw of values) {
    if (!Number.isFinite(raw)) continue;
    const v = Math.max(0, Math.min(max, raw));
    if (!out.length || v - out[out.length - 1]! > BOUNDARY_EPS) out.push(v);
  }
  return out;
}

function pushSegment(segments: DisplaySegment[], next: DisplaySegment) {
  const prev = segments[segments.length - 1];
  if (prev) {
    const joinFraction = (prev.viewEnd - prev.viewStart) / (next.viewEnd - prev.viewStart);
    const linearJoin = prev.workStart + joinFraction * (next.workEnd - prev.workStart);
    if (
      Math.abs(next.viewStart - prev.viewEnd) <= MERGE_EPS
      && Math.abs(next.workStart - prev.workEnd) <= MERGE_EPS
      && Math.abs(prev.workEnd - linearJoin) <= EPS
    ) {
      prev.viewEnd = next.viewEnd;
      prev.workEnd = next.workEnd;
      return;
    }
  }
  segments.push(next);
}

/**
 * Build a display clock mapping `view` (an earlier timeline with cut footage still present) onto `working`
 * (the current video). Returns `undefined` when both versions already share the same clock.
 */
export function buildDisplayClock(
  view: Timeline | null | undefined,
  working: Timeline | null | undefined,
  fps: number,
): TimelineDisplayClock | undefined {
  if (!view || !working || view === working || view.version === working.version || view.tracks === working.tracks) return;
  const viewDuration = timelineDuration(view);
  const workingDuration = timelineDuration(working);
  if (!(viewDuration > 0) || !(workingDuration > 0)) return;

  const toWork = makeTimeMap(view, working, fps);
  const toViewMap = makeTimeMap(working, view, fps);
  const rawPoints = mediaEdges(view);
  for (const edge of mediaEdges(working)) {
    const left = toViewMap(edge, "left");
    const right = toViewMap(edge, "right");
    if (left !== null) rawPoints.push(left);
    if (right !== null) rawPoints.push(right);
  }
  const points = dedupeSorted(rawPoints, viewDuration);
  if (points.length < 2) return;

  const linearTol = 0.5 / Math.max(1, fps);
  const reversedView = view.tracks.some(t => t.clips.some(c => c.kind === "media" && c.reverse));
  const ramped = [view, working].some(t => t.tracks.some(track => track.clips.some(c => c.kind === "media" && c.speedKeyframes?.length)));
  function edgeTime(at: number, side: "left" | "right", span: number) {
    const exact = toWork(at, side);
    if (!reversedView) return exact;
    // At the edge of a reversed view clip, the source-side lookup can land on the other cut or return no frame.
    // Take the limit from the displayed clip's interior to recover the endpoint on this side.
    const delta = Math.min(span / 4, 0.0001) * (side === "left" ? -1 : 1);
    const first = toWork(at + delta), second = toWork(at + 2 * delta);
    if (first === null || second === null) return exact;
    const limit = Math.max(0, Math.min(workingDuration, 2 * first - second));
    return exact === null || Math.abs(exact - limit) > linearTol ? limit : exact;
  }
  const segments: DisplaySegment[] = [];

  const collect = (v0: number, v1: number, depth: number) => {
    if (v1 - v0 <= BOUNDARY_EPS) return;
    const wStart = edgeTime(v0, "right", v1 - v0);
    const wEnd = edgeTime(v1, "left", v1 - v0);
    const mid = (v0 + v1) / 2;
    const wMid = toWork(mid);
    if (wStart === null || wEnd === null || wMid === null) {
      // A boundary might have been missed on a nonlinear or complex clip; only subdivide when part of the span survives.
      if (depth < 4 && (wStart !== null || wEnd !== null || wMid !== null) && v1 - v0 > 2 / Math.max(1, fps)) {
        collect(v0, mid, depth + 1);
        collect(mid, v1, depth + 1);
      }
      return;
    }
    if (Math.abs(wEnd - wStart) <= BOUNDARY_EPS) return;
    // A card or music laid across a join runs on through the footage put back there, and plays those seconds again after
    // it: there it reads as a later moment of the video, where other footage plays.
    const back = toViewMap(wMid);
    if (back !== null && Math.abs(back - mid) > 2 / Math.max(1, fps)) return;
    if (depth < (ramped ? 14 : 6) && Math.abs(wMid - (wStart + wEnd) / 2) > linearTol && v1 - v0 > 2 / Math.max(1, fps)) {
      collect(v0, mid, depth + 1);
      collect(mid, v1, depth + 1);
      return;
    }
    pushSegment(segments, { viewStart: v0, viewEnd: v1, workStart: wStart, workEnd: wEnd });
  };

  for (let i = 1; i < points.length; i++) collect(points[i - 1]!, points[i]!, 0);
  if (!segments.length) return;

  const halfFrame = 0.5 / Math.max(1, fps);
  if (
    segments.length === 1
    && segments[0]!.viewStart <= halfFrame
    && segments[0]!.viewEnd >= viewDuration - halfFrame
    && segments[0]!.workStart <= halfFrame
    && Math.abs(segments[0]!.workEnd - viewDuration) <= halfFrame
    && Math.abs(workingDuration - viewDuration) <= halfFrame
  ) {
    return;
  }

  const sample = (viewTime: number): DisplaySample => {
    const v = Math.max(0, Math.min(viewDuration, viewTime));
    const idx = firstIndexBy(segments, s => s.viewEnd >= v - EPS);
    let seg = segments[idx];
    const next = segments[idx + 1];
    // The first frame of a newly placed shot belongs to its starting segment.
    if (seg && next && v >= next.viewStart && Math.abs(next.viewStart - seg.viewEnd) <= EPS) seg = next;
    if (seg && v >= seg.viewStart - EPS) {
      const span = seg.viewEnd - seg.viewStart;
      const frac = span > 0 ? Math.max(0, Math.min(1, (v - seg.viewStart) / span)) : 0;
      const exact = ramped && frac > 0 && frac < 1 ? toWork(v) : null;
      const time = Math.max(0, Math.min(workingDuration, exact ?? seg.workStart + frac * (seg.workEnd - seg.workStart)));
      return { time };
    }
    const prev = idx > 0 ? segments[idx - 1] : undefined;
    const joinTime = Math.max(0, Math.min(workingDuration, prev ? prev.workEnd : seg ? seg.workStart : 0));
    const gapStart = prev ? prev.viewEnd : 0;
    const offset = Math.max(0, v - gapStart);
    return { time: joinTime, ...(offset > MERGE_EPS && { cutOffset: offset }) };
  };

  const toView = (displayTime: number, nearView?: number): number | undefined => {
    const t = Math.max(0, Math.min(workingDuration, displayTime));
    const matches: number[] = [];
    const exact = ramped ? toViewMap(t) : null;
    for (const [i, seg] of segments.entries()) {
      if (t < Math.min(seg.workStart, seg.workEnd) - EPS || t > Math.max(seg.workStart, seg.workEnd) + EPS) continue;
      const workSpan = seg.workEnd - seg.workStart;
      const frac = Math.max(0, Math.min(1, (t - seg.workStart) / workSpan));
      let view = seg.viewStart + frac * (seg.viewEnd - seg.viewStart);
      if (exact !== null && exact > seg.viewStart && exact < seg.viewEnd) view = exact;
      const next = segments[i + 1];
      if (view === seg.viewEnd && next && Math.abs(next.viewStart - view) <= EPS && Math.abs(next.workStart - t) > EPS) {
        // This endpoint is the last instant of the outgoing shot. Seeking exactly to it would show the next shot.
        view -= Math.min(2 * EPS, (view - seg.viewStart) / 2);
      }
      matches.push(view);
    }
    if (matches.length) {
      if (nearView === undefined || matches.length === 1) return matches[0];
      return matches.reduce((best, candidate) =>
        Math.abs(candidate - nearView) < Math.abs(best - nearView) ? candidate : best);
    }
    // Falls inside footage that exists in the working cut (e.g., restored/inserted later) but not in `view`.
    let nearest: { diff: number; view: number } | undefined;
    for (const seg of segments) {
      for (const [w, v] of [[seg.workStart, seg.viewStart], [seg.workEnd, seg.viewEnd]] as const) {
        const diff = Math.abs(w - t);
        if (!nearest || diff < nearest.diff) nearest = { diff, view: v };
      }
    }
    return nearest?.view;
  };

  return {
    duration: workingDuration,
    segments,
    sample,
    toDisplay: viewTime => sample(viewTime).time,
    toView,
  };
}

/**
 * Format a displayed-timeline position as a precise timestamp. Inside cut footage, anchors on the cut's join time in
 * the working video plus the offset into the cut (`1:53 +0:04.200`) so scrubbing and dragging still advance cleanly.
 */
export function formatDisplayTime(viewTime: number, displayClock?: TimelineDisplayClock, precision: "seconds" | "milliseconds" = "milliseconds"): string {
  const format = precision === "seconds" ? clock : playbackClock;
  if (!displayClock) return format(viewTime);
  const { time, cutOffset } = displayClock.sample(viewTime);
  if (cutOffset === undefined) return format(time);
  return `${clock(time)} +${format(cutOffset)}`;
}

/** Whole-second clock parts for the timeline and fullscreen clocks (`1:51 / 38:10`, or `1:53 +0:04 / 38:10` inside a cut). */
export function displayClockParts(viewTime: number, total: number, start = 0, displayClock?: TimelineDisplayClock): {
  main: string;
  cutOffset?: string;
  total: string;
} {
  if (!displayClock) {
    return {
      main: clock(Math.floor(viewTime - start)),
      total: clock(Math.floor(total)),
    };
  }
  const { time, cutOffset } = displayClock.sample(viewTime);
  const cutSeconds = cutOffset !== undefined ? Math.floor(cutOffset + EPS) : 0;
  return {
    main: clock(Math.floor(time + EPS)),
    ...(cutSeconds > 0 && { cutOffset: `+${clock(cutSeconds)}` }),
    total: clock(Math.floor(displayClock.duration)),
  };
}

/** Format a marked stretch on the displayed timeline in working-video terms. */
export function formatDisplayRange(start: number, end: number, displayClock?: TimelineDisplayClock, precise = false): string {
  if (!displayClock) return precise ? `${playbackClock(start)} – ${playbackClock(end)}` : preciseRange(start, end);
  const a = displayClock.sample(start);
  const b = displayClock.sample(end);
  if (a.cutOffset === undefined && b.cutOffset === undefined) {
    if (!precise && clock(a.time) !== clock(b.time)) return `${clock(a.time)} – ${clock(b.time)}`;
    if (Math.abs(a.time - b.time) > MERGE_EPS) return `${playbackClock(a.time)} – ${playbackClock(b.time)}`;
    // Both ends sit on opposite edges of cut footage at the same working join.
    if (end - start > MERGE_EPS) return `${clock(a.time)} – ${clock(a.time)} +${playbackClock(end - start)}`;
    return `${playbackClock(a.time)} – ${playbackClock(b.time)}`;
  }
  return `${formatDisplayTime(start, displayClock)} – ${formatDisplayTime(end, displayClock)}`;
}
