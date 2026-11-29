/**
 * The sound effects on the whole mix (`Timeline.audioEffects`) as the whole video plays them, wherever it is rendered
 * from: which clips are heard, how far before a section its sound is mixed from, and what that sound depends on.
 */
import { mediaSourceWindow, sha256, snapToFrame, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { Effect, MediaAsset, Project, Timeline, TimeRange } from "@scarlet/timeline";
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

/** Only what is heard: no captions, muted tracks, switched-off, held or silent clips, or files with no sound. */
export function audibleTimeline(timeline: Timeline, media: Map<string, MediaAsset>): Timeline {
  return { ...timeline, tracks: timeline.tracks
    .filter(track => track.kind !== "caption" && !track.muted)
    .map(track => ({ ...track, clips: track.clips.filter(clip => clip.kind === "media" &&
      clip.enabled !== false && !clip.freezeFrame && clip.volume > 0 && media.get(clip.mediaId)?.hasAudio !== false) })) };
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

/** Whether a section's own mix is not the video's sound there, and is mixed as `renderSectionSound` does. */
export function mixesSectionSound(effects: readonly Effect[], start: number, end: number, sampleRate: number): boolean {
  const { from, to } = sectionMixSpan(start, end, effects, sampleRate);
  return from < start || to > end || effects.some(e => e.type === "loudnorm");
}

/**
 * What a section's sound depends on besides the section itself, when the whole mix has sound effects: the sound
 * before and after it that they still hear, and with a loudness set, the whole video's sound, which its gain is
 * measured from. Undefined when the section's own mix is the video's sound there (`mixesSectionSound`).
 */
export function sectionSoundKey(project: Project, timeline: Timeline, range: TimeRange,
  media = new Map(project.media.map(asset => [asset.id, asset]))): string | undefined {
  const effects = masterSoundEffects(timeline);
  if (!effects.length) return undefined;
  const { sampleRate } = project.settings;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  if (!mixesSectionSound(effects, start, end, sampleRate)) return undefined;
  const { from, to } = sectionMixSpan(start, end, effects, sampleRate);
  const audible = audibleTimeline(timeline, media);
  const around = (a: number, b: number) => a < b ? soundInputs(project, audible, { start: a / sampleRate, end: b / sampleRate }, media) : [];
  return sha256(stableStringify([`section-sound-${SECTION_SOUND_REVISION}`, start - from, to - end, around(from, start), around(end, to),
    effects.some(e => e.type === "loudnorm") ? soundInputs(project, audible, wholeVideo(project, timeline), media) : null]));
}
