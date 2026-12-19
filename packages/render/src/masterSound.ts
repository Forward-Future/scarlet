/**
 * The sound effects on the whole mix (`Timeline.audioEffects`) as the whole video plays them, wherever it is rendered
 * from: which clips are heard, how far before a section its sound is mixed from, and what that sound depends on.
 */
import { hash } from "node:crypto";
import { clipEnd, mediaSourceWindow, snapToFrame, stableStringify, timelineDuration } from "@scarlet/timeline";
import type { Clip, Effect, MediaAsset, MediaClip, Project, Timeline, TimeRange, Track } from "@scarlet/timeline";
import { lostAtRampEnd, openedOnGap } from "./audioSeek.js";
import { NO_INDEX } from "./streamStart.js";
import { audioEffectDelay, audioEffectReach, effectKind, hasRevisedSound } from "./effects.js";
import { fnum } from "./exec.js";
import { renderSourceHash } from "./graphicKey.js";
import { clipPlacement, fadeOutLead, type Placement } from "./graphTransform.js";
import type { PreviousMix } from "./segmentKey.js";
import { isImagePath } from "./probe.js";
import { isStretched, stretchedPart, usesRampAudio } from "./stretchedSound.js";

/** History for adaptive filters without a finite settling time, and the shortest warmup, in seconds. */
const ADAPTIVE_HISTORY = 10;
const MIN_HISTORY = 0.25;
/** More of the sound after a section than its effects look ahead to, in seconds. */
const POST_ROLL_MARGIN = 0.005;
/** Raise when how a section's sound is made changes: sections played with the old sound aren't reused. */
const SECTION_SOUND_REVISION = 1;
/** The shortest sound a loudness meter reads, and its window for sound that changes (EBU R128), in seconds. */
const METER_WINDOW = 0.4;
const SHORT_TERM = 3;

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
export function sectionMixSpan(start: number, end: number, effects: readonly Effect[], sampleRate: number, maxHistory = Infinity): { from: number; to: number } {
  const { memory, ahead } = audioEffectReach(effects);
  const history = Number.isFinite(memory) ? memory : ADAPTIVE_HISTORY;
  const back = history > 0 ? Math.ceil(Math.min(maxHistory, Math.max(MIN_HISTORY, history)) * sampleRate) : 0;
  return { from: Math.max(0, start - back), to: ahead > 0 ? end + Math.ceil((ahead + POST_ROLL_MARGIN) * sampleRate) : end };
}

/**
 * A track's filters run on each clip before mixing. Feed them the neighboring samples of that same
 * clip, just as a full render does. Never cross a real edit to warm a compressor. Return sample
 * counts so the graph and its cache keys agree even at fractional frame boundaries.
 */
export function clipSoundContext(p: Placement, effects: readonly Effect[], sampleRate: number) {
  if (!effects.length || (p.local0 <= 0 && p.vis >= p.clipDur)) return;
  const start = Math.round(p.local0 * sampleRate), end = Math.round((p.local0 + p.vis) * sampleRate);
  const { from, to } = sectionMixSpan(start, end, effects, sampleRate);
  const before = start - from, after = Math.max(0, Math.min(to, Math.round(p.clipDur * sampleRate)) - end);
  return before || after ? { before, after } : undefined;
}

/** The part of its clip that is mixed for `p`: what is heard, and the neighboring samples its effects hear. */
export function withSoundContext(p: Placement, context: ReturnType<typeof clipSoundContext>, sampleRate: number): Placement {
  return context ? { ...p, local0: Math.max(0, p.local0 - context.before / sampleRate),
    vis: p.vis + (context.before + context.after) / sampleRate } : p;
}

/** Only mixes with a delayed input could have been trimmed against an invalid clock.
 * Include the lead-in when checking a playback section, just as renderSectionSound does. */
export function delayedMixClock(timeline: Timeline, range: TimeRange, media: ReadonlyMap<string, MediaAsset>, clock?: SectionClock) {
  const delayed = clock ? [...clock.clips.values()].some(({ origin }) => origin > -clock.before && origin < clock.samples + clock.after)
    : timeline.tracks.some(track => !track.muted && track.clips.some(clip =>
      clip.timelineIn > range.start && clip.timelineIn < range.end && isAudibleClip(clip, media)));
  return delayed ? "sample-clock-1" : undefined;
}

/** Clips heard together for longer than this keep the program clock where a section cuts through both. Every section is longer. */
const SHARED_CLOCK = 1;

/** A playback section on its own sample clock, which starts at its first sample. */
export interface SectionClock {
  /** The section's length, within two samples of its length in seconds. The player places it by its start alone. */
  samples: number;
  /** The sound mixed around it for the effects on the whole mix (`sectionMixSpan`). */
  before: number;
  after: number;
  /** Where each clip starts and stops, and its whole length. */
  clips: ReadonlyMap<Clip, { origin: number; limit: number; length: number }>;
}

/** A take whose sound is its source's samples one for one. */
const atSourceRate = (clip: MediaClip) => clip.speed === 1 && !clip.reverse && !clip.speedKeyframes?.length;

/**
 * Place a section's sound by where its edges fall in the recordings. At 29.97 fps a whole number of frames isn't a whole
 * number of samples: rounded on the program's clock, a section that only moved, as every one after a cut does, read its
 * recording from a sample earlier or later, and its sound was mixed and packaged again.
 *
 * Sections meet inside a clip, where both sides round the same place in it: nothing is repeated or lost. Two clips that
 * both play through a whole section need the same length of it, so a longer overlap keeps the program clock there.
 */
export function sectionClock(timeline: Timeline, section: TimeRange, rate: number, media?: ReadonlyMap<string, MediaAsset>): SectionClock {
  const first = Math.round(section.start * rate), last = Math.round(section.end * rate);
  const { from, to } = sectionMixSpan(first, last, masterSoundEffects(timeline), rate);
  const before = first - from, after = to - last, half = 0.5 / rate;
  // Half samples are common at 44.1 kHz, and a moved clip's time carries the noise of the move. Keep them on one side.
  const count = (seconds: number) => Math.round(seconds * rate + 1e-4);
  const heard = timeline.tracks.flatMap(track => track.kind === "caption" || track.muted ? [] : track.clips.filter((clip): clip is MediaClip =>
    isAudibleClip(clip, media) && clip.timelineIn < section.end + (after + 1) / rate && clipEnd(clip) > section.start - (before + 1) / rate));
  /** Samples from a clip's first one to the one at `time`. */
  const into = (clip: MediaClip, time: number) => atSourceRate(clip)
    ? count(clip.sourceIn + time - clip.timelineIn) - Math.round(clip.sourceIn * rate) : count(time - clip.timelineIn);
  const across = (time: number) => {
    const playing = heard.filter(clip => clip.timelineIn < time - half && clipEnd(clip) > time + half);
    const shared = playing.some((a, i) => playing.slice(i + 1).some(b =>
      Math.min(clipEnd(a), clipEnd(b)) - Math.max(a.timelineIn, b.timelineIn) > SHARED_CLOCK));
    return new Map(playing.map(clip => [clip, shared ? Math.round(time * rate) - Math.round(clip.timelineIn * rate) : into(clip, time)]));
  };
  const entering = across(section.start), leaving = across(section.end);
  const starts = (clip: MediaClip) => entering.has(clip) ? -entering.get(clip)! : count(clip.timelineIn - section.start);
  const lead = [...leaving.keys()].find(clip => entering.has(clip)) ?? leaving.keys().next().value;
  const samples = lead ? starts(lead) + leaving.get(lead)! : count(section.end - section.start);
  const origins = new Map(heard.map(clip => [clip, !entering.has(clip) && leaving.has(clip) ? samples - leaving.get(clip)!
    : clip.timelineIn > section.end - half ? samples + count(clip.timelineIn - section.end) : starts(clip)]));
  return { samples, before, after, clips: new Map(heard.map(clip => {
    const origin = origins.get(clip)!, end = clipEnd(clip), length = into(clip, end);
    // A cut leaves no gap: the clip before it stops where the next one starts.
    const next = heard.find(other => other !== clip && Math.abs(other.timelineIn - end) <= half);
    const limit = next ? origins.get(next)! : Math.abs(end - section.end) <= half ? samples : Math.abs(end - section.start) <= half ? 0 : origin + length;
    return [clip, { origin, limit, length }];
  })) };
}

/**
 * The fades that shape what is read of a clip. Outside a fade its samples stay as they are, so a cut that moves or adds
 * one at the far end of a take leaves the sound of the rest of the take alone.
 */
export function heardFades(clip: MediaClip, p: Placement) {
  return { in: clip.audioFadeIn > 0 && p.local0 < clip.audioFadeIn,
    out: clip.audioFadeOut > 0 && p.local0 + p.vis > Math.max(0, p.clipDur - clip.audioFadeOut) };
}

/** Round both ends on the program clock before subtracting. Rounding an offset instead
 * can repeat or lose a sample where two independently rendered windows meet. A playback
 * section passes its own clock, which counts alike on both sides of its joins. */
export function samplePlacement(clip: Clip, range: TimeRange, rate: number, clock?: SectionClock): Placement | undefined {
  if (clock) {
    const place = clock.clips.get(clip);
    if (!place) return undefined;
    const start = Math.max(place.origin, -clock.before), end = Math.min(place.limit, clock.samples + clock.after);
    if (end <= start) return undefined;
    return { local0: (start - place.origin) / rate, pos: (start + clock.before) / rate, vis: (end - start) / rate, clipDur: place.length / rate };
  }
  const origin = Math.round(clip.timelineIn * rate), limit = Math.round(clipEnd(clip) * rate);
  const first = Math.round(range.start * rate);
  const start = Math.max(origin, first), end = Math.min(limit, Math.round(range.end * rate));
  if (end <= start) return undefined;
  return { local0: (start - origin) / rate, pos: (start - first) / rate,
    vis: (end - start) / rate, clipDur: (limit - origin) / rate };
}

/**
 * Keep a normal-speed take on the same source samples when a section seeks independently.
 * Rounding (sourceIn + local0) to FFmpeg's microseconds first can skip a sample near a half-sample
 * boundary. Anchor the in-point once and advance by whole samples. Only override a seek that
 * would land on a different sample, so ordinary picture and sound reads can still share an input.
 */
export function sourceSampleOverride(clip: MediaClip, p: Placement, rate: number, always = false): number | undefined {
  if (!atSourceRate(clip)) return;
  const sample = Math.round(clip.sourceIn * rate) + Math.round(p.local0 * rate);
  return !always && Math.round(Number(fnum(clip.sourceIn + p.local0)) * rate) === sample ? undefined : sample;
}

/**
 * Whether what is `heard` of a clip at another speed goes on in the section before or after, and has to meet it there.
 * `joined` is the section's own part of what is mixed. The sound around it is only there for the effects on the whole
 * mix to hear: a clip that is whole with it still plays partly in the section before. A section on its own clock says
 * itself where a clip starts and stops: one that ends with it can be a sample shorter there than its whole length.
 */
export function isStretchedPart(clip: MediaClip, heard: Placement, joined: TimeRange, sampleRate: number, clock?: SectionClock) {
  if (!isStretched(clip)) return false;
  const place = clock?.clips.get(clip);
  if (clock && place) {
    const own = place.limit > 0 && place.origin < clock.samples;
    return place.origin < (own ? 0 : -clock.before) || place.limit > clock.samples + (own ? 0 : clock.after);
  }
  const p = samplePlacement(clip, joined, sampleRate) ?? heard;
  return !(p.local0 <= 0 && p.vis >= p.clipDur);
}

type PreviousSound = PreviousMix | "before-ramp-audio" | "before-clip-sound";

/**
 * What sets a clip's sound here apart from what was mixed before, when it was wrong: cuts into a file that opened on a
 * gap (`openedOnGap`), parts of a clip at another speed that clicked where they met (`stretchedPart`) in a section that
 * is `joined` to others, speed ramps that skipped at their end (`lostAtRampEnd`), a fade-out longer than its clip, which
 * didn't end at nothing, and a camera's stream, whose sound could come from another moment (`soundClock`). Nothing for
 * every other clip, whose keys stay as they were.
 */
export function clipSoundRevision(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, context: ReturnType<typeof clipSoundContext>, sampleRate: number, joined?: TimeRange, clock?: SectionClock) {
  const part = withSoundContext(p, context, sampleRate);
  const fadeLead = fadeOutLead(clip.audioFadeOut, p.clipDur);
  return {
    leadIn: (openedOnGap(asset) && mediaSourceWindow(clip, part.local0, part.vis).start > 0) || undefined,
    stretched: joined && isStretchedPart(clip, p, joined, sampleRate, clock) ? stretchedPart(clip, part, sampleRate) : undefined,
    rampEnd: (usesRampAudio(clip) && lostAtRampEnd(asset)) || undefined,
    fadeLead: fadeLead ? fnum(fadeLead) : undefined,
    streamClock: (!!asset && NO_INDEX.test(asset.path)) || undefined,
  };
}

/** A clip's fades as its mix hears them, each timed from its own end of the clip. */
function mixedFades(clip: MediaClip, p: Placement, context: ReturnType<typeof clipSoundContext>, rate: number) {
  const { local0, vis } = withSoundContext(p, context, rate);
  const heard = heardFades(clip, { ...p, local0, vis });
  if (!heard.in && !heard.out) return undefined;
  const whole = [clip.audioFadeIn, clip.audioFadeOut, p.local0, p.clipDur];
  if (p.local0 <= 0 && p.vis >= p.clipDur || p.clipDur < clip.audioFadeOut) return whole;
  return { in: heard.in ? [clip.audioFadeIn, Math.round(p.local0 * rate)] : undefined,
    out: heard.out ? [clip.audioFadeOut, Math.round((p.clipDur - p.local0) * rate)] : undefined };
}

/**
 * Everything the mix of `range` is made of, on the range's own clock: the same sound anywhere on the timeline is the same.
 * `mix` names a file of the sound itself. The keys that name renders and measurements keep every fade of a clip.
 * `joined` is the part of it that is played on into the sections before and after (`isStretchedPart`).
 */
export function soundInputs(project: Project, timeline: Timeline, range: TimeRange, media: Map<string, MediaAsset>, previousMix?: PreviousSound, mix?: { clock?: SectionClock }, joined?: TimeRange): unknown[] {
  const { sampleRate } = project.settings;
  const clock = mix?.clock;
  const previousRampAudio = previousMix && previousMix !== "before-clip-sound";
  const previousPlacement = previousRampAudio && previousMix !== "before-ramp-audio";
  return timeline.tracks.flatMap(track => track.clips.flatMap(clip => {
    if (clip.kind !== "media" || clip.freezeFrame) return [];
    const p = previousPlacement ? clipPlacement(clip, range, 0.5 / sampleRate) : samplePlacement(clip, range, sampleRate, clock);
    if (!p) return [];
    const asset = media.get(clip.mediaId);
    const win = mediaSourceWindow(clip, p.local0, p.vis);
    const mergedEffects = track.effects?.length ? [...clip.effects, ...track.effects] : clip.effects;
    const context = previousMix === 4 ? undefined : clipSoundContext(p, mergedEffects, sampleRate);
    const sourceSample = previousPlacement ? undefined : sourceSampleOverride(clip, p, sampleRate, !!clock);
    return [{
      source: renderSourceHash(asset) ?? asset?.path ?? clip.mediaId, kind: asset?.kind, hasAudio: asset?.hasAudio,
      ...((clip.audioTrack ?? asset?.audioTrack) !== undefined ? { audioTrack: clip.audioTrack ?? asset?.audioTrack } : {}),
      graphicStill: asset?.kind === "graphic" ? isImagePath(asset.path) : undefined,
      videoStart: asset?.previewClock?.videoStart, volume: clip.volume, speed: clip.speed,
      ...(clip.reverse ? { reverse: true } : {}),
      ...(clip.speedKeyframes?.length ? { speedKeyframes: clip.speedKeyframes,
        // The old tempo graph concatenated short slices at whatever length the stretcher emitted.
        // On an older FFmpeg, as Linux may have, the end of a ramp was silent: mixes made then aren't reused.
        rampAudio: !previousRampAudio && usesRampAudio(clip) ? (mix && process.platform === "linux" ? 2 : true) : undefined,
        localStart: previousMix !== 4 && p.local0 && clip.speedKeyframes.some((k, _, keys) => k.speed !== keys[0]!.speed) ? fnum(p.local0) : undefined,
        sourceDuration: fnum(win.duration) } : {}),
      ...(clock && sourceSample !== undefined ? { seek: fnum(sourceSample / sampleRate) } : { sourceSample, seek: fnum(win.start) }),
      visible: fnum(p.vis), delay: Math.round(p.pos * sampleRate), context,
      effects: mergedEffects.filter(effect => effectKind(effect.type) !== "video"),
      fades: mix ? mixedFades(clip, p, context, sampleRate) : clip.audioFadeIn || clip.audioFadeOut ? [clip.audioFadeIn, clip.audioFadeOut, p.local0, p.clipDur] : undefined,
      // The level a keyframe gives is timed from the clip's start, so the section's place in the clip goes with it.
      levels: clip.volumeKeyframes?.length ? [clip.volumeKeyframes, fnum(p.local0)] : undefined,
      // A sound an effect plays late used to end that much early: mixes made then aren't reused. Nor are the ones
      // where it then ran that much past the end of a clip played backwards or at a ramped speed.
      lateTail: audioEffectDelay(mergedEffects) > 0 ? (clip.reverse || clip.speedKeyframes?.length ? 2 : true) : undefined,
      // Nor mixes made with a limiter or a pan as they were (`hasRevisedSound`).
      revisedSound: hasRevisedSound(mergedEffects) || undefined,
      ...(previousMix ? {} : clipSoundRevision(clip, asset, p, context, sampleRate, joined, clock)),
    }];
  }));
}

/** The whole video's span, as the export mixes it. */
export function wholeVideo(project: Project, timeline: Timeline): TimeRange {
  return { start: 0, end: snapToFrame(timelineDuration(timeline), project.settings.fps) };
}

/**
 * Single-clip pre-fader measurement scope, shifted to 0 so timeline ripples reuse its measurement. A piece too short for
 * the meter reads as silence, which used to leave it between levelled ones as it was recorded. It is measured with the
 * recording around it: by itself, a sliver of a pause would be raised to the level of speech.
 */
export function clipLoudnessScope(
  timeline: Timeline,
  track: Track,
  clip: MediaClip,
  media: Map<string, MediaAsset>,
  effects: Effect[] = clip.effects,
  previousMix?: PreviousSound,
): { timeline: Timeline; range: TimeRange } | undefined {
  let dur = clipEnd(clip) - clip.timelineIn;
  if (!(dur > 0)) return undefined;
  let source: Partial<MediaClip> = {};
  if (!previousMix && dur < METER_WINDOW - 1e-6) {
    const recorded = media.get(clip.mediaId)?.duration ?? Infinity;
    dur = Math.min(SHORT_TERM, recorded);
    const sourceIn = Math.max(0, Math.min((clip.sourceIn + clip.sourceOut - dur) / 2, recorded - dur));
    source = { sourceIn, sourceOut: sourceIn + dur, speed: 1, speedKeyframes: undefined, reverse: undefined };
  }
  const normalized: MediaClip = {
    ...clip,
    ...source,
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

function scopedLoudnessKeyInputs(
  project: Project,
  audible: Timeline,
  range: TimeRange,
  masterEffects: readonly Effect[],
  media: Map<string, MediaAsset>,
  previousMix: PreviousSound | undefined,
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
      if (scope) deps.push(["track", soundInputs(project, scope.timeline, scope.range, media, previousMix)]);
    } else {
      for (const clip of relevant) {
        if (!clip.effects.some(isLoudnessEffect)) continue;
        const scope = clipLoudnessScope(audible, track, clip, media, clip.effects, previousMix);
        if (scope) deps.push(["clip", soundInputs(project, scope.timeline, scope.range, media, previousMix)]);
      }
    }
  }
  return deps.length ? deps : undefined;
}

/**
 * What a section's sound depends on besides the section itself, when the whole mix has sound effects or a track/clip
 * has loudness: the sound before and after it that master effects still hear, and with loudness set, the whole video,
 * track, or clip its gain is measured from. Undefined when the section's own mix is the video's sound there.
 */
export function sectionSoundKey(project: Project, timeline: Timeline, range: TimeRange,
  media = new Map(project.media.map(asset => [asset.id, asset])), previousMix?: PreviousSound): string | undefined {
  const effects = masterSoundEffects(timeline);
  const { sampleRate } = project.settings;
  const start = Math.round(range.start * sampleRate), end = Math.round(range.end * sampleRate);
  const { from, to } = sectionMixSpan(start, end, effects, sampleRate, previousMix === 4 ? 10 : Infinity);
  const whole = effects.some(isLoudnessEffect) ? wholeVideo(project, timeline) : undefined;
  const masterMixes = from < start || to > end || !!whole;
  const audible = audibleTimeline(timeline, media);
  const scoped = scopedLoudnessKeyInputs(project, audible, { start: from / sampleRate, end: to / sampleRate }, effects, media, previousMix);
  if (!masterMixes && !scoped) return undefined;
  const clock = (!previousMix || previousMix === "before-clip-sound" || previousMix === "before-ramp-audio" || previousMix === 5) && masterMixes && delayedMixClock(audible, { start: from / sampleRate, end: to / sampleRate }, media);
  const around = (a: number, b: number) => a < b ? soundInputs(project, audible, { start: a / sampleRate, end: b / sampleRate }, media, previousMix, undefined, range) : [];
  return hash("sha256", stableStringify([`section-sound-${SECTION_SOUND_REVISION}`, start - from, to - end, around(from, start), around(end, to),
    whole ? soundInputs(project, audible, whole, media, previousMix) : null,
    // The loudness measurement includes silence at the end, even if the last clip has no sound.
    ...(whole && previousMix !== 4 ? [{ samples: Math.round(whole.end * sampleRate) }] : []),
    ...(clock ? [clock] : []),
    ...(scoped ? [{ scopedLoudness: scoped }] : [])]));
}
