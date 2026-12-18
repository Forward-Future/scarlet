import type { TimeRange } from "./schemaBase.js";
import type { MediaClip, Timeline, Track } from "./timelineSchema.js";
import { clipDuration, mainFootage, onFrame, timelineDuration } from "./time.js";

/** Footage shorter than this between two cuts plays as a flash, not as something seen or heard: about three frames. */
export const CUT_SLIVER_SECONDS = 0.1;

/**
 * Maximum gap between two cuts treated as an unintended flash sliver, in seconds.
 * Covers up to 3 frames at 24–30 fps (including 29.97 fps where 3 frames is 0.1001 s) and 100 ms at higher rates,
 * while staying below 4 frames at 30 fps (0.133 s) so intentional beats stay untouched.
 */
export function cutSliverLimit(fps: number): number {
  const frames = fps > 0 && Number.isFinite(fps) ? 3 / fps + 1e-3 : 0;
  return Math.min(0.13, Math.max(CUT_SLIVER_SECONDS, frames));
}

const JOIN_DEDUP_SECONDS = 0.005;

function enabledMediaClips(track: Track, audibleOnly: boolean): MediaClip[] {
  return track.clips
    .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && (!audibleOnly || c.volume > 0))
    .sort((a, b) => a.timelineIn - b.timelineIn);
}

/**
 * Timeline seconds where earlier cuts left a join on `tl`.
 * Video joins are collected first because they sit on exact cut boundaries without audio crossfade overhangs;
 * audible joins follow so audio-only tracks and crossfaded audio joins are covered too.
 */
export function timelineCutJoins(tl: Timeline): number[] {
  const joins: number[] = [];
  // Video wins over neighboring audio joins. Keep that insertion order while
  // checking only the adjacent 5 ms buckets instead of every earlier join.
  const buckets = new Map<number, number>();
  const addJoin = (at: number) => {
    if (!Number.isFinite(at) || at <= 1e-6) return;
    const index = Math.floor(at / JOIN_DEDUP_SECONDS);
    for (let offset = -1; offset <= 1; offset++) {
      const other = buckets.get(index + offset);
      if (other !== undefined && Math.abs(other - at) <= JOIN_DEDUP_SECONDS) return;
    }
    buckets.set(index, at);
    joins.push(at);
  };
  const main = mainFootage(tl);

  // 1. Video tracks: exact non-overlapped cut boundaries.
  for (const track of tl.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    const isMain = track === main;
    const clips = enabledMediaClips(track, false);
    for (let k = 1; k < clips.length; k++) {
      const a = clips[k - 1]!, b = clips[k]!;
      const aEnd = a.timelineIn + clipDuration(a);
      if (Math.abs(aEnd - b.timelineIn) > 0.01) continue;
      if (a.mediaId === b.mediaId) {
        const overlap = Math.max(0, aEnd - b.timelineIn);
        const removed = (b.sourceIn - a.sourceOut) + overlap * (a.speed ?? 1);
        if (Math.abs(removed) < 0.01) continue;
      } else if (!isMain) {
        // Two different recordings touching on an overlay track (e.g. a B-roll swap) aren't a dialogue cut.
        continue;
      }
      addJoin(aEnd > b.timelineIn ? (aEnd + b.timelineIn) / 2 : b.timelineIn);
    }
  }

  // 2. Audible tracks (audio tracks and unmuted audible video tracks), handling crossfade overlaps cleanly.
  for (const track of tl.tracks) {
    if ((track.kind !== "audio" && track.kind !== "video") || track.muted) continue;
    const clips = enabledMediaClips(track, true);
    for (let k = 1; k < clips.length; k++) {
      const a = clips[k - 1]!, b = clips[k]!;
      const aEnd = a.timelineIn + clipDuration(a);
      const overlap = aEnd - b.timelineIn;
      const maxOverlap = Math.min(0.5, Math.max(0.1, (a.audioFadeOut ?? 0) + (b.audioFadeIn ?? 0) + 0.02));
      if (overlap < -0.01 || overlap > maxOverlap) continue;
      if (a.mediaId === b.mediaId) {
        const removed = (b.sourceIn - a.sourceOut) + Math.max(0, overlap) * (a.speed ?? 1);
        if (Math.abs(removed) < 0.01) continue;
      }
      addJoin(overlap > 0 ? (aEnd + b.timelineIn) / 2 : b.timelineIn);
    }
  }

  return joins.sort((a, b) => a - b);
}

/**
 * Where a dialogue cut stops rather than a few frames short: the joins earlier cuts made, and the video's own start and end.
 * A cut from the first word played left one frame of the raw recording before the opening line, and one to the last word a
 * quarter of a frame after the closing one, with the presenter's own screen in it (2026-12-16). A word can be said in those
 * few frames, so only a caller that reads the words there goes on to the ends.
 */
export function cutStops(tl: Timeline): number[] {
  return [0, ...timelineCutJoins(tl), timelineDuration(tl)];
}

/** Where a snapped edge stands now, in words. */
export function cutStopName(at: number, duration: number): string {
  return at <= 1e-6 ? "the start of the video" : at >= duration - 1e-6 ? "the end of the video" : `the join at ${Math.round(at * 100) / 100} s`;
}

export interface CutSliverSnap {
  side: "start" | "end";
  from: number;
  to: number;
  /** 0 when only rounding lay between the two: nothing to tell anyone. */
  gapMs: number;
}

/**
 * Extend a cut's `start` and/or `end` onto a nearby stop, an earlier join or one of `cutStops`, when the footage left between them
 * would be shorter than `limit` (a 1–3 frame flash), staying within `bounds` and clear of `blocked` stretches.
 */
export function snapRangeToCutJoins(
  range: TimeRange,
  joins: readonly number[],
  limit: number,
  bounds: { min: number; max: number },
  blocked?: (reach: TimeRange) => boolean,
): { range: TimeRange; snapped: CutSliverSnap[] } {
  let start = range.start;
  let end = range.end;
  const snapped: CutSliverSnap[] = [];
  if (!joins.length || !(limit > 0)) return { range: { start, end }, snapped };

  // Start side: closest join strictly before `start` within `limit`.
  let beforeJoin: number | undefined;
  for (let i = joins.length - 1; i >= 0; i--) {
    const t = joins[i]!;
    if (t < start - 1e-6 && start - t <= limit) {
      beforeJoin = t;
      break;
    }
  }
  if (beforeJoin !== undefined && beforeJoin >= bounds.min - 1e-6 && beforeJoin <= bounds.max + 1e-6) {
    const target = Math.max(bounds.min, beforeJoin);
    const reach: TimeRange = { start: target, end: start };
    if (start - target > 1e-6 && !blocked?.(reach)) {
      snapped.push({ side: "start", from: start, to: target, gapMs: Math.round((start - target) * 1000) });
      start = target;
    }
  }

  // End side: closest join strictly after `end` within `limit`.
  let afterJoin: number | undefined;
  for (let i = 0; i < joins.length; i++) {
    const t = joins[i]!;
    if (t > end + 1e-6 && t - end <= limit) {
      afterJoin = t;
      break;
    }
  }
  if (afterJoin !== undefined && afterJoin >= bounds.min - 1e-6 && afterJoin <= bounds.max + 1e-6) {
    const target = Math.min(bounds.max, afterJoin);
    const reach: TimeRange = { start: end, end: target };
    if (target - end > 1e-6 && !blocked?.(reach)) {
      snapped.push({ side: "end", from: end, to: target, gapMs: Math.round((target - end) * 1000) });
      end = target;
    }
  }

  return { range: { start, end }, snapped };
}

/**
 * A removal of `range` as `aligned` puts it on frames, except that an edge on a join, or rounded inward past one, is on
 * that join. A join can sit between two frames, as a first cut lays its pieces end to end, and what was left between it
 * and the frame played as a flash of the piece taken out. A join only a rounding off a frame is that frame, which keeps
 * later clips on theirs.
 */
export function stopAtCutJoins(range: TimeRange, aligned: TimeRange, joins: readonly number[], fps: number): TimeRange {
  const start = joins.find(j => j >= range.start - 1e-6 && j < Math.max(aligned.start, range.start + 1e-6));
  const end = joins.findLast(j => j <= range.end + 1e-6 && j > Math.min(aligned.end, range.end - 1e-6));
  return {
    start: start === undefined ? aligned.start : onFrame(start, fps, 1e-4),
    end: end === undefined ? aligned.end : onFrame(end, fps, 1e-4),
  };
}
