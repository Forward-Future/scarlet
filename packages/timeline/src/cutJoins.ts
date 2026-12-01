import type { TimeRange } from "./schemaBase.js";
import type { MediaClip, Timeline, Track } from "./timelineSchema.js";
import { clipDuration, mainFootage } from "./time.js";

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

function addJoin(joins: number[], at: number) {
  if (!Number.isFinite(at) || at <= 1e-6) return;
  if (joins.some(t => Math.abs(t - at) <= JOIN_DEDUP_SECONDS)) return;
  joins.push(at);
}

/**
 * Timeline seconds where earlier cuts left a join on `tl`.
 * Video joins are collected first because they sit on exact cut boundaries without audio crossfade overhangs;
 * audible joins follow so audio-only tracks and crossfaded audio joins are covered too.
 */
export function timelineCutJoins(tl: Timeline): number[] {
  const joins: number[] = [];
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
      addJoin(joins, aEnd > b.timelineIn ? (aEnd + b.timelineIn) / 2 : b.timelineIn);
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
      addJoin(joins, overlap > 0 ? (aEnd + b.timelineIn) / 2 : b.timelineIn);
    }
  }

  return joins.sort((a, b) => a - b);
}

export interface CutSliverSnap {
  side: "start" | "end";
  from: number;
  to: number;
  gapMs: number;
}

/**
 * Extend a cut's `start` and/or `end` onto a nearby existing cut join when the footage left between them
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
