/**
 * Exact time-mapping math for variable playback speed (`speedKeyframes`),
 * reverse playback (`reverse`), and non-destructive freeze frames (`freezeFrame`).
 */
import type { MediaClip, SpeedKeyframe } from "./timelineSchema.js";

type SpeedClipLike = Pick<MediaClip, "timelineIn" | "sourceIn" | "sourceOut" | "speed" | "speedKeyframes" | "reverse" | "freezeFrame">;

/** Sorted copy of a clip's speed keyframes (empty when the clip plays at a flat speed). */
export function sortedSpeedKeyframes(clip: Pick<MediaClip, "speedKeyframes">): SpeedKeyframe[] {
  if (!clip.speedKeyframes?.length) return [];
  return [...clip.speedKeyframes].sort((a, b) => a.time - b.time);
}

/** True when a clip uses variable speed keyframes. */
export function hasSpeedRamp(clip: Pick<MediaClip, "speedKeyframes" | "freezeFrame">): boolean {
  return !clip.freezeFrame && Boolean(clip.speedKeyframes?.length);
}

function easeValue(ease: SpeedKeyframe["ease"], p: number): number {
  switch (ease) {
    case "hold":
      return 0;
    case "easeIn":
      return p * p;
    case "easeOut":
      return 1 - (1 - p) * (1 - p);
    case "easeInOut":
      return p * p * (3 - 2 * p);
    default:
      return p;
  }
}

/** Exact antiderivative of `easeValue(ease, u)` from `0` to `p`. */
function easeIntegral(ease: SpeedKeyframe["ease"], p: number): number {
  switch (ease) {
    case "hold":
      return 0;
    case "easeIn":
      return (p * p * p) / 3;
    case "easeOut":
      return p * p - (p * p * p) / 3;
    case "easeInOut":
      return p * p * p - 0.5 * p * p * p * p;
    default:
      return 0.5 * p * p;
  }
}

/** Instantaneous speed multiplier at clip-local timeline second `localT`. */
export function speedAt(clip: Pick<MediaClip, "speed" | "speedKeyframes" | "freezeFrame">, localT: number): number {
  if (clip.freezeFrame) return 0;
  const kfs = sortedSpeedKeyframes(clip);
  if (!kfs.length) return clip.speed ?? 1;
  if (localT <= kfs[0]!.time) return kfs[0]!.speed;
  const last = kfs[kfs.length - 1]!;
  if (localT >= last.time) return last.speed;
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]!;
    const b = kfs[i + 1]!;
    if (localT < b.time) {
      const dt = b.time - a.time;
      if (dt <= 0 || a.ease === "hold" || a.speed === b.speed) return a.speed;
      const p = Math.min(1, Math.max(0, (localT - a.time) / dt));
      return a.speed + (b.speed - a.speed) * easeValue(a.ease, p);
    }
  }
  return last.speed;
}

/** Exact integral of instantaneous speed from clip-local timeline second `a` to `b`. */
export function integrateSpeed(kfs: readonly SpeedKeyframe[], a: number, b: number): number {
  if (a === b || !kfs.length) return 0;
  if (b < a) return -integrateSpeed(kfs, b, a);
  let total = 0;
  const first = kfs[0]!;
  const last = kfs[kfs.length - 1]!;
  if (a < first.time) {
    total += (Math.min(b, first.time) - a) * first.speed;
  }
  for (let i = 0; i < kfs.length - 1; i++) {
    const p0 = kfs[i]!;
    const p1 = kfs[i + 1]!;
    const lo = Math.max(a, p0.time);
    const hi = Math.min(b, p1.time);
    if (hi <= lo) continue;
    const dt = p1.time - p0.time;
    if (dt <= 0 || p0.ease === "hold" || p0.speed === p1.speed) {
      total += (hi - lo) * p0.speed;
    } else {
      const u0 = (lo - p0.time) / dt;
      const u1 = (hi - p0.time) / dt;
      total += p0.speed * (hi - lo) + (p1.speed - p0.speed) * dt * (easeIntegral(p0.ease, u1) - easeIntegral(p0.ease, u0));
    }
  }
  if (b > last.time) {
    total += (b - Math.max(a, last.time)) * last.speed;
  }
  return total;
}

/** Source seconds consumed between clip-local timeline time `0` and `localT`. */
export function sourceOffsetAt(clip: Pick<MediaClip, "speed" | "speedKeyframes" | "freezeFrame">, localT: number): number {
  if (clip.freezeFrame) return 0;
  const kfs = sortedSpeedKeyframes(clip);
  if (!kfs.length) return localT * (clip.speed ?? 1);
  return integrateSpeed(kfs, 0, localT);
}

/** Exact clip-local timeline time at which `sourceDelta` source seconds have been consumed. */
export function timelineOffsetForSource(clip: Pick<MediaClip, "speed" | "speedKeyframes" | "freezeFrame">, sourceDelta: number): number {
  if (clip.freezeFrame) return 0;
  const kfs = sortedSpeedKeyframes(clip);
  if (!kfs.length) return sourceDelta / (clip.speed ?? 1);
  if (sourceDelta === 0) return 0;
  const minSpeed = Math.max(0.05, Math.min(...kfs.map(k => k.speed)));
  let lo = sourceDelta > 0 ? 0 : sourceDelta / minSpeed;
  let hi = sourceDelta > 0 ? sourceDelta / minSpeed : 0;
  // Widen conservatively if floating-point rounding left the bracket tight.
  if (sourceDelta > 0) {
    while (integrateSpeed(kfs, 0, hi) < sourceDelta) hi *= 2;
  } else {
    while (integrateSpeed(kfs, 0, lo) > sourceDelta) lo *= 2;
  }
  for (let i = 0; i < 64; i++) {
    const mid = 0.5 * (lo + hi);
    if (integrateSpeed(kfs, 0, mid) < sourceDelta) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/** Timeline duration of a media clip, accounting for `speed`, `speedKeyframes`, and `freezeFrame`. */
export function mediaClipDuration(clip: Pick<MediaClip, "sourceIn" | "sourceOut" | "speed" | "speedKeyframes" | "freezeFrame">): number {
  const span = Math.max(0, clip.sourceOut - clip.sourceIn);
  if (clip.freezeFrame) return span / (clip.speed ?? 1);
  if (clip.speedKeyframes?.length) return Math.max(0, timelineOffsetForSource(clip, span));
  return span / (clip.speed ?? 1);
}

/** Map a timeline time to a media clip's source time (unclamped, respecting `reverse`, `freezeFrame`, and `speedKeyframes`). */
export function mediaSourceAt(clip: SpeedClipLike, timelineT: number): number {
  if (clip.freezeFrame) return clip.sourceIn;
  const rel = timelineT - clip.timelineIn;
  const delta = sourceOffsetAt(clip, rel);
  return clip.reverse ? clip.sourceOut - delta : clip.sourceIn + delta;
}

/** Map a source time to where a media clip plays it on the timeline (respecting `reverse`, `freezeFrame`, and `speedKeyframes`). */
export function mediaSourceToTimeline(clip: SpeedClipLike, sourceSeconds: number): number {
  if (clip.freezeFrame) return clip.timelineIn;
  const sourceDelta = clip.reverse ? clip.sourceOut - sourceSeconds : sourceSeconds - clip.sourceIn;
  return clip.timelineIn + timelineOffsetForSource(clip, sourceDelta);
}

export interface SourceWindow {
  /** Earliest source second needed for this visible clip window. */
  start: number;
  /** Latest source second needed for this visible clip window. */
  end: number;
  /** Source span length (`end - start`). */
  duration: number;
}

/**
 * The contiguous source slice `[start, end]` read by clip-local timeline window `[local0, local0 + vis]`.
 * For reversed clips, playback runs backward from `end` down to `start`.
 */
export function mediaSourceWindow(clip: SpeedClipLike, local0: number, vis: number): SourceWindow {
  if (clip.freezeFrame) return { start: clip.sourceIn, end: clip.sourceIn, duration: 0 };
  const d0 = sourceOffsetAt(clip, local0);
  const d1 = sourceOffsetAt(clip, local0 + vis);
  const lo = Math.min(d0, d1);
  const hi = Math.max(d0, d1);
  if (clip.reverse) {
    const end = Math.max(0, clip.sourceOut - lo);
    const start = Math.max(0, clip.sourceOut - hi);
    return { start, end, duration: Math.max(0, end - start) };
  }
  const start = clip.sourceIn + lo;
  const end = clip.sourceIn + hi;
  return { start, end, duration: Math.max(0, end - start) };
}

export interface SpeedRampSlice {
  /** Source offset from the start of the playback-ordered slice (0..window.duration). */
  srcStart: number;
  srcEnd: number;
  /** Output offset from the start of the visible window (0..vis). */
  outStart: number;
  outEnd: number;
  /** Exact average speed across this slice (`(srcEnd - srcStart) / (outEnd - outStart)`). */
  speed: number;
}

/**
 * Partition clip-local `[local0, local0 + vis]` into contiguous slices where flat regions
 * stay a single slice and ramping regions are finely subdivided (<= `maxStep` seconds).
 */
export function speedRampSlices(
  clip: Pick<MediaClip, "speed" | "speedKeyframes" | "freezeFrame">,
  local0: number,
  vis: number,
  maxStep = 0.08,
): SpeedRampSlice[] {
  const end = local0 + vis;
  if (!(vis > 0)) return [];
  const kfs = sortedSpeedKeyframes(clip);
  if (!kfs.length || clip.freezeFrame) {
    const s = clip.speed ?? 1;
    return [{ srcStart: 0, srcEnd: vis * s, outStart: 0, outEnd: vis, speed: s }];
  }
  const baseSrc = integrateSpeed(kfs, 0, local0);
  // Break at every keyframe inside (local0, end).
  const knots = [local0];
  for (const k of kfs) {
    if (k.time > local0 + 1e-9 && k.time < end - 1e-9) {
      if (k.time - knots[knots.length - 1]! > 1e-9) knots.push(k.time);
    }
  }
  knots.push(end);

  const isFlat = (a: number, b: number): boolean => {
    const mid = 0.5 * (a + b);
    if (mid <= kfs[0]!.time || mid >= kfs[kfs.length - 1]!.time) return true;
    for (let i = 0; i < kfs.length - 1; i++) {
      const p0 = kfs[i]!;
      const p1 = kfs[i + 1]!;
      if (mid >= p0.time && mid <= p1.time) {
        return p0.ease === "hold" || Math.abs(p0.speed - p1.speed) < 1e-9;
      }
    }
    return true;
  };

  const slices: SpeedRampSlice[] = [];
  for (let i = 0; i < knots.length - 1; i++) {
    const a = knots[i]!;
    const b = knots[i + 1]!;
    const span = b - a;
    if (span <= 1e-9) continue;
    const steps = isFlat(a, b) ? 1 : Math.max(1, Math.ceil(span / maxStep));
    for (let j = 0; j < steps; j++) {
      const u0 = a + (span * j) / steps;
      const u1 = a + (span * (j + 1)) / steps;
      const s0 = integrateSpeed(kfs, 0, u0) - baseSrc;
      const s1 = integrateSpeed(kfs, 0, u1) - baseSrc;
      const dt = u1 - u0;
      const ds = Math.max(1e-9, s1 - s0);
      slices.push({
        srcStart: s0,
        srcEnd: s1,
        outStart: u0 - local0,
        outEnd: u1 - local0,
        speed: ds / dt,
      });
    }
  }
  return slices;
}
