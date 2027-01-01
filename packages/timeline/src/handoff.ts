/**
 * Handing a project to another editor: the pieces every timeline file shares. Exact frame rates and frame-counted
 * times, the footage's own timecode, the captions as a SubRip file, and the list of what another editor's app won't
 * show as Scarlet does.
 */
import { plays } from "./audible.js";
import type { AudioTrackSelection, MediaAsset } from "./mediaSchema.js";
import type { CaptionClip, Clip, MediaClip, Timeline, Track, Transition } from "./timelineSchema.js";
import type { Project } from "./projectSchema.js";
import { frames, q, seconds, wholeFrame, type Q } from "./rational.js";
import { captionExportHasCues } from "./captions.js";
import { trackLayers } from "./otio.js";
import { clipEnd, clock } from "./time.js";
import { transitionKindLabel } from "./transitions.js";

/** A frame rate as a fraction: `num / den` frames a second. 29.97 is 30000/1001. */
export interface ExactRate { num: number; den: number }

/** The rates editing apps make timelines at. A rate within a hair of one of these is that rate. */
const STANDARD_RATES: ExactRate[] = [
  { num: 24000, den: 1001 }, { num: 24, den: 1 }, { num: 25, den: 1 }, { num: 30000, den: 1001 }, { num: 30, den: 1 },
  { num: 48000, den: 1001 }, { num: 48, den: 1 }, { num: 50, den: 1 }, { num: 60000, den: 1001 }, { num: 60, den: 1 },
  { num: 100, den: 1 }, { num: 120000, den: 1001 }, { num: 120, den: 1 },
];

/** The standard rate nearest `fps`, and whether `fps` is that rate (a recording at 29.83 is not). */
export function exactRate(fps: number): { rate: ExactRate; standard: boolean } {
  let best = STANDARD_RATES[4]!;
  for (const rate of STANDARD_RATES) {
    if (Math.abs(rate.num / rate.den - fps) < Math.abs(best.num / best.den - fps)) best = rate;
  }
  return { rate: best, standard: Math.abs(best.num / best.den - fps) < 0.01 };
}

/** Drop-frame timecode is counted at 29.97 and 59.94 (and their doubles). */
export function isDropFrameRate(rate: ExactRate): boolean {
  return rate.den === 1001 && rate.num % 30000 === 0;
}

/** The frame number a timecode such as `01:00:00:00` (or `01:00:00;00`, drop-frame) names, at its own rate. */
export function timecodeFrames(timecode: string, rate: ExactRate): number | undefined {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})([:;.,])(\d{2,3})$/.exec(timecode.trim());
  if (!m) return;
  const [h, min, s, f] = [m[1], m[2], m[3], m[5]].map(Number) as [number, number, number, number];
  const nominal = Math.round(rate.num / rate.den);
  if (min > 59 || s > 59 || f >= nominal) return;
  const totalMinutes = h * 60 + min;
  let frames = (totalMinutes * 60 + s) * nominal + f;
  if ((m[4] === ";" || m[4] === ",") && isDropFrameRate(rate)) {
    // Two frame numbers a minute (four at 59.94) are skipped, except every tenth minute.
    const dropped = Math.round(nominal / 15);
    frames -= dropped * (totalMinutes - Math.floor(totalMinutes / 10));
  }
  return frames;
}

/**
 * When a recorder's Broadcast WAV starts. Its header counts the samples since midnight, where a camera writes a
 * timecode, so it can start between two frames.
 */
export function timeReferenceStart(samples: number, sampleRate: number, rate: ExactRate): HandoffSource["timecode"] {
  if (!(samples > 0 && samples < 86_400 * sampleRate)) return;
  const start = q(samples, sampleRate);
  return { frames: wholeFrame(seconds(start) * rate.num / rate.den), rate, dropFrame: false, start };
}

/** What Scarlet read off a file the hand-off copies, for the timeline files to describe it as the editor's app will. */
export interface HandoffSource {
  /** The copy's absolute `file://` URL. */
  url: string;
  /** The copy's name in the folder's Media folder. */
  fileName: string;
  /**
   * The footage's own first-frame timecode, counted in frames at `rate`. Absent: it starts at zero. `start` is the exact
   * time where that is between two frames.
   */
  timecode?: { frames: number; rate: ExactRate; dropFrame: boolean; start?: Q };
  /** The video's frame rate, when it has video. */
  rate?: ExactRate;
  width?: number;
  height?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  audioChannels?: number;
  audioRate?: number;
  /** Number of separate audio streams measured in the file at export. */
  audioStreams?: number;
  /** Channels in each stream, in file order, for Premiere's one-based source channel numbers. */
  audioStreamChannels?: number[];
  /** Seconds of footage. */
  duration: number;
  /** A still image. */
  still?: boolean;
}

/** The footage's first frame, exactly: where another editor's app counts its source times from. */
export function sourceStartQ(source: HandoffSource | undefined): Q {
  const tc = source?.timecode;
  return tc ? tc.start ?? frames(tc.frames, tc.rate) : q(0);
}

/** The footage's first frame in seconds. */
export function sourceStart(source: HandoffSource | undefined): number {
  return seconds(sourceStartQ(source));
}

/** Names Windows keeps for devices, whatever extension follows them. */
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/** Reserve names conservatively across drives. Lowercase first for ẞ, then uppercase for ß/ss and both forms of sigma. */
export const exportFileNameKey = (name: string): string => name.normalize("NFD").toLowerCase().toUpperCase().normalize("NFC");

/** The longest file name most drives take, in bytes: an accented letter takes two of them and a Japanese one three. */
const NAME_BYTES = 255;
const utf8 = new TextEncoder();
const byteLength = (text: string): number => utf8.encode(text).length;

/** `stem` and `rest` as one name, with the stem cut between letters where the two are longer than a name can be. */
export function fitExportName(stem: string, rest: string): string {
  let room = NAME_BYTES - byteLength(rest);
  if (byteLength(stem) <= room) return stem + rest;
  let kept = "";
  for (const letter of stem) {
    room -= byteLength(letter);
    if (room < 0) break;
    kept += letter;
  }
  return kept.replace(/[. ]+$/, "") + rest;
}

/** File names that are safe on macOS and Windows, short enough for a drive to hold, unique within the folder. */
export function handoffFileNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map(raw => {
    // Windows drops trailing dots and spaces, so a name ending in them would not be the one the timeline names.
    let clean = raw.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").replace(/[. ]+$/, "") || "Media";
    const first = clean.indexOf(".");
    const base = first > 0 ? clean.slice(0, first) : clean;
    if (RESERVED.test(base.trim())) clean = `${base.trim()}_${first > 0 ? clean.slice(first) : ""}`;
    const dot = clean.lastIndexOf(".");
    // A long last part ("Mr. Smith on …") belongs to the name, and is cut with it.
    const [stem, ext] = dot > 0 && clean.length - dot <= 17 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
    let name = fitExportName(stem, ext);
    for (let n = 2; used.has(exportFileNameKey(name)); n++) name = fitExportName(stem, ` ${n}${ext}`);
    used.add(exportFileNameKey(name));
    return name;
  });
}

/** Media the timeline plays, in the order it first appears. */
export function usedMedia(project: Project, timeline: Timeline): MediaAsset[] {
  const byId = new Map(project.media.map(m => [m.id, m]));
  const seen = new Map<string, MediaAsset>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== "media" || seen.has(clip.mediaId)) continue;
      const asset = byId.get(clip.mediaId);
      if (asset) seen.set(clip.mediaId, asset);
    }
  }
  return [...seen.values()];
}

/**
 * The timeline as its files can carry it. They play a hold as the footage from the held frame on, and near the end of a
 * recording there is less of that than the hold lasts: it stops there, on a whole frame, and leaves a gap. One written
 * as a picture of its own (`stills`, by clip) lasts as long as it does in Scarlet.
 */
export function holdsInFootage(project: Project, timeline: Timeline, sources?: ReadonlyMap<string, HandoffSource>,
  stills?: ReadonlyMap<string, HandoffSource>): Timeline {
  const rate = exactRate(project.settings.fps).rate, fps = rate.num / rate.den;
  const media = new Map(project.media.map(m => [m.id, m]));
  const fit = (clip: Clip): Clip => {
    if (clip.kind !== "media" || !clip.freezeFrame || stills?.has(clip.id)) return clip;
    const asset = media.get(clip.mediaId), source = sources?.get(clip.mediaId);
    const duration = source?.still || asset?.kind === "image" ? 0 : source?.duration ?? asset?.duration ?? 0;
    if (!duration) return clip;
    // Counted in the recording's own frames, of which the clip plays `step` in one frame of the timeline.
    const footage = source?.rate ?? exactRate(asset?.fps ?? project.settings.fps).rate;
    const footageFps = footage.num / footage.den, speed = clip.speed ?? 1, step = footageFps / fps * speed;
    const held = wholeFrame(clip.sourceIn * footageFps), end = wholeFrame(duration * footageFps), room = (end - held) / step;
    const length = wholeFrame(clipEnd(clip) * fps) - wholeFrame(clip.timelineIn * fps);
    // A hold no more than a frame too long starts that much sooner instead, if it can: a gap of a single frame would flash.
    const kept = length <= Math.min(room + 1, end / step) + 1e-6 ? length : Math.max(1, Math.floor(room + 1e-6));
    const sourceIn = Math.max(0, Math.min(held, end - Math.ceil(kept * step - 1e-6))) / footageFps;
    if (kept === length) return { ...clip, sourceIn, sourceOut: sourceIn + (clip.sourceOut - clip.sourceIn) };
    // Its fade-out starts when it does in Scarlet. A hold that stops before then has none.
    const videoFadeOut = Math.max(0, wholeFrame(clip.videoFadeOut * fps) - (length - kept)) / fps;
    return { ...clip, sourceIn, sourceOut: sourceIn + kept / fps * speed, videoFadeOut };
  };
  return { ...timeline, tracks: timeline.tracks.map(track => ({ ...track, clips: track.clips.map(fit) })) };
}

/** Tracks worth offering as WAVs. At export, the files' measured audio streams take precedence over missing metadata. */
export function handoffAudioTracks(project: Project, timeline: Timeline, sources?: ReadonlyMap<string, HandoffSource>): Track[] {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  return timeline.tracks.filter(track => track.clips.some(clip => {
    if (clip.kind !== "media" || !plays(track, clip)) return false;
    const asset = media.get(clip.mediaId);
    if (!asset || asset.kind === "image" || asset.hasAudio === false) return false;
    const source = sources?.get(clip.mediaId);
    if (source?.still || source?.audioStreams === 0) return false;
    return asset.kind !== "graphic" || !!asset.hasAudio || !!source?.audioStreams;
  }));
}

/** Caption tracks with something to say, as the editor sees them. */
export function captionTracks(timeline: Timeline): Array<{ track: Track; cues: CaptionClip[] }> {
  return timeline.tracks.filter(t => t.kind === "caption" && !t.hidden).map(track => ({
    track,
    cues: track.clips
      .filter((c): c is CaptionClip => c.kind === "caption" && c.enabled !== false && !!c.text.trim())
      .sort((a, b) => a.timelineIn - b.timelineIn),
  })).filter(t => t.cues.length && captionExportHasCues(timeline, { trackId: t.track.id }));
}

/** Something another editor's app won't show as Scarlet does, and where. */
export interface HandoffLoss { at?: number; what: string }

/** Every effect Scarlet draws or plays, by type, as the editor reads it. */
export const EFFECT_NAMES: Record<string, string> = {
  blur: "Blur", spotBlur: "Spot blur", pixelate: "Pixelate", flip: "Flip", vignette: "Vignette", grain: "Film grain",
  videoDenoise: "Video denoise", brightness: "Brightness", contrast: "Contrast", saturation: "Saturation",
  exposure: "Exposure", whiteBalance: "White balance", shadowsHighlights: "Shadows & highlights", colorBalance: "Color balance",
  color: "Color adjustment", grade: "Color grade", sharpen: "Sharpen", lut: "LUT", fromLog: "Log conversion",
  denoise: "Noise reduction", deesser: "De-esser", declick: "Click removal", pan: "Stereo pan", reverb: "Reverb",
  expander: "Expander", eq: "EQ", highpass: "High-pass filter", lowpass: "Low-pass filter",
  compressor: "Compressor", limiter: "Limiter", loudnorm: "Loudness", voiceCleanup: "Voice cleanup",
};

function clipName(clip: MediaClip, media: Map<string, MediaAsset>) {
  return clip.label || media.get(clip.mediaId)?.name || "a clip";
}

/** Each Premiere channel has its own clip with reciprocal links to the rest of the group. */
export const PREMIERE_CHANNEL_LIMIT = 32;

/** Standard transitions that map directly to native DaVinci Resolve / Final Cut Pro transitions on export. */
const NATIVE_HANDOFF_TRANSITIONS = new Set<Transition["type"]>(["dissolve", "dip", "push", "slide", "wipe"]);

/**
 * What the timeline files can't carry cleanly: stylized transitions (exported as their closest native equivalent),
 * transitions the files leave a straight cut, effects, rounded corners, eased zooms, caption styling and recordings
 * with several audio streams.
 */
export function handoffLosses(project: Project, timeline: Timeline, sources?: Map<string, HandoffSource>): HandoffLoss[] {
  const media = new Map(project.media.map(m => [m.id, m]));
  const losses: HandoffLoss[] = [];
  // The Final Cut file, which Resolve opens too, writes a transition only between two clips that touch on its main
  // storyline: the bottom layer of the first video track, as `toFcpxml` lays it out.
  const { rate } = exactRate(project.settings.fps);
  const frameOf = (t: number) => wholeFrame(t * rate.num / rate.den);
  const written = holdsInFootage(project, timeline, sources).tracks;
  const firstVideo = written.find(t => t.kind === "video");
  const storyline = firstVideo && !firstVideo.hidden ? trackLayers(firstVideo.clips, true)[0] ?? [] : [];
  const length = (clip: Clip) => frameOf(clipEnd(clip)) - frameOf(clip.timelineIn);
  /** The picture that ends where this one starts. */
  const before = (clips: readonly Clip[], clip: Clip) => clips.find(c => c !== clip && c.kind !== "caption" && c.enabled !== false &&
    length(c) > 0 && frameOf(clipEnd(c)) === frameOf(clip.timelineIn));
  let directions = false, premiere = false;
  const heard = new Map<string, Set<AudioTrackSelection>>();
  const clips: Array<{ track: Track; clip: Clip; inFile: Clip }> = timeline.tracks.flatMap((track, t) =>
    track.clips.map((clip, i) => ({ track, clip, inFile: written[t]!.clips[i]! })));
  for (const { track, clip, inFile } of clips) {
    if (clip.kind !== "media" || clip.enabled === false) continue;
    if (plays(track, clip)) {
      const choices = heard.get(clip.mediaId) ?? new Set<AudioTrackSelection>();
      choices.add(clip.audioTrack ?? media.get(clip.mediaId)?.audioTrack ?? 0);
      heard.set(clip.mediaId, choices);
    }
    const name = clipName(clip, media);
    // Standard transitions (dissolve, dip, push, slide, wipe) export natively in FCPXML and OTIO.
    // Stylized Scarlet transitions export as their nearest native fallback and are noted here.
    // Scarlet plays a transition only where a picture ends at the join on the clip's own track (a dip also fades up
    // from its colour alone), so only those are something to lose.
    const t = clip.transitionIn;
    if (t && track.kind === "video" && !track.hidden && (t.type === "dip" || before(track.clips, clip))) {
      const label = transitionKindLabel(t) ?? t.type;
      const extra = t.type === "pack" ? `; its video file is in the Media folder` : "";
      const onStoryline = storyline.includes(inFile), previous = before(storyline, inFile);
      // One frame is too short for a transition. A hold on a recording's last frame is one frame long there.
      const tooShort = length(inFile) === 1 ? "it" : previous && length(previous) === 1 ? "the shot before it" : undefined;
      if (!onStoryline || !previous || tooShort) {
        const why = !onStoryline || !before(track.clips, clip) ? "which take transitions on the main video track only"
          : tooShort ? `where ${tooShort} lasts a single frame` : "where a gap comes before it";
        losses.push({ at: clip.timelineIn, what: `${label} into “${name}” (a straight cut in Resolve and Final Cut, ${why}${extra})` });
      } else if (!NATIVE_HANDOFF_TRANSITIONS.has(t.type)) {
        const fallback = t.type === "whip" || t.type === "spin" ? "Slide" : "Cross Dissolve";
        losses.push({ at: clip.timelineIn, what: `${label} into “${name}” (exported as ${fallback}${extra})` });
      } else if (t.type === "dip" && !/^#?0{6}(ff)?$|^black$/i.test(t.color ?? "#000000")) {
        losses.push({ at: clip.timelineIn, what: `The ${t.color} of the dip into “${name}” (it dips through the app's own colour)` });
      }
      if (t.type === "push" || t.type === "slide" || t.type === "wipe") directions = true;
      if (t.type !== "dissolve") premiere = true;
    }
    for (const effect of clip.effects.filter(e => e.enabled !== false)) {
      losses.push({ at: clip.timelineIn, what: `${EFFECT_NAMES[effect.type] ?? effect.type} on “${name}”` });
    }
    if (clip.transform && (clip.transform.cropLeft || clip.transform.cropRight || clip.transform.cropTop || clip.transform.cropBottom)) {
      losses.push({ at: clip.timelineIn, what: `Crop on “${name}” in Premiere` });
    }
    if (clip.transform?.cornerRadius) losses.push({ at: clip.timelineIn, what: `Rounded corners on “${name}”` });
    if (clip.mask) losses.push({ at: clip.timelineIn, what: `Mask on “${name}”` });
    if (clip.sphericalCamera) losses.push({ at: clip.timelineIn, what: `360° reframing on “${name}” (included in the rendered video)` });
    if (clip.keyframes?.some(k => k.transform.cropLeft !== undefined || k.transform.cropRight !== undefined || k.transform.cropTop !== undefined || k.transform.cropBottom !== undefined)) {
      losses.push({ at: clip.timelineIn, what: `Animated crop on “${name}”` });
    }
    if (clip.transform?.flipX || clip.transform?.flipY) losses.push({ at: clip.timelineIn, what: `Flipped framing on “${name}”` });
    if (clip.transform?.borderWidth) losses.push({ at: clip.timelineIn, what: `Layer border on “${name}”` });
    if (clip.transform?.shadow) losses.push({ at: clip.timelineIn, what: `Drop shadow on “${name}”` });
    if (clip.blendMode && clip.blendMode !== "normal") losses.push({ at: clip.timelineIn, what: `${clip.blendMode} blend mode on “${name}”` });
    if (clip.reverse) losses.push({ at: clip.timelineIn, what: `Reverse playback on “${name}”` });
    if (clip.freezeFrame) {
      const stops = frameOf(clipEnd(inFile)) < frameOf(clipEnd(clip)) ? "; in the others it stops where its footage ends, and leaves a gap" : "";
      losses.push({ at: clip.timelineIn, what: `Freeze frame on “${name}” (included as a still in Premiere XML${stops})` });
    }
    if (clip.speedKeyframes?.length) losses.push({ at: clip.timelineIn, what: `Speed ramp on “${name}”` });
    if (clip.keyframes?.some(k => k.ease !== "linear")) {
      losses.push({ at: clip.timelineIn, what: `The easing of the move on “${name}” (it moves at an even pace)` });
    }
  }
  for (const track of timeline.tracks) {
    for (const effect of (track.effects ?? []).filter(e => e.enabled !== false)) {
      losses.push({ what: `${EFFECT_NAMES[effect.type] ?? effect.type} on track “${track.name}”` });
    }
    for (const clip of track.clips) {
      if (clip.kind !== "color" || clip.enabled === false) continue;
      if (clip.blendMode && clip.blendMode !== "normal") losses.push({ at: clip.timelineIn, what: `${clip.blendMode} blend mode on a color card` });
      if (clip.transform?.borderWidth) losses.push({ at: clip.timelineIn, what: "Layer border on a color card" });
      if (clip.transform?.shadow) losses.push({ at: clip.timelineIn, what: "Drop shadow on a color card" });
    }
  }
  if (directions) losses.push({ what: "Which way a push, slide or wipe moves: set it on the join" });
  if (premiere) losses.push({ what: "Premiere XML uses cuts. In OTIO, transitions become dissolves." });
  for (const effect of (timeline.audioEffects ?? []).filter(e => e.enabled !== false)) {
    losses.push({ what: `Master ${EFFECT_NAMES[effect.type] ?? effect.type} on the final audio mix` });
  }
  if (captionTracks(timeline).length) {
    const styled = timeline.captionStyle || timeline.tracks.some(t => t.kind === "caption" && (t.captionStyle ||
      t.clips.some(c => c.kind === "caption" && (c.style || c.words?.length))));
    losses.push({ what: `How the captions look${styled ? ", and their word highlighting" : ""}: the SubRip files carry plain text` });
  }
  for (const asset of usedMedia(project, timeline)) {
    const streams = sources?.get(asset.id)?.audioStreams ?? asset.audioStreams?.length ?? 0;
    const choices = heard.get(asset.id);
    const counts = sources?.get(asset.id)?.audioStreamChannels ?? asset.audioStreams?.map(stream => stream.channels ?? 2);
    if (counts?.length && choices && [...choices].some(choice =>
      (choice === "all" ? counts.reduce((a, b) => a + b, 0) : counts[Math.min(choice, counts.length - 1)]!) > PREMIERE_CHANNEL_LIMIT)) {
      losses.push({ what: `Premiere XML includes only the first ${PREMIERE_CHANNEL_LIMIT} selected audio channels of “${asset.name}”` });
    }
    if (streams < 2) continue;
    const selected = choices?.size === 1 ? choices.values().next().value : undefined;
    const check = typeof selected === "number" && selected < streams
      ? `Scarlet uses Track ${selected + 1}. Check the selection after import.`
      : "Check which tracks are on after import.";
    losses.push({ what: `“${asset.name}” has ${streams} audio tracks. ${check}` });
  }
  if (!/^#?0{6}(ff)?$|^black$/i.test(timeline.background)) losses.push({ what: `The ${timeline.background} background behind the picture` });
  return losses.sort((a, b) => (a.at ?? -1) - (b.at ?? -1));
}

/** Frame-rate trouble worth saying: a project or recording at a rate no editing app makes timelines at. */
export function handoffRateWarnings(project: Project, timeline: Timeline, sources: Map<string, HandoffSource>): string[] {
  const warnings: string[] = [];
  const project_ = exactRate(project.settings.fps);
  if (!project_.standard) {
    const r = project_.rate;
    warnings.push(`The project runs at ${Number(project.settings.fps.toFixed(3))} fps. The timeline is made at ${Number((r.num / r.den).toFixed(3))} fps, the nearest standard rate.`);
  }
  for (const asset of usedMedia(project, timeline)) {
    if (asset.kind !== "video" || !asset.fps) continue;
    if (!exactRate(asset.fps).standard) {
      warnings.push(`“${sources.get(asset.id)?.fileName ?? asset.name}” plays at ${Number(asset.fps.toFixed(3))} fps, which suggests a variable frame rate (phones and screen recordings). If its sound drifts out of sync, convert it to a constant frame rate.`);
    }
  }
  return warnings;
}

export interface ReadMeInput {
  projectName: string;
  timelineFiles: { fcpxml: string; otio: string; premiere: string };
  captionFiles: string[];
  styledFiles?: string[];
  /** The final mix first and then the audible tracks. Empty when requested for a silent edit. */
  processedAudio?: string[];
  processedPremiere?: string;
  losses: HandoffLoss[];
  warnings: string[];
}

/** The folder's Read me: how to open it in each app, and what didn't carry over. */
export function handoffReadMe(input: ReadMeInput): string {
  const lines = [
    `${input.projectName}`,
    "Exported from Scarlet to finish the edit in another app.",
    "",
    "DaVinci Resolve",
    `  File > Import > Timeline…, then choose ${input.timelineFiles.fcpxml}.`,
    "  Leave “Automatically import source clips into media pool” on.",
    `  If anything comes in wrong, try ${input.timelineFiles.otio} the same way.`,
    ...(input.captionFiles.length ? ["  Captions: in the Media Pool, right-click > Import Subtitle…, then drag the file onto the timeline."] : []),
    "",
    "Final Cut Pro",
    `  File > Import > XML…, then choose ${input.timelineFiles.fcpxml}.`,
    "",
    "Premiere Pro",
    `  Choose File > Import… and open ${input.timelineFiles.premiere} for linked camera audio and video. Turn on Linked Selection in Premiere to trim them together.`,
    "  Check zooms, levels and speed changes after import. Transitions become cuts. Audio effects are available only in the optional WAV files.",
    `  Premiere Pro 26.5 or later can also import ${input.timelineFiles.otio}. That version keeps tracks and speed changes but drops clip links, zooms and volume.`,
    ...(input.captionFiles.length ? ["  Captions: File > Import… the .srt file, then drag it onto the timeline."] : []),
    "",
    "The footage is in the Media folder. If you move this folder and an app can't find a clip, relink it to the Media folder: the files keep their names.",
  ];
  if (input.captionFiles.length) lines.push("", `Captions: ${input.captionFiles.join(", ")}`);
  if (input.styledFiles?.length) lines.push("", "Styled subtitles (.ass)",
    ...input.styledFiles, "Open these in a subtitle editor such as Aegisub to keep caption fonts, colours and positions. Install the same fonts on the receiving machine. Word-by-word highlighting is omitted.");
  if (input.processedAudio?.length) {
    if (input.processedPremiere) lines.push("", `For Premiere with processed sound, import ${input.processedPremiere} instead.`,
      "The finished mix is split and linked at main picture edits. Moving a shot moves its sound, including any music.",
      "Extending a cut reveals the adjacent mix. Use the original XML for source handles or separate microphones.");
    lines.push("", "Processed audio", ...input.processedAudio.map(file => `  ${file}`),
      "  Place the WAV files at the start of the timeline and mute the original sound.",
      "  Use the final mix for Scarlet’s finished sound, or the separate tracks to mix it yourself.",
      "  Only the final mix includes master effects. Audio effects are baked into the WAV files.");
  } else if (input.processedAudio) {
    lines.push("", "No WAV files were made because the timeline has no audible tracks.");
  }
  if (input.warnings.length) lines.push("", "Check", ...input.warnings.map(w => `  ${w}`));
  if (input.losses.length) {
    lines.push("", input.processedAudio?.length ? "What doesn't carry over as editable timeline settings" : "What doesn't carry over", ...input.losses.map(l => `  ${l.at !== undefined ? `${clock(l.at)}  ` : ""}${l.what}`));
  }
  return `${lines.join("\n")}\n`;
}
