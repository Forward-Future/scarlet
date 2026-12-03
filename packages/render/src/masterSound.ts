/**
 * The sound effects on the whole mix (`Timeline.audioEffects`) as the whole video plays them, wherever it is rendered
 * from: which clips are heard, how far before a section its sound is mixed from, and what that sound depends on.
 */
import { clipEnd, mediaSourceWindow, sha256, snapToFrame, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { Clip, Effect, MediaAsset, MediaClip, Project, Timeline, TimeRange, Track } from "@scarlet/timeline";
import { audioEffectDelay, audioEffectReach, effectKind, hasRevisedSound } from "./effects.js";
import { fnum } from "./exec.js";
import { clipPlacement } from "./graphTransform.js";
import { isImagePath } from "./probe.js";

/** The most and the least sound before a section that it is mixed with, in seconds. */
export const MASTER_PRE_ROLL_MAX = 10;
const MASTER_PRE_ROLL_MIN = 0.25;
/** More of the sound after a section than its effects look ahead to, in seconds. */
const POST_ROLL_MARGIN = 0.005;
/** Raise when how a section's sound is made changes: sections played with the old sound aren't reused. */
const SECTION_SOUND_REVISION = 1;

/** The enabled sound effects on the whole mix. */
export function masterSoundEffects(timeline: Pick<Timeline, "audioEffects">): Effect[] {
  return (timeline.audioEffects ?? []).filter(e => e.enabled !== false && effectKind(e.type) === "audio");
}

/** Whether an effect is an enabled loudness normalizer (`loudnorm`). */
export function isLoudnessEffect(effect: Effect): boolean {
  return effect.enabled !== false && effect.type === "loudnorm";
}

/** Whether a clip can contribute sound on an unmuted track. */
export function isAudibleClip(clip: Clip, media?: ReadonlyMap<string, MediaAsset>): clip is MediaClip {
  return clip.kind === "media" && clip.enabled !== false && !clip.freezeFrame && clip.volume > 0 &&
    (!media || media.get(clip.mediaId)?.hasAudio !== false);
}

/**
 * Whether any unmuted audio/video track or audible clip on it has an enabled `loudnorm` effect. Track loudness is
 * measured across all audible clips on that track, and clip loudness across the full clip, so a playback section or
 * short crossfade sliver at a cut boundary gets one constant gain rather than single-pass `loudnorm` pumping room tone.
 */
export function hasScopedLoudness(timeline: Pick<Timeline, "tracks">, media?: ReadonlyMap<string, MediaAsset>): boolean {
  return timeline.tracks.some(track => {
    if (track.kind === "caption" || track.muted) return false;
    const audibleClips = track.clips.filter(clip => isAudibleClip(clip, media));
    if (!audibleClips.length) return false;
    return (track.effects?.some(isLoudnessEffect) ?? false) || audibleClips.some(clip => clip.effects.some(isLoudnessEffect));
  });
}

/** Whether any enabled `loudnorm` is heard anywhere on the timeline (master bus, track, or clip). */
export function hasLoudnessEffects(timeline: Pick<Timeline, "audioEffects" | "tracks">, media?: ReadonlyMap<string, MediaAsset>): boolean {
  return masterSoundEffects(timeline).some(isLoudnessEffect) || hasScopedLoudness(timeline, media);
}

/** Only what is heard: no captions, muted tracks, switched-off, held or silent clips, or files with no sound. */
export function audibleTimeline(timeline: Timeline, media: Map<string, MediaAsset>): Timeline {
  return { ...timeline, tracks: timeline.tracks
    .filter(track => track.kind !== "caption" && !track.muted)
    .map(track => ({ ...track, clips: track.clips.filter(clip => isAudibleClip(clip, media)) })) };
}

/**
 * The samples a section from sample `start` to `end` is mixed over: from as far back as the effects on the whole mix
 * still hear and on as far as they look ahead (`audioEffectReach`), so their envelopes, echoes and lookahead play the
 * section as the whole video has them there. The section itself when they reach nothing.
 */
export function sectionMixSpan(start: number, end: number, effects: readonly Effect[], sampleRate: number): { from: number; to: number } {
  const { memory, ahead } = audioEffectReach(effects);
  const back = memory > 0 ? Math.ceil(Math.min(MASTER_PRE_ROLL_MAX, Math.max(MASTER_PRE_ROLL_MIN, memory)) * sampleRate) : 0;
  return { from: Math.max(0, start - back), to: ahead > 0 ? end + Math.ceil((ahead + POST_ROLL_MARGIN) * sampleRate) : end };
}

/** Everything the mix of `range` is made of, on the range's own clock: the same sound anywhere on the timeline is the same. */
export function soundInputs(project: Project, timeline: Timeline, range: TimeRange, media: Map<string, MediaAsset>): unknown[] {
  const { sampleRate } = project.settings;
  return timeline.tracks.flatMap(track => track.clips.flatMap(clip => {
    if (clip.kind !== "media" || clip.freezeFrame) return [];
    const p = clipPlacement(clip, range, 0.5 / sampleRate);
    if (!p) return [];
    const asset = media.get(clip.mediaId);
    const win = mediaSourceWindow(clip, p.local0, p.vis);
    const mergedEffects = track.effects?.length ? [...clip.effects, ...track.effects] : clip.effects;
    return [{
      source: asset?.hash ?? asset?.path ?? clip.mediaId, kind: asset?.kind, hasAudio: asset?.hasAudio,
      ...((clip.audioTrack ?? asset?.audioTrack) !== undefined ? { audioTrack: clip.audioTrack ?? asset?.audioTrack } : {}),
      graphicStill: asset?.kind === "graphic" ? isImagePath(asset.path) : undefined,
      videoStart: asset?.previewClock?.videoStart, volume: clip.volume, speed: clip.speed,
      ...(clip.reverse ? { reverse: true } : {}),
      ...(clip.speedKeyframes?.length ? { speedKeyframes: clip.speedKeyframes, sourceDuration: fnum(win.duration) } : {}),
      seek: fnum(win.start), visible: fnum(p.vis), delay: Math.round(p.pos * sampleRate),
      effects: mergedEffects.filter(effect => effectKind(effect.type) !== "video"),
      fades: clip.audioFadeIn || clip.audioFadeOut ? [clip.audioFadeIn, clip.audioFadeOut, p.local0, p.clipDur] : undefined,
      // The level a keyframe gives is timed from the clip's start, so the section's place in the clip goes with it.
      levels: clip.volumeKeyframes?.length ? [clip.volumeKeyframes, fnum(p.local0)] : undefined,
      // A sound an effect plays late used to end that much early: mixes made then aren't reused. Nor are the ones
      // where it then ran that much past the end of a clip played backwards or at a ramped speed.
      lateTail: audioEffectDelay(mergedEffects) > 0 ? (clip.reverse || clip.speedKeyframes?.length ? 2 : true) : undefined,
      // Nor mixes made with a limiter or a pan as they were (`hasRevisedSound`).
      revisedSound: hasRevisedSound(mergedEffects) || undefined,
    }];
  }));
}

/** The whole video's span, as the export mixes it. */
export function wholeVideo(project: Project, timeline: Timeline): TimeRange {
  return { start: 0, end: snapToFrame(timelineDuration(timeline), project.settings.fps) };
}

/** Single-clip pre-fader measurement scope, shifted to 0 so timeline ripples reuse its measurement. */
export function clipLoudnessScope(
  timeline: Timeline,
  track: Track,
  clip: MediaClip,
  effects: Effect[] = clip.effects,
): { timeline: Timeline; range: TimeRange } | undefined {
  const dur = clipEnd(clip) - clip.timelineIn;
  if (!(dur > 0)) return undefined;
  const normalized: MediaClip = {
    ...clip,
    timelineIn: 0,
    volume: 1,
    volumeKeyframes: undefined,
    audioFadeIn: 0,
    audioFadeOut: 0,
    effects,
  };
  return {
    timeline: { ...timeline, audioEffects: undefined, tracks: [{ ...track, effects: undefined, clips: [normalized] }] },
    range: { start: 0, end: dur },
  };
}

/** Single-track pre-fader measurement scope across all audible clips on `track`, shifted to 0. */
export function trackLoudnessScope(
  project: Pick<Project, "settings">,
  timeline: Timeline,
  track: Track,
  clips: readonly MediaClip[],
  effects: Effect[] | undefined = track.effects,
): { timeline: Timeline; range: TimeRange } | undefined {
  if (!clips.length) return undefined;
  const minStart = Math.min(...clips.map(c => c.timelineIn));
  const maxEnd = Math.max(...clips.map(c => clipEnd(c)));
  const dur = maxEnd - minStart;
  if (!(dur > 0)) return undefined;
  const normalized: MediaClip[] = clips.map(c => ({
    ...c,
    timelineIn: c.timelineIn - minStart,
    volume: 1,
    volumeKeyframes: undefined,
  }));
  const fps = project.settings.fps;
  const frames = Math.max(1, Math.ceil(dur * fps - 1e-6));
  return {
    timeline: { ...timeline, audioEffects: undefined, tracks: [{ ...track, effects, clips: normalized }] },
    range: { start: 0, end: frames / fps },
  };
}

/**
 * Whether the sound mixed for `range` uses any track- or clip-level `loudnorm`, and therefore needs
 * `renderSectionSound` to resolve loudness across the full track or clip.
 */
export function rangeUsesScopedLoudness(
  project: Project,
  audible: Timeline,
  range: TimeRange,
  masterEffects: readonly Effect[],
): boolean {
  const eps = 0.5 / project.settings.sampleRate;
  const whole = masterEffects.some(isLoudnessEffect);
  return audible.tracks.some(track => {
    if (!track.clips.length) return false;
    const relevant = whole ? track.clips : track.clips.filter(clip => clipPlacement(clip, range, eps) !== undefined);
    if (!relevant.length) return false;
    return (track.effects?.some(isLoudnessEffect) ?? false) ||
      relevant.some(clip => clip.kind === "media" && clip.effects.some(isLoudnessEffect));
  });
}

function scopedLoudnessKeyInputs(
  project: Project,
  audible: Timeline,
  range: TimeRange,
  masterEffects: readonly Effect[],
  media: Map<string, MediaAsset>,
): unknown[] | undefined {
  const eps = 0.5 / project.settings.sampleRate;
  const whole = masterEffects.some(isLoudnessEffect);
  const deps: unknown[] = [];
  for (const track of audible.tracks) {
    const clips = track.clips.filter((c): c is MediaClip => c.kind === "media");
    if (!clips.length) continue;
    const relevant = whole ? clips : clips.filter(clip => clipPlacement(clip, range, eps) !== undefined);
    if (!relevant.length) continue;
    if (track.effects?.some(isLoudnessEffect)) {
      const scope = trackLoudnessScope(project, audible, track, clips);
      if (scope) deps.push(["track", soundInputs(project, scope.timeline, scope.range, media)]);
    } else {
      for (const clip of relevant) {
        if (!clip.effects.some(isLoudnessEffect)) continue;
        const scope = clipLoudnessScope(audible, track, clip);
        if (scope) deps.push(["clip", soundInputs(project, scope.timeline, scope.range, media)]);
      }
    }
  }
  return deps.length ? deps : undefined;
}

/** Whether a section's own mix is not the video's sound there, and is mixed as `renderSectionSound` does. */
export function mixesSectionSound(effects: readonly Effect[], start: number, end: number, sampleRate: number): boolean {
  const { from, to } = sectionMixSpan(start, end, effects, sampleRate);
  return from < start || to > end || effects.some(isLoudnessEffect);
}

/**
 * What a section's sound depends on besides the section itself, when the whole mix has sound effects or a track/clip
 * has loudness: the sound before and after it that master effects still hear, and with loudness set, the whole video,
 * track, or clip its gain is measured from. Undefined when the section's own mix is the video's sound there.
 */
export function sectionSoundKey(project: Project, timeline: Timeline, range: TimeRange,
  media = new Map(project.media.map(asset => [asset.id, asset]))): string | undefined {
  const effects = masterSoundEffects(timeline);
  const { sampleRate } = project.settings;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  const masterMixes = effects.length > 0 && mixesSectionSound(effects, start, end, sampleRate);
  const { from, to } = masterMixes ? sectionMixSpan(start, end, effects, sampleRate) : { from: start, to: end };
  const audible = audibleTimeline(timeline, media);
  const scoped = scopedLoudnessKeyInputs(project, audible, { start: from / sampleRate, end: to / sampleRate }, effects, media);
  if (!masterMixes && !scoped) return undefined;
  const around = (a: number, b: number) => a < b ? soundInputs(project, audible, { start: a / sampleRate, end: b / sampleRate }, media) : [];
  return sha256(stableStringify([`section-sound-${SECTION_SOUND_REVISION}`, start - from, to - end, around(from, start), around(end, to),
    effects.some(isLoudnessEffect) ? soundInputs(project, audible, wholeVideo(project, timeline), media) : null,
    ...(scoped ? [{ scopedLoudness: scoped }] : [])]));
}
