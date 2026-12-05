import { clipEnd, shiftClip, timelineDuration, trimHead, trimTail, type Timeline, type TimeRange } from "@scarlet/timeline";
import { joinClock } from "./joinClock";
import type { TimelineDisplayClock } from "./timelineDisplayClock";

/**
 * Later edits can leave no reliable mapping between the old timeline and today's video. Keep playback
 * on today's clock and insert only the removed footage into the timeline lanes, at the known join.
 * No saved version, player seek or edit target uses this longer clock.
 */
export function expandCut(after: Timeline, before: Timeline, removed: TimeRange, at: number) {
  const length = removed.end - removed.start;
  const duration = timelineDuration(after);
  const band = { start: at, end: at + length };
  const { toMedia, toView } = joinClock([band], duration + length);
  const toBefore = (t: number) => removed.start + (t - at);
  const displayClock: TimelineDisplayClock = {
    duration, toDisplay: toMedia, toView,
    segments: [
      { viewStart: 0, viewEnd: at, workStart: 0, workEnd: at },
      { viewStart: band.end, viewEnd: duration + length, workStart: at, workEnd: duration },
    ],
    sample: t => t > at && t < band.end ? { time: at, cutOffset: t - at } : { time: toMedia(t) },
  };

  // Each side retains its own track mutes, source offsets and levels. This copy is for the waveform and trim readout.
  const tracks = (timeline: Timeline, start: number, end: number, shift: number) => timeline.tracks.map(track => ({
    ...track, clips: track.clips.flatMap(clip => {
      if (clip.kind !== "media" || clip.timelineIn >= end || clipEnd(clip) <= start) return [];
      if (!shift && clipEnd(clip) <= end && clip.timelineIn >= start) return [clip];
      const part = trimTail(trimHead(clip, start), end);
      return [shiftClip(part, shift)];
    }),
  }));
  const waveform = { ...after, tracks: [
    ...tracks(after, 0, at, 0), ...tracks(before, removed.start, removed.end, at - removed.start),
    ...tracks(after, at, duration, length),
  ] };
  const expandRange = <T extends TimeRange>(range: T): T => ({
    ...range, start: toView(range.start), end: range.end <= at ? range.end : toView(range.end),
  });
  // A waiting cut spanning the join should shade neither the inserted frames nor their click target.
  const expandGap = <T extends TimeRange>(gap: T): T[] => gap.start < at && gap.end > at
    ? [{ ...gap, end: at }, { ...gap, start: band.end, end: toView(gap.end) }]
    : [expandRange(gap)];
  return { band, before, waveform, duration: duration + length, displayClock, toMedia, toView, toBefore, expandRange, expandGap };
}
export type ExpandedCut = ReturnType<typeof expandCut>;
