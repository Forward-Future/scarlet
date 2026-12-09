/**
 * Decide whether a newly saved timeline version can be applied live while playback continues,
 * without interrupting the footage currently being watched.
 */
import {
  changedSpots,
  clipEnd,
  firstIndexBy,
  makeTimeMap,
  planPlaybackSegments,
  stableStringify,
  timelineDuration,
  type Clip,
  type Effect,
  type MediaClip,
  type Project,
  type Timeline,
  type TimeRange,
  type Track,
} from "@scarlet/timeline";

/** Seconds behind the reported playhead protected against clock/audio-buffer latency (scaled by playback speed). */
export const LIVE_BACK_GUARD_SECONDS = 0.25;
/** Seconds ahead of the playhead that must stay unchanged so playback never stalls waiting for a new section (scaled by speed). */
export const LIVE_AHEAD_GUARD_SECONDS = 2;
/** Tolerance for matching canonical playback section boundaries across versions (matches cutStream.ts SECTION_EDGE). */
export const SECTION_ALIGN_EPS = 0.001;

export type LiveEditMode = "stream" | "file";

export interface LiveEditInput {
  oldTimeline: Timeline;
  newTimeline: Timeline;
  settings: Pick<Project["settings"], "fps" | "width" | "height" | "sampleRate">;
  /** Current playhead position in `oldTimeline` seconds. */
  playhead: number;
  /** Effective forward playback rate (>= 1). */
  playbackRate: number;
  mode: LiveEditMode;
  /** Optional precomputed playback sections for old/new timelines (planned if omitted). */
  oldRanges?: readonly TimeRange[];
  newRanges?: readonly TimeRange[];
  /** Whether the section currently under `playhead` is already buffered in `"stream"` mode. */
  currentBuffered?: boolean;
  /** Whether HDR dynamic range state differs between `oldTimeline` and `newTimeline`. */
  hdrChanged?: boolean;
  /** Current cumulative clock shift on the running stream (`timelineTime = mediaTime + clockShift`). */
  currentClockShift?: number;
}

export type LiveHoldReason =
  | "empty-timeline"
  | "hdr-changed"
  | "global-canvas"
  | "global-loudness"
  | "playhead-removed"
  | "touches-active-window"
  | "segment-grid-changed"
  | "near-end";

export type LiveEditPlan =
  | {
      kind: "seamless";
      /** Shift from `oldTimeline` to `newTimeline`: `t_new = t_old + delta`. */
      delta: number;
      /** Changed ranges on `newTimeline` (zero-length for pure cut seams). */
      changedAfter: TimeRange[];
      /** Changed ranges on `oldTimeline`. */
      changedBefore: TimeRange[];
      /** Whether anything changed before the active playback section (requires clean resync on pause or seek behind). */
      dirtyBehind: boolean;
      /** For `"file"` mode: earliest time on `newTimeline` where the old file diverges (`Infinity` if none). */
      validUntil: number;
      /** Planned playback sections for `newTimeline`. */
      newRanges: TimeRange[];
      /** Index of the section covering `playhead + delta` in `newRanges`. */
      currentNewIndex: number;
    }
  | {
      kind: "hold";
      reason: LiveHoldReason;
    };

function isLoudnessEffect(effect: Effect): boolean {
  return effect.enabled !== false && effect.type === "loudnorm";
}

function isAudibleMediaClip(clip: Clip): clip is MediaClip {
  return clip.kind === "media" && clip.enabled !== false && !clip.freezeFrame && clip.volume > 0;
}

function audibleClipSignature(clip: MediaClip, includeTimelineIn: boolean): string {
  return stableStringify({
    ...(includeTimelineIn && { timelineIn: clip.timelineIn }),
    mediaId: clip.mediaId,
    sourceIn: clip.sourceIn,
    sourceOut: clip.sourceOut,
    speed: clip.speed,
    speedKeyframes: clip.speedKeyframes,
    reverse: clip.reverse,
    volume: clip.volume,
    volumeKeyframes: clip.volumeKeyframes,
    audioFadeIn: clip.audioFadeIn,
    audioFadeOut: clip.audioFadeOut,
    audioTrack: clip.audioTrack,
    effects: clip.effects,
  });
}

function audibleTrackSignature(track: Track, includeTimelineIn: boolean): string {
  const clips = track.clips.filter(isAudibleMediaClip).map(c => audibleClipSignature(c, includeTimelineIn));
  return stableStringify({ id: track.id, effects: track.effects ?? [], clips });
}

function audibleProgramSignature(timeline: Timeline): string {
  const tracks = timeline.tracks
    .filter(t => t.kind !== "caption" && !t.muted)
    .map(t => audibleTrackSignature(t, true))
    .filter(Boolean);
  return stableStringify({ duration: Math.round(timelineDuration(timeline) * 1e6), tracks });
}

function overlapsWindow(
  start: number,
  end: number,
  winStart: number,
  winEnd: number,
  guardEnd: number,
  eps = SECTION_ALIGN_EPS,
): boolean {
  if (end > start + eps) {
    return start < winEnd - eps && end > winStart + eps;
  }
  // Zero-length seam (cut/insert point): conflicts if strictly inside the protected window or within the guard horizon.
  return start >= winStart - eps && (start < winEnd - eps || start <= guardEnd + eps);
}

function overlaps(start: number, end: number, winStart: number, winEnd: number, eps = SECTION_ALIGN_EPS): boolean {
  return start <= winEnd + eps && end >= winStart - eps;
}

function sectionIndexAt(ranges: readonly TimeRange[], time: number): number {
  const idx = firstIndexBy(ranges, r => time < r.end);
  return Math.min(ranges.length - 1, idx);
}

function loudnessAffectsWindow(
  oldTimeline: Timeline,
  newTimeline: Timeline,
  oldStart: number,
  oldEnd: number,
  delta: number,
): boolean {
  // Master loudness integrates across the whole program soundtrack and duration.
  const masterLoud = (oldTimeline.audioEffects?.some(isLoudnessEffect) ?? false)
    || (newTimeline.audioEffects?.some(isLoudnessEffect) ?? false);
  if (masterLoud && audibleProgramSignature(oldTimeline) !== audibleProgramSignature(newTimeline)) {
    return true;
  }

  const newStart = oldStart + delta;
  const newEnd = oldEnd + delta;
  const oldTracks = new Map(oldTimeline.tracks.map(t => [t.id, t]));
  const newTracks = new Map(newTimeline.tracks.map(t => [t.id, t]));
  const trackIds = new Set([...oldTracks.keys(), ...newTracks.keys()]);

  for (const id of trackIds) {
    const oldTrack = oldTracks.get(id);
    const newTrack = newTracks.get(id);
    const oldAudible = oldTrack && oldTrack.kind !== "caption" && !oldTrack.muted
      ? oldTrack.clips.filter(isAudibleMediaClip) : [];
    const newAudible = newTrack && newTrack.kind !== "caption" && !newTrack.muted
      ? newTrack.clips.filter(isAudibleMediaClip) : [];

    // Track-level loudnorm integrates across all audible clips on that track.
    const trackLoud = (oldTrack?.effects?.some(isLoudnessEffect) ?? false)
      || (newTrack?.effects?.some(isLoudnessEffect) ?? false);
    if (trackLoud) {
      const touchesOld = oldAudible.some(c => overlaps(c.timelineIn, clipEnd(c), oldStart, oldEnd));
      const touchesNew = newAudible.some(c => overlaps(c.timelineIn, clipEnd(c), newStart, newEnd));
      if (touchesOld || touchesNew) {
        const oldSig = oldTrack && !oldTrack.muted ? audibleTrackSignature(oldTrack, false) : "";
        const newSig = newTrack && !newTrack.muted ? audibleTrackSignature(newTrack, false) : "";
        if (oldSig !== newSig) return true;
      }
    }

    // Clip-level loudnorm integrates across the full span of that clip (even outside the protected window).
    const oldActiveLoud = oldAudible.filter(c => c.effects.some(isLoudnessEffect) && overlaps(c.timelineIn, clipEnd(c), oldStart, oldEnd));
    const newActiveLoud = newAudible.filter(c => c.effects.some(isLoudnessEffect) && overlaps(c.timelineIn, clipEnd(c), newStart, newEnd));
    if (oldActiveLoud.length || newActiveLoud.length) {
      if (oldActiveLoud.length !== newActiveLoud.length) return true;
      const oldSigs = oldActiveLoud.map(c => audibleClipSignature(c, false)).sort();
      const newSigs = newActiveLoud.map(c => audibleClipSignature(c, false)).sort();
      for (let i = 0; i < oldSigs.length; i++) {
        if (oldSigs[i] !== newSigs[i]) return true;
      }
    }
  }

  return false;
}

/**
 * Determine whether transitioning from `oldTimeline` to `newTimeline` during active playback
 * can happen seamlessly without pausing or restarting the player.
 */
export function planLiveEditTransition(input: LiveEditInput): LiveEditPlan {
  const {
    oldTimeline,
    newTimeline,
    settings,
    playhead,
    playbackRate,
    mode,
    currentBuffered = true,
    hdrChanged = false,
    currentClockShift = 0,
  } = input;

  if (hdrChanged) return { kind: "hold", reason: "hdr-changed" };

  let oldRanges: readonly TimeRange[];
  let newRanges: TimeRange[];
  const planProject: Pick<Project, "settings"> = {
    settings: { aspect: "16:9", audioChannels: 2, ...settings },
  };
  try {
    oldRanges = input.oldRanges ?? planPlaybackSegments(planProject, oldTimeline);
    newRanges = input.newRanges ? [...input.newRanges] : planPlaybackSegments(planProject, newTimeline);
  } catch {
    return { kind: "hold", reason: "empty-timeline" };
  }
  if (!oldRanges.length || !newRanges.length) return { kind: "hold", reason: "empty-timeline" };

  const durOld = timelineDuration(oldTimeline);
  const durNew = timelineDuration(newTimeline);
  if (!(durOld > 0 && durNew > 0)) return { kind: "hold", reason: "empty-timeline" };

  if (
    oldTimeline.background !== newTimeline.background ||
    stableStringify(oldTimeline.audioEffects ?? []) !== stableStringify(newTimeline.audioEffects ?? []) ||
    stableStringify(oldTimeline.captionStyle ?? {}) !== stableStringify(newTimeline.captionStyle ?? {})
  ) {
    return { kind: "hold", reason: "global-canvas" };
  }

  const fps = settings.fps || 30;
  const halfFrame = 0.5 / fps;
  const tOld = Math.max(0, Math.min(Number.isFinite(playhead) ? playhead : 0, durOld));
  if (tOld >= durOld - halfFrame) return { kind: "hold", reason: "near-end" };

  const toNew = makeTimeMap(oldTimeline, newTimeline, fps);
  const tNew = toNew(tOld, "right");
  if (tNew === null) return { kind: "hold", reason: "playhead-removed" };
  if (tNew >= durNew - halfFrame) return { kind: "hold", reason: "near-end" };

  const delta = tNew - tOld;
  const speed = Math.max(1, Number.isFinite(playbackRate) ? playbackRate : 1);
  const backGuard = LIVE_BACK_GUARD_SECONDS * speed;
  const aheadGuard = LIVE_AHEAD_GUARD_SECONDS * speed;

  const curOldIdx = sectionIndexAt(oldRanges, tOld);
  const curOld = oldRanges[curOldIdx]!;
  let lastProtectedOldIdx = curOldIdx;
  while (
    lastProtectedOldIdx + 1 < oldRanges.length &&
    oldRanges[lastProtectedOldIdx + 1]!.start < tOld + aheadGuard - SECTION_ALIGN_EPS
  ) {
    lastProtectedOldIdx++;
  }
  const protectedOldEnd = Math.min(durOld, oldRanges[lastProtectedOldIdx]!.end);
  const checkOldStart = currentBuffered
    ? Math.max(0, tOld - backGuard)
    : Math.min(curOld.start, Math.max(0, tOld - backGuard));

  if (loudnessAffectsWindow(oldTimeline, newTimeline, checkOldStart, protectedOldEnd, delta)) {
    return { kind: "hold", reason: "global-loudness" };
  }

  const spots = changedSpots(oldTimeline, newTimeline, { gap: 0, fps });
  const checkNewStart = checkOldStart + delta;
  const protectedNewEnd = protectedOldEnd + delta;
  const guardOldEnd = tOld + aheadGuard;
  const guardNewEnd = tNew + aheadGuard;

  for (const spot of spots) {
    if (
      overlapsWindow(spot.before.start, spot.before.end, checkOldStart, protectedOldEnd, guardOldEnd) ||
      overlapsWindow(spot.after.start, spot.after.end, checkNewStart, protectedNewEnd, guardNewEnd)
    ) {
      return { kind: "hold", reason: "touches-active-window" };
    }
  }

  // Verify the time shift is strictly uniform across the entire protected window and its section seams.
  if (protectedNewEnd > durNew + SECTION_ALIGN_EPS) {
    return { kind: "hold", reason: "touches-active-window" };
  }
  const sampleChecks: Array<[number, "left" | "right"]> = [
    [checkOldStart, "right"],
    [tOld, "right"],
    [protectedOldEnd, "left"],
  ];
  for (let i = curOldIdx; i <= lastProtectedOldIdx; i++) {
    const seg = oldRanges[i]!;
    if (i > curOldIdx) sampleChecks.push([seg.start, "right"]);
    sampleChecks.push([Math.min(seg.end, durOld), "left"]);
  }
  for (const [sample, side] of sampleChecks) {
    const mapped = toNew(sample, side);
    if (mapped === null || Math.abs((mapped - sample) - delta) > SECTION_ALIGN_EPS) {
      return { kind: "hold", reason: "touches-active-window" };
    }
  }

  const curNewIdx = sectionIndexAt(newRanges, tNew);
  const changedAfter = spots.map(s => s.after);
  const changedBefore = spots.map(s => s.before);

  if (mode === "stream") {
    const curNew = newRanges[curNewIdx]!;
    // The currently playing section's right seam must align with the new timeline's grid so the next
    // section appends cleanly with no overlap or gap.
    if (Math.abs((curNew.end - curOld.end) - delta) > SECTION_ALIGN_EPS) {
      return { kind: "hold", reason: "segment-grid-changed" };
    }
    // If the current section is not yet buffered, its start must align too so we don't fetch misaligned media.
    if (!currentBuffered && Math.abs((curNew.start - curOld.start) - delta) > SECTION_ALIGN_EPS) {
      return { kind: "hold", reason: "segment-grid-changed" };
    }
    // Every imminent protected section after the current one must match both boundaries in the new grid.
    for (let k = 1; k <= lastProtectedOldIdx - curOldIdx; k++) {
      const oldSeg = oldRanges[curOldIdx + k]!;
      const newSeg = newRanges[curNewIdx + k];
      if (
        !newSeg ||
        Math.abs((newSeg.start - oldSeg.start) - delta) > SECTION_ALIGN_EPS ||
        Math.abs((newSeg.end - oldSeg.end) - delta) > SECTION_ALIGN_EPS
      ) {
        return { kind: "hold", reason: "segment-grid-changed" };
      }
    }

    const nextClockShift = currentClockShift + delta;
    const currentMediaTime = tOld - currentClockShift;
    const newMediaDuration = durNew - nextClockShift;
    if (newMediaDuration <= currentMediaTime + halfFrame) {
      return { kind: "hold", reason: "near-end" };
    }

    const curStartChanged = Math.abs((curNew.start - curOld.start) - delta) > SECTION_ALIGN_EPS;
    const dirtyBehind =
      Math.abs(delta) > SECTION_ALIGN_EPS ||
      curStartChanged ||
      spots.some(s => s.after.start < curNew.start + SECTION_ALIGN_EPS || s.before.start < curOld.start + SECTION_ALIGN_EPS);

    return {
      kind: "seamless",
      delta,
      changedAfter,
      changedBefore,
      dirtyBehind,
      validUntil: Infinity,
      newRanges,
      currentNewIndex: curNewIdx,
    };
  }

  // `"file"` mode (monolithic cached preview): the running file matches `newTimeline` until the
  // earliest changed spot or duration divergence ahead of the playhead.
  let validUntil = Infinity;
  for (const spot of spots) {
    if (spot.after.end > tNew - SECTION_ALIGN_EPS || spot.before.end > tOld - SECTION_ALIGN_EPS) {
      validUntil = Math.min(validUntil, spot.after.start);
    }
  }
  if (durNew < durOld + delta - SECTION_ALIGN_EPS) {
    validUntil = Math.min(validUntil, durNew);
  } else if (durNew > durOld + delta + SECTION_ALIGN_EPS) {
    validUntil = Math.min(validUntil, durOld + delta);
  }
  if (validUntil <= tNew + aheadGuard + SECTION_ALIGN_EPS) {
    return { kind: "hold", reason: "touches-active-window" };
  }

  const dirtyBehind =
    Math.abs(delta) > SECTION_ALIGN_EPS ||
    spots.some(s => s.after.start < tNew + SECTION_ALIGN_EPS || s.before.start < tOld + SECTION_ALIGN_EPS);

  return {
    kind: "seamless",
    delta,
    changedAfter,
    changedBefore,
    dirtyBehind,
    validUntil,
    newRanges,
    currentNewIndex: curNewIdx,
  };
}
