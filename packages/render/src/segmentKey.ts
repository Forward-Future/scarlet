/**
 * Content-addressed segment cache keying and external LUT fingerprinting.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { clipEnd, isBlankCaption, mediaSourceWindow, pictureOrder, previewPixelHeight, sha256, SOURCE_PREVIEW_SECONDS, stableStringify } from "@scarlet/timeline";
import type { Clip, MediaAsset, MediaClip, Project, Timeline, TimeRange, Track, TransitionPlan } from "@scarlet/timeline";
import { pixelsOf } from "./gradeSelection.js";
import { audioEffectDelay, effectKind, hasColorBalance, hasPixelSizedEffect, hasRevisedRegion, hasRevisedSound, hasSteppedSelection, lutName } from "./effects.js";
import { captionCues } from "./captionCues.js";
import { captionFixes, captionRendererKind } from "./chromeCaptions.js";
import { familyFiles, resolveFontFile, resolveWebFontFile, type CaptionFontWeight, type FontOptions } from "./fonts.js";
import { clipSoundContext, clipSoundRevision, delayedMixClock, samplePlacement, sectionSoundKey, sourceSampleOverride } from "./masterSound.js";
import { usesRampAudio } from "./stretchedSound.js";
import { toneMapRevision } from "./hdr.js";
import { renderSourceHash } from "./graphicKey.js";
import { clipLogConversion, LOG_CONVERSION_REVISION } from "./logConversion.js";
import { fnum } from "./exec.js";
import { FRAME_CLOCKED, clipPlacement, endsAtCut, endsJustPastFrame, endsWithinFrameSlack, fadeOutLead, fillsFrames, hasAnimatedTransform, holdsFrame, holdsSample, needsEdgeRoom, needsTrimTail, offGrid, previewCopyHeight, proxyHeightForClip, ramps, stopsShort, usesExtendedMotion, videoClockStart, wholeFrameShift, type Placement } from "./graphTransform.js";
import { heldPictures, readPastEnd, sectionPictureClock, startsBetween } from "./graphOptimize.js";
import { lutStamp, usesLook } from "./nativeLooks.js";
import { blackBackground, nativeBlend, nativeMoves, nativeShape } from "./nativePlan.js";
import { readsOnScreen, sameRate } from "./pictureSeek.js";
import { isMovingAsset, isStillAsset } from "./probe.js";
import { outputSize, type RenderQuality } from "./render.js";
import { motionsIn, planTransitions, type TransitionMotion } from "./transitions.js";
import { webmAlpha, type transitionPackStamps } from "./webmAlpha.js";

/** 6: every section is drawn and labelled in one colour space. A section from before can't join one from after. */
export const RENDER_REVISION = 6;
export const PROXY_CLOCK_REVISION = 3;
export const DELIVERY_AUDIO_REVISION = 7;
/** Historical source fingerprints used only to verify interrupted jobs before rendering them again. */
export type PreviousMix = 4 | 5 | "5-before-clock";
export const TRANSITION_RENDER_REVISION = 3;
export const SMOOTH_TRANSFORM_REVISION = 1;
export const CAPTION_RENDER_REVISION = 1;
export const MOTION_TRANSFORM_REVISION = 2;
/** Captions, blend modes, color tables, shapes, transitions, plain colors, blurs and speed ramps drawn by the native worker. */
const NATIVE_LAYERS_REVISION = "native-layers-1";

export interface SegmentKeyOptions {
  quality: RenderQuality;
  /** Preview canvas height actually used. */
  height?: number;
  encoder?: string;
  pictureOnly?: boolean;
  /** Reconstruct the source fingerprint of a job interrupted before the section mix upgrade. Never used to reuse bytes. */
  previousMix?: PreviousMix;
  /** Only for verifying sources of interrupted jobs from before fractional placement was corrected. */
  previousPlacement?: boolean;
  /** Only for verifying sources of interrupted jobs from before overlay end windows became half-open. */
  previousOverlayEnd?: boolean;
  /** Verify a queued job from before the native worker and animation clock correction. */
  previousPictureClock?: boolean;
  /** Verify a queued job from before the last picture was held through a fractional cut. */
  previousTrimTail?: boolean;
  /** Verify a queued job from before generated graphic holds covered their final tick. */
  previousGraphicHold?: boolean;
  /** Verify a queued job from before every clip held its last picture to its end. */
  previousHeldEnd?: boolean;
  /** Verify a queued job from before every section was drawn and labelled in one colour space. */
  previousSectionColor?: boolean;
  /** Verify a queued job from before a range kept the ends of some rows (`readsRangeInRgb`). */
  previousRangeRows?: boolean;
  /** Verify a queued job from before a recording that stands still showed what is on screen. */
  previousOnScreen?: boolean;
  /** Verify a queued job from before a moving clip's border and shadow had room on every side (`needsEdgeRoom`). */
  previousEdgeRoom?: boolean;
  /** Verify a queued job from before a grade's range was measured in steps (`hasSteppedSelection`). */
  previousSelection?: boolean;
  /** Verify a queued job from before every picture left in the video's colours, whatever it is stored in (`recordingColors`). */
  previousColors?: boolean;
  /** A whole program is split into picture sections after this fingerprint is taken. */
  assembled?: boolean;
  /** Verify interrupted jobs from before ramp audio was aligned by sample. */
  previousRampAudio?: boolean;
  /** Verify a queued job from the last version before `clipSoundRevision`. Its keys said nothing either of the pictures put
   * right with it: captions left out or drawn anew, a fade longer than its clip, a region past the picture's edge, a
   * see-through WebM and a photo read whole. */
  previousClipSound?: boolean;
  /** Keep proxy-eligible previews separate from renders which require original pictures. */
  allowProxy?: boolean;
  /** Caption renderer used for caption tracks in this segment. */
  captionRenderer?: "chrome" | "drawtext";
  /** The cut's LUT files (`lutFileStamps`): Log footage whose own LUT was deleted, or holds none, is converted as if it had none. */
  luts?: ReturnType<typeof lutFileStamps>;
  /** The transition packs whose file is a see-through WebM (`webmAlphaPacks`). */
  webmPacks?: readonly string[];
  /** The transition packs' files (`transitionPackStamps`), for the parts each one plays in. */
  packs?: ReturnType<typeof transitionPackStamps>;
}

export interface SegmentInfo {
  range: TimeRange;
  key: string;
  file: string;
  /** True when the segment was already in the cache. */
  cached: boolean;
  /** Where it is kept when Chrome was to draw its captions and FFmpeg's text drew them: a drawtext render's place. */
  drawtext?: { key: string; file: string };
}

/** Old cache entries did not record whether the graph selected a proxy. Only
 * version windows where it could have selected one with a different origin. */
export function usesRevisedProxyClock(project: Project, timeline: Timeline, range: TimeRange, height?: number,
  assets = new Map(project.media.map(asset => [asset.id, asset]))): boolean {
  const size = outputSize(project.settings, "preview", height);
  return timeline.tracks.some(track => track.kind === "video" && !track.hidden && track.clips.some(clip => {
    if (clip.kind !== "media" || clip.enabled === false) return false;
    // Those renderers always read the original for these layers. Their cached pictures
    // cannot have the old proxy timing error, even though they can use a copy today.
    if (clip.effects.length || clip.freezeFrame || clip.transform?.borderWidth || clip.transform?.shadow) return false;
    const asset = assets.get(clip.mediaId);
    if (!asset || asset.hasAlpha !== false || !asset.fps || !asset.height || !isMovingAsset(asset)) return false;
    const placement = clipPlacement(clip, range, 0.5 / project.settings.fps);
    if (!placement) return false;
    const needed = proxyHeightForClip(clip, asset, size.width, size.height, track.effects);
    // A moving preview may stretch a whole copy a little (`previewCopyHeight`), never a short one.
    if (needed === undefined || previewCopyHeight(needed) > previewPixelHeight(asset, 720)) return false;
    // Stored absolute PTS alone cannot rule out leading audio in an older file.
    if (asset.previewClock?.videoStart !== 0) return true;
    const framesPerChunk = asset.fps * SOURCE_PREVIEW_SECONDS;
    const sourceEnd = clip.sourceIn + (placement.local0 + placement.vis) * clip.speed;
    return asset.previewClock.startPts === 0 && needed <= previewPixelHeight(asset, 480) &&
      Math.abs(framesPerChunk - Math.round(framesPerChunk)) > 1e-6 && sourceEnd > SOURCE_PREVIEW_SECONDS;
  }));
}

/**
 * Whether a grade limited to a range finds it in a picture with transparency: a graphic's, a photo's, or one that something
 * else changed first. FFmpeg 9 lost half of some rows of such a picture on the way, so they missed the correction. A
 * recording graded first is read from its own samples, which were whole.
 */
export function readsRangeInRgb(effects: MediaClip["effects"], asset: MediaAsset | undefined): boolean {
  const shown = effects.filter(e => e.enabled !== false && e.type !== "fromLog" && effectKind(e.type) === "video");
  if (!shown.some(e => e.type === "grade" && e.params.qualifier)) return false;
  const camera = asset?.kind === "video" && !asset.hasAlpha && !asset.color?.hdr && !clipLogConversion(asset.color, effects);
  return shown.some(({ type, params }, i) => type === "grade" && !!params.qualifier && (i > 0 || !!params.matte || !camera));
}

function mediaFingerprint(asset: MediaAsset | undefined, format: SegmentKeyOptions) {
  if (!asset) return null;
  // Prefer the content hash; fall back to the path (then edits in place go unnoticed).
  const hash = renderSourceHash(asset);
  return {
    hash: hash ?? null,
    path: hash ? undefined : asset.path,
    kind: asset.kind,
    hasAudio: format.pictureOnly ? undefined : asset.hasAudio,
    ...(format.pictureOnly || asset.audioTrack === undefined ? {} : { audioTrack: asset.audioTrack }),
    sourceAlpha: format.pictureOnly || format.allowProxy ? asset.hasAlpha : undefined,
    proxyGeometry: format.allowProxy ? [asset.width, asset.height, asset.fps, asset.previewClock] : undefined,
    // A photo kept in tiles was drawn as one of them, and a turned one could hide a clip it doesn't cover, until each
    // was read at its whole size, as shown. Absent for every other picture, so their keys stay as they were.
    photoSize: !format.previousClipSound && (asset.still?.tiled || asset.still?.turned) ? [asset.width, asset.height] : undefined,
    // An HDR source depends on the colour conversion revision. Absent for every other source, so their keys stay as they were.
    sdr: asset.color?.hdr ? toneMapRevision(asset.color.hdr) : undefined,
    sdrLook: asset.color?.hdr ? asset.color.sdrLook : undefined,
    // A photo, and a recording that is stored in other colours than the video's, used to keep them in its section.
    ...(!format.previousColors && !asset.color?.hdr && !asset.color?.log && (isStillAsset(asset) || asset.color?.range || asset.color?.matrix) && { videoColors: 1 }),
    // Recheck 12-bit ProRes frame tags even when a conversion LUT or a bypass handles the camera signal.
    ...(asset.color?.bitDepth === 12 && { yuv444Tags: 1 }),
    // A see-through WebM was drawn solid. Absent for every other source, as above.
    seeThrough: (!format.previousClipSound && webmAlpha(asset)) || undefined,
  };
}

/** The longest stretch of a preview drawn in one pass. */
export const RUN_SECONDS = 40;

/**
 * Where a clip sat when a pass that began with it drew this section of a preview, or undefined when that is no different.
 * A pass draws several sections, and read from its own start a clip can be a picture short where a read from the section's
 * start isn't. One played backwards is read from where the pass ends. Its length, and that of a clip from a file whose
 * first picture comes late, was counted from the first picture read (`readPastEnd`), so while it runs on it wasn't short.
 */
function passPlacement(clip: Clip, asset: MediaAsset | undefined, range: TimeRange, p: Placement, fps: number): Placement | undefined {
  const back = clip.kind === "media" && !!clip.reverse, late = (asset?.previewClock?.videoStart ?? 0) > 0;
  const starts = p.local0 <= 1e-6, runsOn = p.local0 + p.vis < p.clipDur - 1e-6;
  if (starts ? !back || !runsOn : runsOn && (back || late)) return undefined;
  const start = Math.floor(clip.timelineIn * fps + 1e-6) / fps, end = back ? clipEnd(clip) : range.end;
  return end - start <= RUN_SECONDS + 1e-6 ? clipPlacement(clip, { start, end }, 0) : undefined;
}

/**
 * What a picture clock (`sectionPictureClock`) says of the pictures in one section, to the microsecond as the graph writes
 * it: which are read, from where on it can show them, and where they fall on its frames. An edit leaves every clip after
 * it a hair from where it was, and a cut gives the rest of its take a new start. Neither changes a picture further on, and
 * all of those were drawn again. Fades and moving effects run on the clip's own time, which `videoStart` says.
 */
function clockKey({ rate, start, end, ...clock }: NonNullable<ReturnType<typeof sectionPictureClock>>, fps: number) {
  const first = clock.minStart ?? clock.origin;
  const place = clock.origin === undefined ? clock.graphicOffset ?? clock.offset ?? clock.clipOffset! + clock.segmentShift! : clock.shift / fps - clock.origin / rate;
  return { rate, start, end, first: first !== undefined && first > start ? first : undefined, whole: clock.origin !== undefined || undefined, place: fnum(place) };
}

/** A clip's keyframes at the times the graph writes. Those of a take that a transition carries on count from its join,
 * which each edit before it leaves a hair from where it was. */
function keyedTimes(clip: Pick<MediaClip, "keyframes" | "speedKeyframes" | "volumeKeyframes">) {
  const written = (keys?: readonly { time: number }[]) => keys?.map(key => ({ ...key, time: fnum(key.time) }));
  return { keyframes: written(clip.keyframes), speedKeyframes: written(clip.speedKeyframes), volumeKeyframes: written(clip.volumeKeyframes) };
}

/** Fingerprint times at the precision passed to FFmpeg. Include sample offsets
 * separately: adelay rounds to samples before formatting its argument. */
function segmentClip(clip: Clip, range: TimeRange, media: Map<string, MediaAsset>, settings: Project["settings"], track: Pick<Track, "kind" | "hidden" | "muted" | "effects">, tracks: readonly Track[], format: SegmentKeyOptions,
  motions?: readonly TransitionMotion[], chromeCaptions = false) {
  // A caption with no text used to be drawn as its empty box. Left out, it sets its sections apart from the ones cached
  // then. An export that an update interrupted is still checked by the key it was queued with, which had it.
  if (isBlankCaption(clip) && !format.previousGraphicHold && !format.previousClipSound) return undefined;
  const samples = clip.kind === "media" && !format.pictureOnly && !format.previousMix
    ? samplePlacement(clip, range, settings.sampleRate) : undefined;
  const p = clipPlacement(clip, range, 0.5 / settings.sampleRate) ?? samples;
  if (!p) return undefined;
  const audio = format.previousMix ? p : samples;
  // A transition's movement in this section, on the section's own clock. Absent for every clip none moves, so their
  // part of the key is as it was.
  // Three movements were drawn wrong, and saying so on them sets just their sections apart from the ones cached then,
  // with every other transition's as they were. A dip that began before its section moved its footage or colour a
  // tick early from there to the section's end, which on a clock that counts frames is a frame, with nothing on the
  // last one. A luma matte pack made a see-through picture solid inside its matte, and where the join was inside
  // the section it gave the clip after the join the wrong matte. A see-through pack from a WebM was drawn solid.
  // A pack's file is said too: it can be deleted, or get here after the section was cached.
  const moving = motionsIn(motions, range.start, range.end).map(m => ({ ...m, start: fnum(m.start), end: fnum(m.end),
    ...(m.type === "dip" && Number(fnum(m.start)) < 0 && (clip.kind === "media" || clip.kind === "color") ? { wholeTicks: true } : {}),
    ...(m.type === "pack" && m.packMode === "luma" && m.role === "in" && clip.kind === "media" ? { ownMatte: true } : {}),
    ...(m.type === "pack" && m.packMode === "alpha" && m.packId && !format.previousClipSound && format.webmPacks?.includes(m.packId) ? { seeThrough: true } : {}),
    ...(m.type === "pack" && !format.previousClipSound && !format.previousSectionColor ? { file: format.packs?.find(([id]) => id === m.packId)?.[1] } : {}) }));
  const motion = moving.length ? moving : undefined;
  const source = clip.kind === "media" ? media.get(clip.mediaId) : undefined;
  const still = !!source && isStillAsset(source);
  const freeze = clip.kind === "media" && Boolean(clip.freezeFrame);
  const win = clip.kind === "media" ? mediaSourceWindow(clip, p.local0, p.vis) : undefined;
  const audioWin = clip.kind === "media" && audio ? mediaSourceWindow(clip, audio.local0, audio.vis) : undefined;
  // As the graph places it: a clip is in a section for a frame of its picture or, with less than that, for a sample
  // of sound that is heard, from a file that has some.
  const heard = clip.kind === "media" && !freeze && !format.pictureOnly && !track.muted && clip.volume > 0 && !!source && !still &&
    (source.kind === "audio" || source.hasAudio !== false) && !!audioWin && holdsSample(audioWin.duration, settings.sampleRate);
  const redrawn = !format.previousHeldEnd && !format.previousClipSound && track.kind === "video" && !track.hidden;
  // An export draws its sections one at a time.
  const pass = redrawn && format.quality === "preview" && !format.assembled ? passPlacement(clip, source, range, p, settings.fps) : undefined;
  const placements = pass ? [p, pass] : [p];
  // A photo, a held frame or a colour card used to stop a frame short of some cuts. Saying so sets just those sections
  // apart. A whole program is split after it is keyed, and a section can start anywhere in the clip.
  const standing = redrawn && (still || freeze || clip.kind === "color");
  const atCut = standing && endsAtCut(clip, tracks, settings.fps);
  const short = standing && (placements.some(at => stopsShort(at, settings.fps, atCut, clip.kind === "color")) || (format.assembled && atCut && offGrid((p.pos + p.vis) * settings.fps)));
  if (track.kind !== "audio" && !holdsFrame(p, settings.fps, (still || freeze) && !atCut) && !heard) return undefined;
  const { id: _id, label: _label, shot: _shot, timelineIn, ...rest } = clip;
  // The colour of a border or a shadow filled the picture around a full-size clip that got smaller. Only the sections with
  // such a clip are set apart from the ones cached then.
  const size = outputSize(settings, format.quality, format.height, format.height);
  const edgeRoom = (!format.previousEdgeRoom && track.kind === "video" && !track.hidden && rest.kind !== "caption" &&
    needsEdgeRoom(rest, size.width, size.height)) || undefined;
  const placement = { start: fnum(p.pos), end: fnum(p.pos + p.vis), duration: fnum(p.vis) };
  if (rest.kind !== "media") {
    const { timelineOut: _out, ...visual } = rest;
    if (visual.kind === "caption" && chromeCaptions) {
      const words = visual.words?.filter(w => w.end >= range.start - 0.5 && w.start <= range.end + 0.5)
        .map(w => ({ text: w.text, start: fnum(w.start - range.start), end: fnum(w.end - range.start) }));
      return { ...visual, ...(words ? { words } : {}), local0: fnum(p.local0), clipDur: fnum(p.clipDur), placement, motion };
    }
    // Drawtext draws the whole caption in one colour. Its picture is independent of word times,
    // which move with the caption when a cut earlier in the video shifts this section.
    if (format.pictureOnly && visual.kind === "caption") return { ...visual, words: undefined, placement, motion };
    const endSlack = (!format.previousMix && !format.previousPlacement && !format.previousOverlayEnd &&
      visual.kind === "color" && !track.hidden && endsWithinFrameSlack(p, settings.fps)) || undefined;
    return { ...visual, placement, motion, ...(endSlack ? { endSlack } : {}), ...(short ? { heldEnd: true } : {}), ...(edgeRoom ? { edgeRoom } : {}) };
  }
  // The transition into a clip is drawn from `motion`, where it shows; elsewhere it changes nothing.
  delete (rest as Partial<typeof rest> & { transitionIn?: unknown }).transitionIn;
  const asset = media.get(rest.mediaId);
  const mergedEffects = track.effects?.length ? [...rest.effects, ...track.effects] : rest.effects;
  // Footage off the project's frames is drawn filled to them. Saying so here sets its sections apart from the ones
  // cached before it was, and leaves every other clip's part of the key as it has been.
  const frameFill = (track.kind === "video" && !track.hidden && !!asset && fillsFrames(rest, asset, settings.fps)) || undefined;
  // A sound an effect plays late used to end that much early in each section. Saying so sets these sections apart
  // from the ones cached then, and leaves every other clip's part of the key as it has been. Played backwards or at
  // a ramped speed it then ran that much past its clip's end, so those sections are set apart once more.
  const lateTail = heard && audioEffectDelay(mergedEffects) > 0 ? (rest.reverse || rest.speedKeyframes?.length ? 2 : true) : undefined;
  // A limiter and a pan (`hasRevisedSound`), on the clip or its track.
  const soundContext = heard && audio && format.previousMix !== 4 ? clipSoundContext(audio, mergedEffects, settings.sampleRate) : undefined;
  // Moving a clip and its window together can still change their relative position by one sample.
  // Keep the picture reusable and distinguish just the samples that are actually played.
  const moved = audio && (Math.abs(audio.local0 - p.local0) > 1e-9 || Math.abs(audio.pos - p.pos) > 1e-9 ||
    Math.abs(audio.vis - p.vis) > 1e-9 || (rest.audioFadeOut && Math.abs(audio.clipDur - p.clipDur) > 1e-9));
  const sourceSample = heard && audio && clip.kind === "media" && !format.previousMix
    ? sourceSampleOverride(clip, audio, settings.sampleRate) : undefined;
  const sampleWindow = heard && (moved || sourceSample !== undefined) && audio && audioWin ? {
    sourceSample,
    start: fnum(audioWin.start), length: Math.round(audio.vis * settings.sampleRate),
    delay: Math.round(audio.pos * settings.sampleRate),
    local: rest.audioFadeIn || rest.audioFadeOut || rest.volumeKeyframes?.length || rest.speedKeyframes?.length ? fnum(audio.local0) : undefined,
    duration: rest.audioFadeOut ? fnum(audio.clipDur) : undefined,
  } : undefined;
  const rampAudio = (heard && !format.previousMix && !format.previousRampAudio && usesRampAudio(rest)) || undefined;
  const revisedSound = (heard && hasRevisedSound(mergedEffects)) || undefined;
  const previousSound = format.previousMix || format.previousRampAudio || format.previousClipSound;
  const clipSound = heard && audio && clip.kind === "media" && !previousSound
    ? clipSoundRevision(clip, asset, audio, soundContext, settings.sampleRate, format.assembled ? undefined : range) : undefined;
  // A picture's fade-out longer than its clip didn't end at nothing either.
  const pictureLead = !previousSound && track.kind === "video" && !track.hidden ? fadeOutLead(rest.videoFadeOut, p.clipDur) : 0;
  const pictureFadeLead = pictureLead ? fnum(pictureLead) : undefined;
  // A track's blur, grain or sharpening was drawn on a preview's small copy of the footage, several times too strong.
  // Previews that may read a copy are set apart from the ones cached then; the footage itself is read for them now.
  const fullPicture = (format.allowProxy && track.kind === "video" && !track.hidden && hasPixelSizedEffect(track.effects)) || undefined;
  const colorBalance = (!format.previousColors && track.kind === "video" && !track.hidden && hasColorBalance(mergedEffects)) || undefined;
  // A blurred or pixelated region that ends past the picture's edge (`hasRevisedRegion`), on the clip or its track.
  const revisedRegion = (!format.previousClipSound && track.kind === "video" && !track.hidden && hasRevisedRegion(mergedEffects)) || undefined;
  // The weight of a grade's range can differ by a hair from before. Set those clips apart, so a video never has some of each.
  const steppedSelection = (!format.previousSelection && track.kind === "video" && !track.hidden && hasSteppedSelection(mergedEffects, pixelsOf(asset))) || undefined;
  // Animated transforms render with subpixel `perspective` instead of integer `scale:eval=frame` + `overlay`.
  // Tagging only clips that actually animate invalidates previously cached shaky segments without disturbing others.
  // Clips using animated crop/rotation, masks, or extended easing use MOTION_TRANSFORM_REVISION so old cached renders never collide.
  const smoothTransform = track.kind === "video" && !track.hidden
    ? (usesExtendedMotion(rest) ? MOTION_TRANSFORM_REVISION : hasAnimatedTransform(rest) ? SMOOTH_TRANSFORM_REVISION : undefined)
    : undefined;
  // A take on a clock that counts frames, moved onto the section's clock, landed a frame early at about every third
  // place it could start, with nothing on its last frame: a take from a file with such a clock (`FRAME_CLOCKED`), and
  // an animated or speed-ramped take of any file, which is put on the project's frames before it is moved. Such takes
  // are set apart from the ones cached then. One that starts with its section and has no clock of its own to keep was
  // not moved, and is left, as is a held frame, which was already moved by whole ticks.
  const shot = clip.kind === "media" && track.kind === "video" && !track.hidden ? clip : undefined;
  const beforeCounted = format.previousSectionColor || format.previousClipSound;
  const clockOf = (shot: MediaClip, asset: MediaAsset | undefined) => {
    const clock = sectionPictureClock(shot, asset, p, settings.fps, track.effects, !!format.previousClipSound);
    return clock && !beforeCounted ? clockKey(clock, settings.fps) : clock;
  };
  const pictureClock = shot && !format.previousMix
    ? clockOf(shot, asset) ?? (format.previousPlacement ? undefined : wholeFrameShift(shot, asset, p, settings.fps)) : undefined;
  // A recording with no clock on record, or whose picture starts a moment late, can be counted by what its file says
  // (`counted`). That is set apart by the clock it would have with one.
  const counts = asset?.fps && !asset.previewClock && sameRate(asset.fps, settings.fps) ? settings.fps : asset?.fps;
  const fileClock = shot && !beforeCounted && asset?.kind === "video" && counts && asset.previewClock?.videoStart !== 0
    ? clockOf(shot, { ...asset, fps: counts, previewClock: { frameRate: String(counts), startPts: 0, videoStart: 0 } }) : undefined;
  const videoStart = videoClockStart(rest, p.local0, track.effects);
  // An edit leaves a take that starts with its section a hair before it, which isn't a way into the take.
  const inside = (beforeCounted ? videoStart : Number(fnum(videoStart))) > 0;
  const countsFrames = track.kind === "video" && !track.hidden && !!asset && isMovingAsset(asset) && !freeze &&
    (FRAME_CLOCKED.test(asset.path) || smoothTransform !== undefined || !!rest.speedKeyframes?.length);
  // The full job is keyed before splitting. A later section can enter the
  // clip partway through a tick even when the full job begins on a tick.
  const usesClipClock = countsFrames && (inside ||
    (format.assembled && videoClockStart(rest, 1, track.effects) > 0));
  const frameClock = usesClipClock && !format.previousPictureClock && !format.previousMix &&
    !format.previousPlacement && !format.previousOverlayEnd ? "whole-tick-return" :
    (countsFrames && (Number(fnum(p.pos - videoStart)) !== 0 || inside ||
      // Read from before its file's first picture, a take is moved to where that picture is.
      (!rest.reverse && !rest.speedKeyframes?.length && (asset.previewClock?.videoStart ?? 0) > win!.start))) || undefined;
  // Footage put on the project's frames (filled, or drawn with a smooth transform) ended on the frame nearest its end,
  // so a take that ran less than half a frame into its last frame had nothing there and the frame showed what was under
  // it. The sections where a take ends so are set apart from the ones cached then; every other clip's key is as it was.
  // Those cached since the last revision never had it, and an end just half way into a frame falls on either side of the
  // half with each edit before it.
  const lastFrame = (beforeCounted && track.kind === "video" && !track.hidden && !!asset && isMovingAsset(asset) && !freeze &&
    (frameFill || smoothTransform !== undefined) && endsJustPastFrame(p, settings.fps)) || undefined;
  // Unfilled overlays (such as a camera inset at project fps) used to keep their raw end without `- FRAME_SLACK`,
  // and filled ones used an inclusive `between`, leaving a layer drawn for one extra frame when its end landed
  // inside `FRAME_SLACK` past a frame tick. Set only those affected sections apart from previously cached renders.
  const endSlack = (!format.previousMix && !format.previousPlacement && !format.previousOverlayEnd &&
    track.kind === "video" && !track.hidden && endsWithinFrameSlack(p, settings.fps)) || undefined;
  const trimTail = (!format.previousTrimTail && track.kind === "video" && !track.hidden &&
    clip.kind === "media" && needsTrimTail(clip, asset, p, win!, settings.fps)) || undefined;
  // Only reframed clips used to repeat their last picture to the end of the clip, and at most twice. The sections of
  // every other clip that needs it are set apart from the ones cached with an empty frame there. So are those of a clip
  // that could show the picture after its end, repeats or not.
  const lastPictures = redrawn && clip.kind === "media" ? placements.map(at => {
    const read = mediaSourceWindow(clip, at.local0, at.vis), clock = sectionPictureClock(clip, asset, at, settings.fps, track.effects);
    return { short: heldPictures(clip, asset, at, read, settings.fps, clock, format.assembled) > (needsTrimTail(clip, asset, at, read, settings.fps) ? 2 : 0),
      past: readPastEnd(clip, asset, at, read, settings.fps, clock, format.assembled) };
  }) : [];
  const heldEnd = short || lastPictures.some(last => last.short) || undefined;
  const pastEnd = lastPictures.some(last => last.past) || undefined;
  // A moving clip at a changing speed used to leave its first frame empty when its first picture came late in it.
  const heldStart = (!format.previousColors && smoothTransform !== undefined && !still && !rest.reverse && ramps(rest) &&
    (!redrawn || format.assembled || asset?.previewClock?.videoStart === undefined || startsBetween(win!.start, asset.previewClock.videoStart, asset.fps || settings.fps))) || undefined;
  // A cut into a still part of a screen recording, or into a file without an index, used to show nothing or the next
  // picture. So did the moment a camera's picture takes to start, or its sound goes on for. Those sections are set apart.
  const onScreen = (!format.previousOnScreen && !format.previousClipSound && track.kind === "video" && !track.hidden && asset?.kind === "video" && !still &&
    readsOnScreen(asset, win!, freeze)) || undefined;
  // A program or playback job can split the graphic after keying it. Include even a
  // fraction of a hold at the start of a section when it owns the first picture.
  const graphicHold = (!format.previousGraphicHold && track.kind === "video" && !track.hidden && rest.opacity !== 0 &&
    asset?.kind === "graphic" && !still && !freeze && !rest.reverse && !rest.speedKeyframes?.length &&
    asset.graphic?.holds?.some(h => h.start < win!.end && h.end > win!.start)) || undefined;
  // Camera Log footage converted to ordinary colour (`clipLogConversion`): the conversion and its maths' revision.
  // Absent for every other clip, so their keys stay as they were.
  const conversion = track.kind === "video" && !track.hidden && !!asset && isMovingAsset(asset) ? clipLogConversion(asset.color,
    mergedEffects.filter(e => e.type !== "lut" || !format.luts?.some(([name, stamp]) => !stamp && name === lutName(e.params)))) : undefined;
  const fromLog = conversion && { ...conversion, revision: format.previousColors ? 1 : LOG_CONVERSION_REVISION };
  if (!renderSourceHash(asset) || mergedEffects.some(effect => effect.enabled && effect.type === "lut" && (beforeCounted || !format.luts?.some(([name]) => name === lutName(effect.params))))) {
    // Pending/legacy sources retain the old placement-sensitive identity, and so do LUTs whose files aren't said beside
    // it. With those said, a cut no longer redraws every later shot that has a look from a LUT.
    return { ...rest, timelineIn, range, media: mediaFingerprint(asset, format), pictureClock, fileClock, frameFill, lastFrame, endSlack, trimTail, heldEnd, heldStart, pastEnd, onScreen, graphicHold, lateTail, rampAudio, revisedSound, soundContext, sampleWindow, fullPicture, colorBalance, revisedRegion, steppedSelection, frameClock, motion, smoothTransform, edgeRoom, fromLog, pictureFadeLead, ...clipSound };
  }
  const { sourceIn, sourceOut: _out, ...input } = rest;
  const audioStart = rest.audioFadeIn || rest.audioFadeOut || rest.volumeKeyframes?.length ? p.local0 : 0;
  // Two parts of a ramp can cover the same source span at different speeds along the way.
  // Both picture and sound use the speed curve on the clip's own clock.
  const rampStart = format.previousMix !== 4 && !freeze && rest.speedKeyframes?.some((k, _, keys) => k.speed !== keys[0]!.speed) ? fnum(p.local0) : undefined;
  const fadeStart = (duration: number) => {
    const start = Math.max(0, p.clipDur - duration);
    return duration > 0 && start <= p.local0 + p.vis + 1 / settings.fps + (beforeCounted ? 0 : 1e-6) ? fnum(start) : undefined;
  };
  return { ...input, ...(beforeCounted ? {} : keyedTimes(rest)), placement, media: mediaFingerprint(asset, format),
    seek: fnum(freeze ? sourceIn : win!.start), sourceDuration: fnum(freeze ? p.vis : win!.duration),
    videoStart: fnum(videoStart), audioStart: fnum(audioStart), rampStart, shift: fnum(p.pos - videoStart), delaySamples: format.pictureOnly ? undefined : Math.round(p.pos * settings.sampleRate),
    pictureClock, fileClock, videoFadeStart: fadeStart(rest.videoFadeOut), audioFadeStart: fadeStart(rest.audioFadeOut), frameFill, lastFrame, endSlack, trimTail, heldEnd, heldStart, pastEnd, onScreen, graphicHold, lateTail, rampAudio, revisedSound, soundContext, sampleWindow, fullPicture, colorBalance, revisedRegion, steppedSelection, frameClock, motion, smoothTransform, edgeRoom, fromLog, pictureFadeLead, ...clipSound };
}

/** Fingerprint the rendered window independently of its absolute timeline position. */
export function segmentKey(
  project: Project,
  timeline: Timeline,
  range: TimeRange,
  quality: RenderQuality | SegmentKeyOptions,
  media = new Map(project.media.map(asset => [asset.id, asset])),
  legacyTransitions = false,
): string {
  // As the graph draws it: transitions add layers around their joins and move the clips either side.
  const transitions = planTransitions(timeline, media, project.settings.fps);
  const format = typeof quality === "string" ? { quality } : quality;
  const key = plannedSegmentKey(project, transitions.timeline, range, format, media, transitions, legacyTransitions);
  // What the section plays: with effects on the whole mix, its sound also depends on the sound before it, and a
  // loudness on the whole video's (`renderSectionSound`). The encoded section itself is keyed without it.
  const sound = format.pictureOnly ? undefined : sectionSoundKey(project, timeline, range, media,
    format.previousMix ?? (format.previousRampAudio ? "before-ramp-audio" : format.previousClipSound ? "before-clip-sound" : undefined));
  return sound ? sha256(stableStringify([key, sound])) : key;
}

function plannedSegmentKey(project: Project, timeline: Timeline, range: TimeRange, o: SegmentKeyOptions,
  media: Map<string, MediaAsset>, transitions: TransitionPlan, legacyTransitions = false): string {
  const useChromeCaptions = (o.captionRenderer ?? captionRendererKind()) === "chrome";
  const tracks = timeline.tracks
    .map((t) => {
      // Hash in drawing order too, so a section encoded with a split background on top
      // misses the cache while unaffected sections keep their original keys.
      const clips = pictureOrder(t.clips).filter(c => c.enabled !== false)
        .map(c => {
          const keyed = segmentClip(c, range, media, project.settings, t, timeline.tracks, o,
            legacyTransitions && c.kind !== "media" ? undefined : transitions.motions.get(c.id), useChromeCaptions);
          // Sets just these sections apart from the ones cached with thin lines in them.
          if (keyed && !o.previousRangeRows && t.kind === "video" && !t.hidden && c.kind === "media" &&
            readsRangeInRgb([...c.effects, ...t.effects ?? []], media.get(c.mediaId))) return { ...keyed, rangeRows: true };
          // An export an update interrupted is checked by the key it was queued with, which said nothing of these.
          return keyed && c.kind === "caption" && useChromeCaptions && !t.hidden && !o.previousGraphicHold && !o.previousClipSound
            ? { ...keyed, ...captionFixes(c, c.style?.highlightColor ?? t.captionStyle?.highlightColor ?? timeline.captionStyle?.highlightColor) } : keyed;
        }).filter(c => c !== undefined);
      const trackEffects = t.effects?.length
        ? (o.pictureOnly ? t.effects.filter(e => effectKind(e.type) !== "audio") : t.effects)
        : [];
      return { kind: t.kind, muted: t.muted, hidden: t.hidden, captionStyle: t.captionStyle, ...(trackEffects.length ? { effects: trackEffects } : {}), clips };
    })
    .filter((t) => t.clips.length > 0);
  const hasVisibleCaption = tracks.some(track => track.kind === "caption" && !track.hidden && track.clips.length > 0);
  const masterAudioEffects = !o.pictureOnly && timeline.audioEffects?.length
    ? timeline.audioEffects.filter(e => e.enabled !== false && effectKind(e.type) === "audio")
    : [];
  // On an even-rounded canvas whose pixel aspect differs slightly from the project's (such as 406x720 or 304x540
  // for 9:16), clips now fit the project's aspect mapped onto the canvas instead of leaving a 2px edge sliver.
  // Tagging only those rounded-canvas renders expires their stale cache entries while keeping exact-aspect caches warm.
  const canvasSize = outputSize(project.settings, o.quality, o.height, o.height);
  const roundedCanvas = canvasSize.width * project.settings.height !== canvasSize.height * project.settings.width;
  return createHash("sha256").update(stableStringify({
    v: o.previousSectionColor || o.previousClipSound ? 5 : RENDER_REVISION,
    // Linux uses the system's FFmpeg. Before version 7 that drew everything but untouched footage in Rec. 601.
    ...(process.platform === "linux" && !o.previousColors && { videoColors: 1 }),
    ...(roundedCanvas ? { projectAspectFit: 1 } : {}),
    captions: hasVisibleCaption && useChromeCaptions ? CAPTION_RENDER_REVISION : undefined,
    transitions: !legacyTransitions && tracks.some(track => track.clips.some(clip => clip.motion)) ? TRANSITION_RENDER_REVISION : undefined,
    proxyClock: o.allowProxy && o.quality === "preview" && usesRevisedProxyClock(project, timeline, range, o.height, media) ? PROXY_CLOCK_REVISION : undefined,
    pictureOnly: o.pictureOnly || undefined,
    allowProxy: o.allowProxy || undefined,
    settings: o.pictureOnly ? { width: project.settings.width, height: project.settings.height, fps: project.settings.fps } : project.settings,
    background: timeline.background,
    // Restyling captions leaves sections without a caption unchanged. Keep the original
    // style in the combined picture and sound keys used to verify interrupted jobs.
    captionStyle: o.pictureOnly && !hasVisibleCaption ? null : timeline.captionStyle ?? null,
    ...(masterAudioEffects.length ? { audioEffects: masterAudioEffects, mixClock: o.previousMix && o.previousMix !== 5 ? undefined : delayedMixClock(timeline, range, media) } : {}),
    // A limiter on the whole mix opened every section with a gap as long as its attack (`hasRevisedSound`).
    ...(hasRevisedSound(masterAudioEffects) ? { revisedSound: true } : {}),
    quality: o.quality,
    height: o.height ?? null,
    encoder: o.encoder ?? null,
    duration: fnum(range.end - range.start),
    tracks,
  })).digest("hex");
}

/** Plan and key preview and export pictures independently of audio cuts, gain, channel routing and fades. */
export function pictureTimeline(project: Project, timeline: Timeline): Timeline {
  const audioAssets = new Set(project.media.filter(asset => asset.kind === "audio").map(asset => asset.id));
  const tracks = timeline.tracks
    .filter(track => track.kind !== "audio" && !track.hidden)
    .map(track => {
      const clips = track.clips
        .filter(clip => clip.enabled !== false && (clip.kind !== "media" || !audioAssets.has(clip.mediaId)))
        .map(clip => clip.kind !== "media" ? clip : {
          ...clip, audioTrack: undefined, volume: 0, volumeKeyframes: undefined, audioFadeIn: 0, audioFadeOut: 0,
          effects: clip.effects.filter(effect => effectKind(effect.type) !== "audio"),
        });
      const effects = track.effects?.filter(effect => effectKind(effect.type) !== "audio");
      return { ...track, muted: false, ...(track.effects !== undefined ? { effects } : {}), clips };
    });
  return { ...timeline, audioEffects: undefined, tracks };
}

export type LutStampCache = Map<string, ReturnType<typeof lutStamp> | null>;

/** A LUT is an external file rather than an immutable media row. Include its current identity in cached pictures. */
export function lutFileStamps(timeline: Timeline, mediaRoot: string, lutRoots?: readonly string[], stamps?: LutStampCache) {
  const names = new Set<string>();
  const collect = (effects: readonly { type: string; enabled?: boolean; params: Record<string, unknown> }[] | undefined) => {
    for (const effect of effects ?? []) {
      if (effect.type !== "lut" || effect.enabled === false) continue;
      const name = typeof effect.params.file === "string" ? effect.params.file : effect.params.path;
      if (typeof name === "string") names.add(name);
    }
  };
  for (const track of timeline.tracks) {
    collect(track.effects);
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false) continue;
      collect(clip.effects);
    }
  }
  return [...names].sort().map(name => {
    if (stamps?.has(name)) return [name, stamps.get(name)!];
    const stamp = lutStamp(name, { mediaRoot, lutRoots }) ?? null;
    stamps?.set(name, stamp);
    return [name, stamp];
  });
}

/** The font file a caption's style finds for each renderer, and its identity, looked up once for a plan's sections. */
export type CaptionFonts = (style: { fontFamily: string; fontWeight?: CaptionFontWeight }, wide: boolean, renderer: "chrome" | "drawtext") =>
  [file: string, stamp: number[] | null] | { missing: unknown[] } | undefined;

export function captionFonts(opts: FontOptions = {}): CaptionFonts {
  const found = new Map<string, ReturnType<CaptionFonts>>();
  return ({ fontFamily, fontWeight }, wide, renderer) => {
    const key = JSON.stringify([fontFamily, fontWeight, renderer === "drawtext" && wide, renderer]);
    if (!found.has(key)) {
      const file = renderer === "chrome" ? resolveWebFontFile(fontFamily, opts, fontWeight) : resolveFontFile(fontFamily, opts, wide, fontWeight)?.file;
      const info = file && statSync(file, { throwIfNoEntry: false });
      // Chrome finds this computer's own fonts by itself. One that's missing can be installed later, also as another of
      // its family's files.
      const missing = !file && renderer === "chrome" && !resolveFontFile(fontFamily, {}, false, fontWeight)?.exact;
      found.set(key, file ? [file, info ? [info.size, info.mtimeMs, info.ctimeMs] : null] : missing ? { missing: [fontFamily, fontWeight ?? null, ...familyFiles(fontFamily, fontWeight)] } : undefined);
    }
    return found.get(key);
  };
}

/** A face a caption asks for: its family and weight, and whether its words need a font with wide scripts (CJK, Thai). */
export interface CaptionFace {
  fontFamily: string;
  fontWeight?: CaptionFontWeight;
  wide: boolean;
}

/** The faces the visible captions in `range` ask for, each once. */
export function captionFaces(timeline: Timeline, range: TimeRange, settings: Project["settings"]): CaptionFace[] {
  const faces = new Map<string, CaptionFace>();
  for (const { style, wide } of captionCues({ timeline, range, fps: settings.fps, sampleRate: settings.sampleRate })) {
    const face = { fontFamily: style.fontFamily, fontWeight: style.fontWeight, wide };
    faces.set(JSON.stringify(face), face);
  }
  return [...faces.values()];
}

/**
 * The font files `faces` (`captionFaces`) are drawn in by `renderer`, and their identity: a style guide's or a
 * project's font can arrive after a section was cached. So can one of this computer's own, so a font that's missing in
 * its weight is named, with what there is of its family, but not in a key from `before` it was. A face Chrome finds on
 * this computer adds nothing.
 */
export function captionFontStamps(faces: readonly CaptionFace[], renderer: "chrome" | "drawtext", fonts: CaptionFonts, before = false): unknown[] {
  const stamps = new Map<string, unknown>();
  for (const face of faces) {
    const stamp = fonts(face, face.wide, renderer);
    if (stamp && !(before && "missing" in stamp)) stamps.set(stableStringify(stamp), stamp);
  }
  return [...stamps.keys()].sort().map(key => stamps.get(key));
}

const helperLayers = ({ tracks, background }: Timeline, range: TimeRange, media: Map<string, MediaAsset>, { motions }: TransitionPlan) =>
  !blackBackground(background) || tracks.some(track => track.kind === "video" && !track.hidden && track.clips.some(clip => clip.enabled !== false &&
    (clip.kind === "color" || nativeMoves(motionsIn(motions.get(clip.id), range.start, range.end)) || (clip.kind === "media" &&
      (ramps(clip) || nativeBlend(clip) || nativeShape(clip, media.get(clip.mediaId), motions.get(clip.id)) || usesLook([...clip.effects, ...track.effects ?? []], media.get(clip.mediaId)))))));

export function segmentInfo(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, format: SegmentKeyOptions,
  mediaRoot: string, media: Map<string, MediaAsset>, transitions: TransitionPlan, lutRoots?: readonly string[], fonts = captionFonts(),
  lutStamps?: LutStampCache): SegmentInfo {
  const luts = lutFileStamps(timeline, mediaRoot, lutRoots, lutStamps);
  const renderer = format.captionRenderer ?? captionRendererKind();
  const faces = captionFaces(timeline, range, project.settings);
  const place = (captionRenderer: "chrome" | "drawtext") => {
    let key = plannedSegmentKey(project, timeline, range, { ...format, captionRenderer, luts }, media, transitions);
    if (luts.length) key = sha256(stableStringify([key, luts]));
    // Only a section with captions in a font file found, or in a font that's missing: every other key stays as it was.
    const fontFiles = captionFontStamps(faces, captionRenderer, fonts, format.previousClipSound || format.previousSectionColor);
    if (fontFiles.length) key = sha256(stableStringify([key, fontFiles]));
    // The GPU helper rounds captions, blends, colors and edges its own way. Only sections it draws them in move to files of their own.
    if (format.encoder?.includes("-native-sdr-") && ((captionRenderer === "chrome" && faces.length > 0) || helperLayers(timeline, range, media, transitions))) {
      key = sha256(stableStringify([key, NATIVE_LAYERS_REVISION]));
    }
    return { key, file: path.join(cacheDir, `${key}.mp4`) };
  };
  return { range, ...place(renderer), cached: false, ...(faces.length > 0 && renderer === "chrome" && { drawtext: place("drawtext") }) };
}
