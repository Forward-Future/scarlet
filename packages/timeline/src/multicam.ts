/**
 * Pure multi-camera & multi-audio timeline assembly and sync-preserving camera
 * angle switching. Scarlet measures offsets/drift and builds or switches tracks
 * safely here; editorial taste (when and why to switch) lives in a skill.
 *
 * Layout:
 * - `v1` ("Program"): the active visible video track. Only this track renders,
 *   so transitions, framing, brief-picture checks, thumbnails and direct-picture
 *   export all work at full speed without multi-stream decode.
 * - `mc_1`, `mc_2`, ... (hidden, muted video tracks): one full synced reference
 *   track per camera angle. Global `rippleDelete` (such as a dialogue pass)
 *   cuts every angle track in exact lockstep with Program and Audio, so switching
 *   or re-switching angles remains exact and non-destructive before or after
 *   dialogue cuts.
 * - `a1`, `a2`, ... (dedicated audio tracks): every audible audio layer (separate
 *   microphones, master mix, or an explicitly audible camera) plus optional muted
 *   backup tracks. All video tracks stay silent (`volume: 0`) so camera switches
 *   never interrupt, clip, or double sound.
 */
import { detachedAudioClip, makeMediaClip, makeTrack } from "./builders.js";
import { cutSliverLimit } from "./cutJoins.js";
import { newId, sameJson } from "./ids.js";
import { applyOps, splitClip, trimHead, trimTail, type TimelineOp } from "./ops.js";
import { plays } from "./audible.js";
import type { AudioTrackSelection, MediaAsset } from "./mediaSchema.js";
import type { TimeRange } from "./schemaBase.js";
import { Timeline as TimelineSchema, Transform, type Clip, type Effect, type MediaClip, type Timeline, type Track } from "./timelineSchema.js";
import { carriesAudio, clipEnd, snapToFrame, sourceAt, timelineDuration, uniqueId } from "./time.js";

const EPS = 1e-6;
const MEET = 1e-3;

/**
 * Everything about a clip but where it sits, what footage it plays, its name, the fades at its ends and the transition
 * into it (as `look` in putBack.ts). Compared with `sameJson`: a new piece and a stored clip list their fields in
 * different orders. The speed is compared apart, to a tolerance.
 */
const look = (clip: MediaClip) => ({ ...clip, id: "", label: "", timelineIn: 0, sourceIn: 0, sourceOut: 0, speed: 1,
  audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, transitionIn: undefined });
/**
 * Footage played forward at one speed with nothing timed from the clip's start: only two such pieces that meet on the
 * recording are one clip's worth. A freeze frame holds a frame, a clip played backward runs the other way, and a ramp
 * or keyframes would start again at the second piece.
 */
const playsStraight = (clip: MediaClip) => !clip.freezeFrame && !clip.reverse && !clip.speedKeyframes?.length &&
  !clip.keyframes?.length && !clip.volumeKeyframes?.length && !clip.sphericalCamera?.keyframes?.length;

/** Whether one clip's picture goes on in the next: the same footage from the same second, looking the same. */
const goesOn = (a: Clip, b: Clip) => a.kind === "media" && b.kind === "media" && a.mediaId === b.mediaId &&
  Math.abs(b.timelineIn - clipEnd(a)) <= MEET && Math.abs(sourceAt(b, b.timelineIn) - sourceAt(a, clipEnd(a))) < 0.01 && sameJson(look(a), look(b));

/** The effects that set a clip's color: the grades and looks, and Log brought back to normal color. */
const COLOR_EFFECTS: ReadonlySet<string> = new Set(["brightness", "contrast", "saturation", "exposure", "whiteBalance", "shadowsHighlights", "colorBalance", "color", "lut", "fromLog"]);
const colorOf = (clip: MediaClip) => clip.effects.filter(e => e.enabled !== false && COLOR_EFFECTS.has(e.type)).map(({ type, params }) => ({ type, params }));

/** How a clip's picture sits on the video. */
type Framing = Pick<MediaClip, "transform" | "keyframes" | "mask">;

/**
 * A piece's framing over its own stretch. Cut from a longer clip it keeps all of that clip's keyframes. The ones it plays
 * are the last before it, those inside it and the one it is still moving to at its end. Where they are all the same, it
 * holds that one pose.
 */
function framingOver(piece: MediaClip): Framing {
  const { transform, mask } = piece, end = clipEnd(piece) - piece.timelineIn - EPS;
  const keys = [...piece.keyframes ?? []].sort((a, b) => a.time - b.time), start = Math.max(0, keys.findLastIndex(k => k.time <= EPS));
  if (!keys.length || keys.some(k => k.mask)) return { transform, keyframes: piece.keyframes, mask };
  const keyframes = keys.filter((k, i) => i === start || (i > start && (k.time < end || (keys[i - 1]!.time < end && keys[i - 1]!.ease !== "hold"))));
  const pose = keyframes[0]!.transform;
  return keyframes.every(k => sameJson(k.transform, pose)) ? { transform: Transform.parse({ ...transform, ...pose }), mask } : { transform, keyframes, mask };
}

const quarterTurn = (rotation: number) => Math.abs(rotation) % 180 === 90;
/**
 * The shares of the video's width and height a picture takes once it is fitted to it, and then turned a quarter or not:
 * its height runs across the video then. Both shapes are width over height.
 */
const fitted = (picture: number, video: number, turned: boolean) => {
  const across = Math.min(1, picture / video), down = Math.min(1, video / picture);
  return turned ? { across: down / video, down: across * video } : { across, down };
};

/**
 * Whether a camera's framing suits it alone on screen. Drawn smaller, moved to a side further than it reaches past the
 * edges, cut down to half its picture or less, or cut to a shape, it was made to sit over another picture or beside
 * one. `camera` and `video` are their shapes, width over height.
 */
function framedAlone({ transform, keyframes = [], mask }: Framing, camera: number, video: number): boolean {
  if (mask || keyframes.some(k => k.mask)) return false;
  const poses = keyframes.length ? keyframes.map(k => ({ ...transform, ...k.transform })) : [transform];
  return poses.every(pose => {
    const { x, y, scale, rotation, cropLeft, cropRight, cropTop, cropBottom } = Transform.parse(pose ?? {});
    const cropped = camera * Math.max(0.01, 1 - cropLeft - cropRight) / Math.max(0.01, 1 - cropTop - cropBottom);
    const turned = quarterTurn(rotation), drawn = fitted(cropped, video, turned), across = scale * drawn.across, down = scale * drawn.down;
    // The camera's whole picture the same way up, as large as it fits.
    const whole = fitted(turned ? 1 / camera : camera, video, false);
    return Math.max(across, down) > 0.99 && across > whole.across / 2 + 0.01 && down > whole.down / 2 + 0.01 &&
      Math.abs(x) <= Math.max(0, across - whole.across) / 2 + 0.004 && Math.abs(y) <= Math.max(0, down - whole.down) / 2 + 0.004;
  });
}

/**
 * The stretch of a camera's angle clip to show on Program. Cut from the clip itself, it keeps the camera's color,
 * framing, speed and direction. Its sound, the fades and transition at its ends and the way it was laid over another
 * picture stay behind.
 */
function anglePiece(angle: MediaClip, from: number, to: number): MediaClip {
  const piece: MediaClip = { ...structuredClone(trimHead(trimTail(angle, to), from)),
    opacity: 1, volume: 0, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 };
  for (const key of ["volumeKeyframes", "splitEdit", "transitionIn", "pictureLayer", "blendMode"] as const) delete piece[key];
  return piece;
}

/** A camera's framing as its angle has it, without the values that change nothing. */
export type CameraFraming = Omit<Framing, "transform"> & { transform?: Partial<Transform> };

/** Show a camera's whole picture in place of its framing. One filmed on its side or upside down stays turned. */
function showWhole(piece: MediaClip, { transform, keyframes, mask }: Framing, camera: number, video: number): CameraFraming {
  for (const key of ["transform", "keyframes", "mask"] as const) delete piece[key];
  const rotation = keyframes?.[0]?.transform.rotation ?? transform?.rotation ?? 0;
  if (rotation % 90 === 0 && rotation % 360 !== 0) {
    const { across, down } = fitted(camera, video, quarterTurn(rotation));
    piece.transform = Transform.parse({ rotation, scale: 1 / Math.max(across, down) });
  }
  const set = Object.entries(transform ?? {}).filter(([key, value]) => value && !(key === "scale" && value === 1));
  return { ...(set.length && { transform: Object.fromEntries(set) }), ...(keyframes?.length && { keyframes }), ...(mask && { mask }) };
}

export interface SyncSegment {
  /** Source start in this recording (seconds; defaults to 0). */
  sourceIn?: number;
  /** Source end in this recording (seconds; defaults to duration). */
  sourceOut?: number;
  /**
   * Reference-clock offset (seconds): `refTime = offset + sourceTime / speed`.
   * Matches `audio_sync`'s `secondaryStartRelativeToReference` (and drift `offsetAtStart`).
   */
  offset: number;
  /** Clock-drift compensation speed (default 1, e.g. `audio_sync`'s `secondarySpeed`). */
  speed?: number;
}

export interface MulticamCameraInput {
  mediaId: string;
  duration: number;
  /** Display name for the angle track (e.g. "Wide", "Host", or file name). */
  name?: string;
  /** Reference-clock offset in seconds (negative = started earlier). Ignored when `segments` is supplied. */
  offset?: number;
  /** Optional clock-drift compensation speed (default 1). Ignored when `segments` is supplied. */
  speed?: number;
  /** Optional multi-part synced placements (for `audio_sync` step fits). */
  segments?: SyncSegment[];
  /** Place this camera's own audio on a dedicated audible audio track (default false when separate audio exists). */
  audible?: boolean;
  /** Linear gain when `audible` is true (default 1). */
  volume?: number;
  audioTrack?: AudioTrackSelection;
  /** Whether this camera asset carries audio (default true). */
  hasAudio?: boolean;
}

export interface MulticamAudioInput {
  mediaId: string;
  duration: number;
  /** Display name for the audio track (e.g. "Host mic", "Guest mic", "Master mix"). */
  name?: string;
  /** Reference-clock offset in seconds (negative = started earlier). */
  offset?: number;
  /** Optional clock-drift compensation speed (default 1). */
  speed?: number;
  /** Optional multi-part synced placements (for `audio_sync` step fits). */
  segments?: SyncSegment[];
  /** Include in the audible mix (default true; false keeps it synced on a muted track). */
  audible?: boolean;
  /** Linear gain (default 1). */
  volume?: number;
  audioTrack?: AudioTrackSelection;
}

export interface MulticamBuildOptions {
  /** Camera `mediaId` placed initially on Program (`v1`). Defaults to the first camera. */
  initialCameraId?: string;
  /** Timeline name (default "Main"). */
  name?: string;
  /**
   * How timeline 0 is anchored relative to the reference clock:
   * - `"reference"` (default): timeline 0 = reference 0; footage before ref 0 is trimmed cleanly.
   * - `"overlap"`: trims head/tail to the common overlap where all cameras and audible audio roll together.
   * - `"earliest"`: timeline 0 = earliest start across all synced layers (keeps full head/tail of every recording).
   */
  align?: "reference" | "overlap" | "earliest";
  /** Optional reference-clock keep ranges to assemble instead of the full recordings. */
  keep?: Array<{ start: number; end: number; label?: string }>;
  /** Optional audio fade in/out in seconds on assembled keep-range audio clips. */
  crossfade?: number;
}

export interface LayerCoverage {
  mediaId: string;
  trackId: string;
  name: string;
  clips: number;
  /** Timeline intervals covered by this layer. */
  ranges: TimeRange[];
  coveredSeconds: number;
  audible: boolean;
  speed?: number;
}

export interface MulticamBuildResult {
  timeline: Timeline;
  programTrackId: string;
  initialCameraId: string;
  align: "reference" | "overlap" | "earliest";
  /** Reference-clock second that lands at timeline 0 (when `keep` is not given). */
  origin: number;
  duration: number;
  cameras: LayerCoverage[];
  audio: LayerCoverage[];
}

interface NormalizedPiece {
  sourceIn: number;
  sourceOut: number;
  /** Start and end on the reference clock. */
  refStart: number;
  refEnd: number;
  offset: number;
  speed: number;
}

function normalizeSegments(duration: number, offset = 0, speed = 1, segments?: SyncSegment[]): NormalizedPiece[] {
  if (!(duration > 0) || !Number.isFinite(duration)) throw new Error("Each synced recording must have a positive duration.");
  const raw: SyncSegment[] = segments?.length ? segments : [{ sourceIn: 0, sourceOut: duration, offset, speed }];
  const pieces: NormalizedPiece[] = [];
  for (const seg of raw) {
    const s = seg.speed ?? 1;
    if (!(s > 0) || !Number.isFinite(s)) throw new Error(`Invalid playback speed ${s}.`);
    if (!Number.isFinite(seg.offset)) throw new Error(`Invalid sync offset ${seg.offset}.`);
    const sIn = Math.max(0, Math.min(duration, seg.sourceIn ?? 0));
    const sOut = Math.max(0, Math.min(duration, seg.sourceOut ?? duration));
    if (sOut <= sIn + EPS) continue;
    let refStart = seg.offset + sIn / s;
    const refEnd = seg.offset + sOut / s;
    let adjIn = sIn;
    // Clamp step-fit transitions so consecutive pieces never overlap on the same track.
    const prev = pieces.at(-1);
    if (prev && refStart < prev.refEnd) {
      const shift = prev.refEnd - refStart;
      refStart = prev.refEnd;
      adjIn = sIn + shift * s;
      if (sOut <= adjIn + EPS) continue;
    }
    pieces.push({ sourceIn: adjIn, sourceOut: sOut, refStart, refEnd, offset: seg.offset, speed: s });
  }
  return pieces;
}

function placePieces(
  mediaId: string,
  pieces: readonly NormalizedPiece[],
  windows: ReadonlyArray<{ start: number; end: number; label?: string }>,
  extra: { volume: number; crossfade?: number; audioTrack?: AudioTrackSelection; label?: string },
): MediaClip[] {
  const clips: MediaClip[] = [];
  const xf = extra.crossfade ?? 0;
  let cursor = 0;
  for (const win of windows) {
    const len = win.end - win.start;
    if (len <= EPS) continue;
    for (const p of pieces) {
      const lo = Math.max(win.start, p.refStart);
      const hi = Math.min(win.end, p.refEnd);
      if (hi - lo <= EPS) continue;
      const sourceIn = p.sourceIn + (lo - p.refStart) * p.speed;
      const sourceOut = p.sourceIn + (hi - p.refStart) * p.speed;
      if (sourceOut - sourceIn <= EPS) continue;
      const timelineIn = cursor + (lo - win.start);
      const dur = (sourceOut - sourceIn) / p.speed;
      const fade = extra.volume > 0 && xf > 0 ? Math.min(xf, dur / 2) : 0;
      clips.push(makeMediaClip(mediaId, sourceIn, sourceOut, timelineIn, {
        speed: p.speed,
        volume: extra.volume,
        audioFadeIn: fade,
        audioFadeOut: fade,
        ...(extra.audioTrack !== undefined && { audioTrack: extra.audioTrack }),
        ...((win.label ?? extra.label) && { label: win.label ?? extra.label }),
      }));
    }
    cursor += len;
  }
  return clips;
}

function summarizeCoverage(mediaId: string, trackId: string, name: string, clips: readonly MediaClip[], audible: boolean): LayerCoverage {
  const ranges: TimeRange[] = [];
  let coveredSeconds = 0;
  for (const c of clips) {
    const start = round3(c.timelineIn);
    const end = round3(clipEnd(c));
    coveredSeconds += clipEnd(c) - c.timelineIn;
    const prev = ranges.at(-1);
    if (prev && Math.abs(prev.end - start) <= MEET) prev.end = end;
    else ranges.push({ start, end });
  }
  const speed = clips[0]?.speed !== undefined && Math.abs(clips[0].speed - 1) > 1e-6 ? clips[0].speed : undefined;
  return { mediaId, trackId, name, clips: clips.length, ranges, coveredSeconds: round3(coveredSeconds), audible, ...(speed !== undefined && { speed }) };
}

/**
 * Build a synced multi-camera & multi-audio timeline.
 * Video cameras go on hidden synced angle tracks (`mc_1`, `mc_2`, ...) with `v1` ("Program")
 * showing `initialCameraId`; audible sources (separate audio layers and/or explicitly audible
 * cameras) go on dedicated audio tracks (`a1`, `a2`, ...) so switching angles never breaks audio.
 */
export function buildMulticamTimeline(
  projectId: string,
  cameras: readonly MulticamCameraInput[],
  audio: readonly MulticamAudioInput[] = [],
  opts: MulticamBuildOptions = {},
): MulticamBuildResult {
  if (!cameras.length) throw new Error("Provide at least one camera video recording.");
  if (cameras.length + audio.length < 2) throw new Error("Provide at least two recordings to sync (cameras and/or separate audio layers).");
  const seenCam = new Set<string>();
  for (const c of cameras) {
    if (seenCam.has(c.mediaId)) throw new Error(`Camera ${c.mediaId} is listed more than once.`);
    seenCam.add(c.mediaId);
  }
  const seenAudio = new Set<string>();
  for (const a of audio) {
    if (seenAudio.has(a.mediaId)) throw new Error(`Audio layer ${a.mediaId} is listed more than once.`);
    seenAudio.add(a.mediaId);
  }

  const initialCameraId = opts.initialCameraId ?? cameras[0]!.mediaId;
  if (!cameras.some(c => c.mediaId === initialCameraId)) {
    throw new Error(`initialCameraId ${initialCameraId} must be one of the cameras.`);
  }

  const cameraPieces = cameras.map(c => ({ input: c, pieces: normalizeSegments(c.duration, c.offset, c.speed, c.segments) }));
  const audioPieces = audio.map(a => ({ input: a, pieces: normalizeSegments(a.duration, a.offset, a.speed, a.segments) }));

  // Decide which audio sources are audible:
  // - Separate audio layers default to audible unless explicitly muted (`audible: false`).
  // - Cameras default to muted scratch audio (`audible: false`), EXCEPT when there are no audible
  //   separate audio layers and no camera explicitly set `audible: true`: then the first camera
  //   carrying audio defaults to audible so the synced edit isn't accidentally silent.
  const hasExplicitAudibleAudio = audio.some(a => a.audible !== false);
  const hasExplicitAudibleCamera = cameras.some(c => c.audible === true);
  const fallbackAudibleCamId = !hasExplicitAudibleAudio && !hasExplicitAudibleCamera
    ? cameras.find(c => c.hasAudio !== false && c.audible !== false)?.mediaId
    : undefined;
  const cameraAudible = (c: MulticamCameraInput) => c.audible === true || c.mediaId === fallbackAudibleCamId;

  const align = opts.align ?? "reference";
  let windows: Array<{ start: number; end: number; label?: string }>;
  let origin = 0;

  if (opts.keep?.length) {
    for (const [i, k] of opts.keep.entries()) {
      if (!(k.end > k.start)) throw new Error(`keep[${i}]: end (${k.end}) must be greater than start (${k.start}).`);
    }
    windows = opts.keep;
    origin = opts.keep[0]!.start;
  } else {
    const allSpans = [
      ...cameraPieces.filter(x => x.pieces.length).map(x => ({ start: x.pieces[0]!.refStart, end: x.pieces.at(-1)!.refEnd, required: true })),
      ...audioPieces.filter(x => x.pieces.length).map(x => ({ start: x.pieces[0]!.refStart, end: x.pieces.at(-1)!.refEnd, required: x.input.audible !== false })),
    ];
    if (!allSpans.length) throw new Error("None of the synced recordings have positive duration.");
    const earliest = Math.min(...allSpans.map(s => s.start));
    const latest = Math.max(...allSpans.map(s => s.end));
    if (align === "earliest") {
      origin = earliest;
      windows = [{ start: earliest, end: latest }];
    } else if (align === "overlap") {
      const required = allSpans.filter(s => s.required);
      const start = Math.max(...required.map(s => s.start));
      const end = Math.min(...required.map(s => s.end));
      if (!(end > start + EPS)) {
        throw new Error("The synced cameras and audible audio tracks have no common overlap window. Use align 'reference' or 'earliest' instead.");
      }
      origin = start;
      windows = [{ start, end }];
    } else {
      // "reference": timeline 0 is reference source 0.
      origin = 0;
      if (!(latest > EPS)) throw new Error("All synced recordings end before reference 0. Use align 'earliest' instead.");
      windows = [{ start: 0, end: latest }];
    }
  }

  const tracks: Track[] = [];
  const program = makeTrack("video", "Program", "v1");
  const initialCam = cameraPieces.find(c => c.input.mediaId === initialCameraId)!;
  program.clips = placePieces(initialCam.input.mediaId, initialCam.pieces, windows, {
    volume: 0,
    label: initialCam.input.name,
  });
  tracks.push(program);

  const cameraCoverage: LayerCoverage[] = [];
  for (const [i, { input, pieces }] of cameraPieces.entries()) {
    const trackId = `mc_${i + 1}`;
    const label = input.name?.trim() || `Camera ${i + 1}`;
    const track: Track = {
      ...makeTrack("video", `Angle ${i + 1}: ${label}`, trackId),
      hidden: true,
      muted: true,
      clips: placePieces(input.mediaId, pieces, windows, { volume: 0, label }),
    };
    tracks.push(track);
    cameraCoverage.push(summarizeCoverage(input.mediaId, trackId, label, track.clips as MediaClip[], cameraAudible(input)));
  }

  const audioCoverage: LayerCoverage[] = [];
  let audioIndex = 1;
  // Separate audio layers first (in the order supplied).
  for (const { input, pieces } of audioPieces) {
    const isAudible = input.audible !== false;
    const trackId = `a${audioIndex++}`;
    const label = input.name?.trim() || `Audio ${audioIndex - 1}`;
    const track: Track = {
      ...makeTrack("audio", label, trackId),
      muted: !isAudible,
      clips: placePieces(input.mediaId, pieces, windows, {
        volume: input.volume ?? 1,
        crossfade: opts.crossfade,
        audioTrack: input.audioTrack,
        label,
      }),
    };
    tracks.push(track);
    audioCoverage.push(summarizeCoverage(input.mediaId, trackId, label, track.clips as MediaClip[], isAudible));
  }
  // Explicitly audible cameras (or the fallback audible camera) also get a dedicated audio track
  // so camera switches on `v1` never interrupt or silence dialogue.
  for (const { input, pieces } of cameraPieces) {
    if (!cameraAudible(input)) continue;
    // Skip if this exact mediaId was already placed as an audio layer above.
    if (seenAudio.has(input.mediaId)) continue;
    const trackId = `a${audioIndex++}`;
    const label = `${input.name?.trim() || input.mediaId} audio`;
    const track: Track = {
      ...makeTrack("audio", label, trackId),
      muted: false,
      clips: placePieces(input.mediaId, pieces, windows, {
        volume: input.volume ?? 1,
        crossfade: opts.crossfade,
        audioTrack: input.audioTrack,
        label,
      }),
    };
    tracks.push(track);
    audioCoverage.push(summarizeCoverage(input.mediaId, trackId, label, track.clips as MediaClip[], true));
  }

  // Always include at least one audio track (`a1`) to match Scarlet's standard timeline shape.
  if (audioIndex === 1) tracks.push(makeTrack("audio", "A1", "a1"));

  const timeline = TimelineSchema.parse({
    version: "draft",
    parent: null,
    projectId,
    name: opts.name ?? "Main",
    tracks,
    markers: [],
  });

  return {
    timeline,
    programTrackId: program.id,
    initialCameraId,
    align,
    origin: round3(origin),
    duration: round3(timelineDuration(timeline)),
    cameras: cameraCoverage,
    audio: audioCoverage,
  };
}

// ---------------------------------------------------------------------------
// Sync-preserving camera switching
// ---------------------------------------------------------------------------

export interface CameraSwitchInput {
  from: number;
  to: number;
  mediaId: string;
  label?: string;
}

export interface SwitchCameraOptions {
  /** Video track to switch angles on. Defaults to the first visible video track. */
  programTrackId?: string;
  /** The video's size, to tell a camera framed for the whole of it from one framed for a part. */
  canvas?: { width: number; height: number };
  /** The stretches the request may change. An edge asked for inside them stays there. Absent: the whole video. */
  within?: readonly TimeRange[];
}

export interface SnappedEdge {
  index: number;
  side: "from" | "to";
  asked: number;
  placed: number;
}

export interface SwitchCameraResult {
  ops: TimelineOp[];
  report: {
    programTrackId: string;
    switchesApplied: number;
    clipsAdded: number;
    camerasUsed: string[];
    snapped: SnappedEdge[];
    detachedAudio: string[];
    hiddenAngleTracks: string[];
    /** Cameras whose framing on their angle was made to sit over another picture or beside one, and the new clips on Program without it. */
    framingLeftOff?: Array<{ mediaId: string; clipIds: string[]; framing: CameraFraming }>;
    /** Cameras whose nearest clip on Program had color their angle doesn't, and the new clips there without it. */
    colorLeftOff?: Array<{ mediaId: string; clipIds: string[]; effects: Array<Pick<Effect, "type" | "params">> }>;
  };
}

/**
 * Find the synced angle source clips for `mediaId` on `timeline`.
 * Prefers hidden video angle tracks (`mc_*`), then falls back to other video tracks,
 * and finally the program track itself (if the camera is only on `v1`).
 */
export function findAngleSourceTrack(timeline: Timeline, mediaId: string, programTrackId: string): Track | undefined {
  const hidden = timeline.tracks.find(t => t.kind === "video" && t.hidden && t.clips.some(c => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId));
  if (hidden) return hidden;
  const other = timeline.tracks.find(t => t.kind === "video" && t.id !== programTrackId && t.clips.some(c => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId));
  if (other) return other;
  return timeline.tracks.find(t => t.id === programTrackId && t.clips.some(c => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId));
}

/**
 * Compute the timeline ops to switch the visible camera angle on the Program track
 * across one or more non-overlapping `[from, to]` intervals.
 *
 * Guarantees:
 * - Audio tracks, captions, and overlays above Program are untouched.
 * - If Program clips currently play their own audio (e.g. a manually stacked timeline),
 *   their audio is first detached onto a dedicated dialogue track and muted on Program so
 *   switching angles never drops audio or introduces doubled sound.
 * - Synced angle clips are sliced directly from each camera's reference track at the exact
 *   timeline positions, preserving the camera's look, drift-compensated speeds and every dialogue
 *   cut (`rippleDelete`).
 * - Refuses switches where the chosen camera has no synced footage covering `[from, to]`,
 *   reporting that camera's available timeline coverage instead of leaving black gaps. One up to
 *   a frame short is fitted, so no frame its footage can fill is left without a picture.
 * - Names each camera shown without the framing its angle has, or without the color its clip on Program had.
 */
export function switchCameraOps(
  timeline: Timeline,
  media: readonly Pick<MediaAsset, "id" | "kind" | "name" | "hasAudio" | "duration" | "width" | "height">[],
  fps: number,
  switches: readonly CameraSwitchInput[],
  opts: SwitchCameraOptions = {},
): SwitchCameraResult {
  if (!switches.length) throw new Error("Provide at least one camera switch range.");
  const program = opts.programTrackId
    ? timeline.tracks.find(t => t.id === opts.programTrackId && t.kind === "video")
    : timeline.tracks.find(t => t.kind === "video" && !t.hidden) ?? timeline.tracks.find(t => t.kind === "video");
  if (!program) {
    throw new Error(opts.programTrackId ? `Video track ${opts.programTrackId} not found.` : "This timeline has no video track to switch cameras on.");
  }

  const assets = new Map(media.map(m => [m.id, m]));
  const totalDur = timelineDuration(timeline);

  // Collect existing clip edges on Program and synced angle tracks so switch points within half a frame
  // of a dialogue cut snap cleanly to that exact cut instead of creating a sub-frame sliver.
  const existingEdges: number[] = [];
  for (const t of timeline.tracks) {
    if (t.kind !== "video") continue;
    for (const c of t.clips) {
      if (c.kind === "media" && c.enabled !== false) existingEdges.push(c.timelineIn, clipEnd(c));
    }
  }
  const halfFrame = 0.5 / Math.max(1, fps);
  // One a few frames from where the picture changes, on Program or in a chosen camera, left those frames as a flash
  // between the two. It goes onto that change too, unless the switch itself lasts only a few frames.
  const flash = cutSliverLimit(fps);
  const brief = switches.filter(sw => sw.to - sw.from <= 3 * flash);
  const changesIn = (clips: readonly Clip[], ends: boolean) => {
    const shown = clips.filter(c => c.kind !== "caption" && c.enabled !== false).sort((a, b) => a.timelineIn - b.timelineIn);
    return shown.flatMap((c, i) => {
      const next = shown[i + 1];
      if (next && Math.abs(next.timelineIn - clipEnd(c)) <= MEET) return goesOn(c, next) ? [] : [next.timelineIn];
      return ends ? [clipEnd(c), ...(next ? [next.timelineIn] : [])] : [];
    }).concat(ends && shown[0] ? [shown[0].timelineIn] : []);
  };
  const inReach = (t: number) => !brief.some(sw => t >= sw.from - flash && t <= sw.to + flash);
  const onProgram = changesIn(program.clips, true).filter(inReach);
  const ofCamera = new Map([...new Set(switches.map(sw => sw.mediaId))].map(id => [id,
    changesIn(findAngleSourceTrack(timeline, id, program.id)?.clips.filter(c => c.kind === "media" && c.mediaId === id) ?? [], false).filter(inReach)]));
  // They are a flash only if the picture that shows over them once the switches are in, the camera switched to there or
  // else Program, changes there itself. A change under a switch is gone with it, so moving a switch by a frame leaves none.
  const leftOver = (change: number, t: number) => {
    const middle = (change + t) / 2, over = switches.find(sw => sw.from < middle && middle < sw.to);
    return (over ? ofCamera.get(over.mediaId)! : onProgram).find(c => Math.abs(c - change) <= MEET);
  };
  const snapEdge = (t: number, inward: 1 | -1) => {
    let nearest = Infinity;
    for (const edge of existingEdges) if (Math.abs(edge - t) < Math.abs(nearest - t)) nearest = edge;
    // The stretch it was asked for in, whose times the request gives to the hundredth. The engine refuses a switch that
    // takes more than half a millisecond from outside it.
    const stretch = opts.within?.find(r => t >= r.start - 0.0051 && t <= r.end + 0.0051);
    const allowed = (edge: number) => !stretch || (edge >= stretch.start - 5e-4 && edge <= stretch.end + 5e-4);
    const change = leftOver(nearest, t);
    if (change !== undefined && Math.abs(change - t) <= flash && allowed(change)) return change;
    // Words, and a cut beside the marked stretch, can sit between two frames: the frame or cut nearest is then outside it.
    const frame = snapToFrame(t, fps), placed = Math.abs(nearest - t) <= halfFrame + 1e-6 ? nearest : frame;
    return [placed, frame, snapToFrame(frame + inward / fps, fps)].find(allowed) ?? placed;
  };

  // Validate and snap switch ranges.
  const normalized = switches.map((sw, index) => {
    const asset = assets.get(sw.mediaId);
    if (!asset) throw new Error(`switches[${index}]: media ${sw.mediaId} is not in this project.`);
    if (asset.kind !== "video") throw new Error(`switches[${index}]: ${sw.mediaId} is ${asset.kind}; choose a video camera angle.`);
    if (!(sw.to > sw.from)) throw new Error(`switches[${index}]: to (${sw.to}) must be greater than from (${sw.from}).`);
    if (sw.from < -EPS || sw.to > totalDur + halfFrame + EPS) {
      throw new Error(`switches[${index}]: range ${sw.from.toFixed(2)}–${sw.to.toFixed(2)} s falls outside timeline duration ${totalDur.toFixed(2)} s.`);
    }
    const from = Math.max(0, Math.min(totalDur, snapEdge(sw.from, 1)));
    const to = Math.max(0, Math.min(totalDur, snapEdge(sw.to, -1)));
    if (!(to > from + EPS)) throw new Error(`switches[${index}]: snapped range [${from.toFixed(3)}, ${to.toFixed(3)}] is empty.`);
    return { index, from, to, mediaId: sw.mediaId, label: sw.label };
  });

  const sorted = [...normalized].sort((a, b) => a.from - b.from || a.to - b.to);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!, cur = sorted[i]!;
    // Two asked a few frames apart meet: a snapped edge goes no further than the other switch.
    const end = switches[prev.index]!.to;
    if (cur.from < prev.to && end <= switches[cur.index]!.from + EPS) prev.to = cur.from = Math.min(prev.to, Math.max(cur.from, snapToFrame(end, fps)));
    if (cur.from < prev.to - EPS) {
      throw new Error(`switches[${prev.index}] (${prev.from.toFixed(2)}–${prev.to.toFixed(2)} s) overlaps switches[${cur.index}] (${cur.from.toFixed(2)}–${cur.to.toFixed(2)} s). Provide non-overlapping switch ranges.`);
    }
  }

  // Resolve source tracks for every requested camera BEFORE mutating `program`, and snapshot
  // any manually-stacked camera tracks into hidden reference tracks so switching is non-destructive.
  const ops: TimelineOp[] = [];
  const usedIds = new Set(timeline.tracks.flatMap(t => t.clips.map(c => c.id)));
  const usedTrackIds = new Set(timeline.tracks.map(t => t.id));
  const nextClipId = (prefix: string) => {
    const id = uniqueId(prefix, usedIds);
    usedIds.add(id);
    return id;
  };
  const nextTrackId = (prefix: string) => {
    const id = uniqueId(prefix, usedTrackIds);
    usedTrackIds.add(id);
    return id;
  };

  const sourceClipsByMedia = new Map<string, MediaClip[]>();
  const hiddenAngleTracks: string[] = [];
  const angleClips = new Map<string, Set<string>>();

  for (const mediaId of new Set(sorted.map(s => s.mediaId))) {
    const srcTrack = findAngleSourceTrack(timeline, mediaId, program.id);
    if (!srcTrack) {
      throw new Error(`Camera ${mediaId} has no synced clips on this timeline. Sync cameras first with timeline_sync_multicam.`);
    }
    const clips = srcTrack.clips
      .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId)
      .sort((a, b) => a.timelineIn - b.timelineIn);
    sourceClipsByMedia.set(mediaId, clips);
    // If the user stacked visible camera tracks manually above Program, hide those tracks
    // once switched onto Program so they don't cover Program or decode twice.
    if (srcTrack.id !== program.id && !srcTrack.hidden) {
      const ids = angleClips.get(srcTrack.id) ?? new Set<string>();
      for (const clip of clips) ids.add(clip.id);
      angleClips.set(srcTrack.id, ids);
    }
  }

  // If Program contains camera footage whose mediaId does not yet have a hidden reference track,
  // snapshot each such camera into a hidden reference track so re-switching back is always possible.
  const programMediaIds = new Set(
    program.clips
      .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false)
      .map(c => c.mediaId),
  );
  for (const mediaId of programMediaIds) {
    const hasRef = timeline.tracks.some(t => t.kind === "video" && t.id !== program.id && t.clips.some(c => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId));
    if (hasRef) continue;
    const baseClips = program.clips
      .filter((c): c is MediaClip => c.kind === "media" && c.enabled !== false && c.mediaId === mediaId)
      .map(c => ({ ...structuredClone(c), id: nextClipId(`${c.id}_ref`), volume: 0, audioFadeIn: 0, audioFadeOut: 0, transitionIn: undefined }));
    if (!baseClips.length) continue;
    const refTrackId = nextTrackId("mc_ref");
    const assetName = assets.get(mediaId)?.name ?? mediaId;
    ops.push({
      op: "addTrack",
      track: { ...makeTrack("video", `Angle: ${assetName}`, refTrackId), hidden: true, muted: true, clips: baseClips },
    });
  }

  // Detach any audible sound on Program (or on visible angle tracks being hidden) onto a dedicated
  // dialogue audio track before modifying Program so switching picture never silences audio.
  const detachedAudio: string[] = [];
  const detachFromTracks = [program, ...timeline.tracks.filter(t => angleClips.has(t.id))];
  const placedAudio = new Map<string, TimeRange[]>();
  const addedAudioTracks = new Set<string>();
  const audioTrackFor = (srcTrack: Track, start: number, end: number) => {
    for (let id = `${srcTrack.id}_dialogue`; ; id += "_") {
      const found = timeline.tracks.find(t => t.id === id);
      if (found && (found.kind !== "audio" || found.muted || found.effects?.some(e => e.enabled !== false))) continue;
      const busy = [...(found?.clips ?? []).map(c => ({ start: c.timelineIn, end: clipEnd(c) })), ...(placedAudio.get(id) ?? [])];
      if (busy.some(b => b.start < end - EPS && b.end > start + EPS)) continue;
      if (!found && !addedAudioTracks.has(id)) {
        addedAudioTracks.add(id);
        usedTrackIds.add(id);
        ops.push({ op: "addTrack", track: makeTrack("audio", `${srcTrack.name} dialogue`, id) });
      }
      placedAudio.set(id, [...(placedAudio.get(id) ?? []), { start, end }]);
      return id;
    }
  };
  for (const tr of detachFromTracks) {
    for (const c of tr.clips) {
      if (c.kind !== "media" || !plays(tr, c) || (tr !== program && !angleClips.get(tr.id)!.has(c.id))) continue;
      const asset = assets.get(c.mediaId);
      if (asset && !carriesAudio(asset)) continue;
      const trackId = audioTrackFor(tr, c.timelineIn, clipEnd(c));
      const audioClipId = nextClipId(`${c.id}_audio`);
      ops.push(
        { op: "addClip", trackId, clip: detachedAudioClip(c, audioClipId, {}, tr.effects) },
        { op: "updateClip", clipId: c.id, patch: { volume: 0 } },
      );
      detachedAudio.push(c.id);
    }
  }

  for (const [trackId, ids] of angleClips) {
    const track = timeline.tracks.find(t => t.id === trackId)!;
    if (track.clips.every(c => ids.has(c.id))) {
      ops.push({ op: "updateTrack", trackId, patch: { hidden: true, muted: true } });
      hiddenAngleTracks.push(trackId);
    } else {
      // Move just the chosen angles to a reference track. Other pictures and sound stay on their original layer.
      const reference = nextTrackId("mc_ref");
      ops.push({ op: "addTrack", track: { ...track, id: reference, name: `Angle: ${track.name}`, hidden: true, muted: true, clips: [] } });
      for (const c of track.clips) if (ids.has(c.id)) ops.push({ op: "moveClip", clipId: c.id, trackId: reference, timelineIn: c.timelineIn });
      hiddenAngleTracks.push(reference);
    }
  }

  // Validate coverage for every switch and slice the exact synced clips from each camera's track.
  const frameTolerance = 1 / Math.max(1, fps) + 1e-4;
  const newClipsPerSwitch: Array<{ sw: (typeof sorted)[number]; clips: MediaClip[] }> = [];
  const framingOff = new Map<string, CameraFraming>();
  const video = opts.canvas ? opts.canvas.width / opts.canvas.height : 16 / 9;
  for (const sw of sorted) {
    const srcClips = sourceClipsByMedia.get(sw.mediaId)!;
    const { width, height, duration: recorded = Infinity } = assets.get(sw.mediaId)!;
    const camera = width && height ? width / height : video;
    const sliced: MediaClip[] = [];
    for (const c of srcClips) {
      const cStart = c.timelineIn;
      const cEnd = clipEnd(c);
      if (cEnd <= sw.from + EPS || cStart >= sw.to - EPS) continue;
      const lo = Math.max(sw.from, cStart);
      const hi = Math.min(sw.to, cEnd);
      if (hi - lo <= EPS) continue;
      const piece = { ...anglePiece(c, lo, hi), id: nextClipId(newId("clip")), ...(sw.label && { label: sw.label }) };
      const framing = framingOver(piece);
      if (!framedAlone(framing, camera, video)) framingOff.set(piece.id, showWhole(piece, framing, camera, video));
      sliced.push(piece);
    }
    // Verify the chosen camera covers the entire requested switch range (within one frame).
    const covered: TimeRange[] = [];
    for (const c of sliced) {
      const prev = covered.at(-1);
      if (prev && c.timelineIn <= prev.end + MEET) prev.end = Math.max(prev.end, clipEnd(c));
      else covered.push({ start: c.timelineIn, end: clipEnd(c) });
    }
    const gaps: TimeRange[] = [];
    let cursor = sw.from;
    for (const r of covered) {
      if (r.start > cursor + frameTolerance) gaps.push({ start: round3(cursor), end: round3(r.start) });
      cursor = Math.max(cursor, r.end);
    }
    if (sw.to > cursor + frameTolerance || !covered.length) gaps.push({ start: round3(cursor), end: round3(sw.to) });
    if (gaps.length) {
      const avail = srcClips.map(c => `${c.timelineIn.toFixed(2)}–${clipEnd(c).toFixed(2)} s`).join(", ");
      const missing = gaps.map(g => `${g.start.toFixed(2)}–${g.end.toFixed(2)} s`).join(", ");
      throw new Error(`switches[${sw.index}]: camera ${sw.mediaId} has no synced footage for ${missing} (available on this timeline: ${avail || "none"}). Choose an angle that covers that stretch.`);
    }
    // The camera can still start late, stop early or step between its synced parts by up to a frame, and that frame would
    // be black. A shot from before the switch point stays up until the camera starts, or one from after it is back once the
    // camera stops. With no such shot, as at a cut or an end of the video, one frame of another would flash there, so the
    // camera's own footage fills it, up to a frame out of step.
    const staysUp = (at: number, from: number, to: number) =>
      program.clips.some(c => c.enabled !== false && c.timelineIn < from + EPS && clipEnd(c) > to - EPS) &&
      !sorted.some(other => other !== sw && [other.from, other.to].some(edge => Math.abs(edge - at) <= frameTolerance));
    const first = sliced[0]!, last = sliced.at(-1)!;
    if (first.timelineIn > sw.from + EPS) {
      if (staysUp(sw.from, sw.from - frameTolerance, first.timelineIn)) sw.from = first.timelineIn;
      else first.timelineIn = sw.from;
    }
    sliced.forEach((piece, i) => {
      const hole = (sliced[i + 1]?.timelineIn ?? sw.to) - clipEnd(piece);
      if (hole > EPS && !piece.speedKeyframes?.length) piece.sourceOut += Math.max(0, Math.min(recorded - piece.sourceOut, hole * piece.speed));
    });
    const early = sw.to - clipEnd(last);
    if (early > EPS && staysUp(sw.to, clipEnd(last), sw.to + frameTolerance)) sw.to = clipEnd(last);
    else if (early > EPS && !last.speedKeyframes?.length) last.sourceIn = Math.max(0, last.sourceIn - early * last.speed);
    newClipsPerSwitch.push({ sw, clips: sliced });
  }

  // Work out the exact Program track edits against the state after audio detachment.
  const afterDetach = ops.length ? applyOps(timeline, ops) : timeline;
  const programAfter = afterDetach.tracks.find(t => t.id === program.id)!;

  // Apply each switch interval to Program clips cleanly, preserving untouched parts outside switch ranges.
  let workingClips = programAfter.clips.map(c => structuredClone(c));
  const touchedOriginalIds = new Set<string>();
  const originalById = new Map(programAfter.clips.map(c => [c.id, c]));

  for (const { sw, clips: incoming } of newClipsPerSwitch) {
    const nextClips: typeof workingClips = [];
    for (const clip of workingClips) {
      const cStart = clip.timelineIn;
      const cEnd = clipEnd(clip);
      if (cEnd <= sw.from + EPS || cStart >= sw.to - EPS) {
        nextClips.push(clip);
        continue;
      }
      const headGoes = cStart >= sw.from - EPS, tailGoes = cEnd <= sw.to + EPS;
      // A fade stays where it is in the video, on the shot that now starts or ends there.
      if (clip.kind === "media") for (const piece of incoming) {
        const length = clipEnd(piece) - piece.timelineIn;
        if (headGoes && Math.abs(piece.timelineIn - cStart) <= frameTolerance) piece.videoFadeIn = Math.min(clip.videoFadeIn, length);
        if (tailGoes && Math.abs(clipEnd(piece) - cEnd) <= frameTolerance) piece.videoFadeOut = Math.min(clip.videoFadeOut, length);
      }
      if (headGoes && tailGoes) {
        touchedOriginalIds.add(clip.id);
      } else if (cStart < sw.from - EPS && cEnd > sw.to + EPS) {
        touchedOriginalIds.add(clip.id);
        const [left, midAndRight] = splitClip(clip, sw.from, nextClipId(`${clip.id}_r`));
        const [, right] = splitClip(midAndRight, sw.to, nextClipId(`${clip.id}_t`));
        nextClips.push(left, right);
      } else if (cStart < sw.from - EPS) {
        // Cut here too as a split is, so no fade or transition of its own plays at the new join.
        touchedOriginalIds.add(clip.id);
        nextClips.push(splitClip(clip, sw.from, clip.id)[0]);
      } else {
        touchedOriginalIds.add(clip.id);
        nextClips.push(splitClip(clip, sw.to, clip.id)[1]);
      }
    }
    nextClips.push(...incoming);
    nextClips.sort((a, b) => a.timelineIn - b.timelineIn);
    workingClips = nextClips;
  }

  // Coalesce adjacent seamless pieces of the same camera on Program when the two play the same way,
  // so re-switching back to an adjacent camera leaves one clean continuous clip. Only a piece this switch
  // made or trimmed joins its neighbour: two clips it left alone stay two, however alike.
  const reworked = (clip: (typeof workingClips)[number]) => touchedOriginalIds.has(clip.id) || !originalById.has(clip.id);
  const coalesced: typeof workingClips = [];
  for (const clip of workingClips) {
    const prev = coalesced.at(-1);
    if (
      prev && prev.kind === "media" && clip.kind === "media" &&
      (reworked(prev) || reworked(clip)) &&
      Math.abs((prev.speed ?? 1) - (clip.speed ?? 1)) < 1e-9 &&
      Math.abs(clipEnd(prev) - clip.timelineIn) <= MEET &&
      Math.abs(prev.sourceOut - clip.sourceIn) <= MEET * (prev.speed ?? 1) &&
      !clip.transitionIn &&
      !prev.videoFadeOut && !clip.videoFadeIn &&
      playsStraight(prev) && playsStraight(clip) &&
      sameJson(look(prev), look(clip))
    ) {
      touchedOriginalIds.add(prev.id);
      touchedOriginalIds.add(clip.id);
      coalesced[coalesced.length - 1] = { ...prev, sourceOut: clip.sourceOut, videoFadeOut: clip.videoFadeOut };
    } else {
      coalesced.push(clip);
    }
  }

  // Emit minimal TimelineOps for Program track differences: remove replaced/split originals, add new/modified pieces.
  const survivingById = new Map(coalesced.map(c => [c.id, c]));
  for (const orig of programAfter.clips) {
    if (!survivingById.has(orig.id)) {
      ops.push({ op: "removeClip", clipId: orig.id });
    } else if (touchedOriginalIds.has(orig.id)) {
      const updated = survivingById.get(orig.id)!;
      if (JSON.stringify(updated) !== JSON.stringify(orig)) {
        const { id: _id, kind: _kind, ...patch } = updated;
        ops.push({ op: "updateClip", clipId: orig.id, patch: { ...patch, ...(orig.kind === "media" && orig.transitionIn && updated.kind === "media" && !updated.transitionIn ? { transitionIn: null } : {}) } });
      }
    }
  }
  let clipsAdded = 0;
  for (const clip of coalesced) {
    if (!originalById.has(clip.id)) {
      ops.push({ op: "addClip", trackId: program.id, clip });
      clipsAdded++;
    }
  }

  const snapped = normalized.flatMap(sw => (["from", "to"] as const).flatMap((side): SnappedEdge[] => {
    const asked = switches[sw.index]![side], placed = sw[side];
    return Math.abs(placed - asked) > 1e-4 ? [{ index: sw.index, side, asked: round3(asked), placed: round3(placed) }] : [];
  }));

  // A row a camera, or one for each way it was framed or graded. A piece joined onto the clip before it plays as part of that one.
  const rows = <T extends object>(leftOff: (piece: MediaClip, clip: Clip) => T | undefined) => {
    const found: Array<{ mediaId: string; clipIds: string[] } & T> = [];
    for (const piece of newClipsPerSwitch.flatMap(s => s.clips)) {
      const clip = coalesced.find(c => c.timelineIn < piece.timelineIn + EPS && clipEnd(c) > piece.timelineIn + EPS) ?? piece;
      const what = leftOff(piece, clip);
      if (!what) continue;
      const row = found.find(r => sameJson({ ...r, clipIds: [] }, { mediaId: piece.mediaId, clipIds: [], ...what }));
      if (!row) found.push({ mediaId: piece.mediaId, clipIds: [clip.id], ...what });
      else if (!row.clipIds.includes(clip.id)) row.clipIds.push(clip.id);
    }
    return found;
  };
  const framingLeftOff = rows((piece, clip) => {
    const framing = framingOff.get(piece.id), later = piece.timelineIn - clip.timelineIn;
    return framing && { framing: { ...framing, ...(framing.keyframes && { keyframes: framing.keyframes.map(k => ({ ...k, time: k.time + later })) }) } };
  });
  const colorLeftOff = rows(piece => {
    // Its clip on Program that shares the most of this stretch, or else the nearest.
    let nearest: MediaClip | undefined, least = Infinity;
    for (const c of program.clips) {
      if (c.kind !== "media" || c.enabled === false || c.mediaId !== piece.mediaId) continue;
      const apart = Math.max(c.timelineIn, piece.timelineIn) - Math.min(clipEnd(c), clipEnd(piece));
      if (apart < least) { nearest = c; least = apart; }
    }
    const effects = nearest ? colorOf(nearest) : [];
    return effects.length && !sameJson(effects, colorOf(piece)) ? { effects } : undefined;
  });

  return {
    ops,
    report: {
      programTrackId: program.id,
      switchesApplied: sorted.length,
      clipsAdded,
      camerasUsed: [...new Set(sorted.map(s => s.mediaId))],
      snapped,
      detachedAudio,
      hiddenAngleTracks,
      ...(framingLeftOff.length && { framingLeftOff }),
      ...(colorLeftOff.length && { colorLeftOff }),
    },
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
