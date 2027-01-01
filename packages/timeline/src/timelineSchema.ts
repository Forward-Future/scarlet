/** Clips, tracks, markers and the timeline that holds them. */
import { z } from "zod/v3";
import { timelinePlanningIssue } from "./time.js";
import { Id, RenderColor, Seconds } from "./schemaBase.js";
import { AudioTrackSelection } from "./mediaSchema.js";
import { Grade } from "./grade.js";
import { KeyframeEase } from "./easing.js";
import { SphericalCamera } from "./sphericalCamera.js";

// ---------------------------------------------------------------------------
// Clips
// ---------------------------------------------------------------------------

export const LayerShadow = z.object({
  /** Blur sigma in pixels at 1080p (scaled with output height). Default 18. */
  blur: z.number().min(0).max(120).optional(),
  /** Horizontal offset in pixels at 1080p (scaled with output height). Default 0. */
  offsetX: z.number().min(-100).max(100).optional(),
  /** Vertical offset in pixels at 1080p (scaled with output height). Default 10. */
  offsetY: z.number().min(-100).max(100).optional(),
  /** Shadow opacity 0..1. Default 0.45. */
  opacity: z.number().min(0).max(1).optional(),
  /** Shadow colour. Default "#000000". */
  color: RenderColor.optional(),
});
export type LayerShadow = z.infer<typeof LayerShadow>;

export const Transform = z.object({
  /** Offset from center as a fraction of canvas width. */
  x: z.number().default(0),
  /** Offset from center as a fraction of canvas height. */
  y: z.number().default(0),
  /** 1 = source fitted to canvas (contain). */
  scale: z.number().positive().default(1),
  /** Degrees, clockwise. */
  rotation: z.number().default(0),
  /** Crop as fractions of the source dimensions, 0 = none. */
  cropLeft: z.number().min(0).max(1).default(0),
  cropRight: z.number().min(0).max(1).default(0),
  cropTop: z.number().min(0).max(1).default(0),
  cropBottom: z.number().min(0).max(1).default(0),
  /** Radius as a fraction of the cropped layer's shorter side. Omitted or zero keeps square corners. */
  cornerRadius: z.number().min(0).max(0.5).optional(),
  /** Flip the layer horizontally (mirror) or vertically. */
  flipX: z.boolean().optional(),
  flipY: z.boolean().optional(),
  /** Border thickness around the layer in pixels at 1080p (scaled with output height). */
  borderWidth: z.number().min(0).max(40).optional(),
  /** Border colour (default "#FFFFFF"). */
  borderColor: RenderColor.optional(),
  /** Soft drop shadow behind the layer (`true` for default shadow, or fine-tuned parameters). */
  shadow: z.union([z.boolean(), LayerShadow]).optional(),
});
export type Transform = z.infer<typeof Transform>;

export const MaskShape = z.enum(["linear", "circle", "rect"]);
export type MaskShape = z.infer<typeof MaskShape>;

/**
 * Canvas-space alpha mask / split-screen reveal on a clip.
 * - `linear`: straight or angled wipe (`angle` degrees clockwise, 0 = left-to-right, 90 = top-to-bottom; `progress` 0..1).
 * - `circle`: circular iris reveal (`centerX`/`centerY` 0..1 of canvas; `radius` 0..2 of half-diagonal, or `progress` fallback).
 * - `rect`: rectangular inset window (`x`/`y` center 0..1, `width`/`height` 0..1, `cornerRadius` 0..0.5 of shorter side).
 * `feather` softens the edge (0..0.5, 0 = crisp 1px anti-aliased edge); `invert` flips visible and hidden sides.
 */
export const ClipMask = z.object({
  shape: MaskShape.default("linear"),
  /** Linear/diagonal wipe progress (0 = hidden, 0.5 = 50/50 split, 1 = fully shown). Also accepted as fallback radius for circle. */
  progress: z.number().finite().min(0).max(1).optional(),
  /** Linear/diagonal wipe angle in degrees clockwise (0 = left-to-right, 90 = top-to-bottom, 45 = diagonal). */
  angle: z.number().finite().optional(),
  /** Circle center as fractions of canvas width/height (default 0.5). */
  centerX: z.number().finite().min(-0.5).max(1.5).optional(),
  centerY: z.number().finite().min(-0.5).max(1.5).optional(),
  /** Circle radius as a fraction of the canvas half-diagonal (0 = hidden, 1 = reaches all 4 corners from center). */
  radius: z.number().finite().min(0).max(2).optional(),
  /** Rect center and size as fractions of canvas width/height. */
  x: z.number().finite().min(-0.5).max(1.5).optional(),
  y: z.number().finite().min(-0.5).max(1.5).optional(),
  width: z.number().finite().min(0).max(2).optional(),
  height: z.number().finite().min(0).max(2).optional(),
  /** Rect rounded corner radius as a fraction of the rect's shorter side (0..0.5). */
  cornerRadius: z.number().finite().min(0).max(0.5).optional(),
  /** Soft edge width as a fraction of canvas span (0 = crisp 1px anti-aliased edge). */
  feather: z.number().finite().min(0).max(0.5).default(0),
  /** Flip visible and hidden regions (e.g. punch a circular hole through the top layer). */
  invert: z.boolean().default(false),
});
export type ClipMask = z.infer<typeof ClipMask>;

export const MaskKeyframePatch = ClipMask.omit({ shape: true, invert: true }).partial();
export type MaskKeyframePatch = z.infer<typeof MaskKeyframePatch>;

/** A keyframed transform and/or mask: value at `time` (timeline seconds, relative to clip start). */
export const TransformKeyframe = z.object({
  /** A preceding keyframe can land before zero after a trim; keep its easing curve intact. */
  time: z.number().finite(),
  transform: Transform.omit({ cornerRadius: true, flipX: true, flipY: true, borderWidth: true, borderColor: true, shadow: true }).partial().default({}),
  /** Optional mask parameters animated at this keyframe (shape and invert come from `clip.mask`). */
  mask: MaskKeyframePatch.optional(),
  /** linear by default; supports presets (linear, easeIn/Out/InOut, hold, expoIn/Out/InOut, cubicIn/Out/InOut) or cubic-bezier [x1, y1, x2, y2]. */
  ease: KeyframeEase.default("linear"),
});
export type TransformKeyframe = z.infer<typeof TransformKeyframe>;

/**
 * A clip's playback speed at `time` (clip-local timeline seconds from clip start) for smooth speed ramps.
 * Before the first keyframe speed holds the first value; after the last it holds the last value.
 */
export const SpeedKeyframe = z.object({
  time: z.number().finite(),
  speed: z.number().min(0.1).max(32),
  ease: z.enum(["linear", "easeIn", "easeOut", "easeInOut", "hold"]).default("linear"),
});
export type SpeedKeyframe = z.infer<typeof SpeedKeyframe>;

/** How a video or colour layer blends onto the layers below it. */
export const BlendMode = z.enum(["normal", "screen", "multiply", "overlay", "add"]);
export type BlendMode = z.infer<typeof BlendMode>;

/**
 * A clip's level at `time` (seconds from the clip's start, as a transform keyframe's): `db` on top of its `volume`.
 * Before the first the level is the first's, after the last the last's; between two it moves in dB as the earlier's
 * ease says.
 */
export const VolumeKeyframe = z.object({
  time: z.number().finite(),
  db: z.number().min(-96).max(24),
  ease: TransformKeyframe.shape.ease,
});
export type VolumeKeyframe = z.infer<typeof VolumeKeyframe>;

export const Effect = z.object({
  type: z.string(), // e.g. "blur", "lut", "eq", "compressor", "denoise"
  params: z.record(z.unknown()).default({}),
  enabled: z.boolean().default(true),
}).superRefine((effect, ctx) => {
  if (effect.type !== "grade") return;
  const checked = Grade.safeParse(effect.params);
  if (!checked.success) for (const issue of checked.error.issues) {
    ctx.addIssue({ ...issue, path: ["params", ...issue.path] });
  }
});
export type Effect = z.infer<typeof Effect>;

/**
 * How the picture moves from the clip before to this one, centred on the join between them. A dip passes through a
 * colour; light/burn and overlay packs can play across the join even without spare handles; the others play the
 * incoming picture over the outgoing one using footage either side of the join, so with little footage to spare they
 * run shorter (the render reports it). Sound is untouched: the join's audio stays as it was.
 */
export const TransitionType = z.enum([
  "dissolve", "dip", "push", "slide", "whip",
  "zoom", "blur", "light", "burn", "wipe", "spin", "pack",
]);
export type TransitionType = z.infer<typeof TransitionType>;
export const TransitionDirection = z.enum(["left", "right", "up", "down", "in", "out"]);
export type TransitionDirection = z.infer<typeof TransitionDirection>;
export const TransitionPackMode = z.enum(["alpha", "luma", "screen"]);
export type TransitionPackMode = z.infer<typeof TransitionPackMode>;
export const Transition = z.object({
  type: TransitionType,
  /** Seconds, centred on the join. */
  duration: z.number().positive().max(10),
  /** push, slide, whip, wipe, spin, zoom: the way the picture travels ("left" brings the next picture in from the right; zoom uses "in" or "out"). */
  direction: TransitionDirection.default("left"),
  /** dip: the colour it passes through (default black). */
  color: RenderColor.optional(),
  /** pack: imported custom transition video pack id, display name and compositing mode. */
  packId: z.string().max(128).optional(),
  packName: z.string().max(120).optional(),
  packMode: TransitionPackMode.optional(),
  /** Earlier builds named the saved template a transition came from. Kept so those timelines still open. */
  template: z.string().max(64).optional(),
});
export type Transition = z.infer<typeof Transition>;

const ClipBase = z.object({
  id: Id,
  /** Timeline position (seconds). */
  timelineIn: Seconds,
  /** A split can put a later-starting piece underneath an earlier-starting picture on the same track. */
  pictureLayer: z.number().int().optional(),
  /** Free-form label shown in the UI. */
  label: z.string().optional(),
  /**
   * The saved shot that laid this clip and which of its layers it is, so laying one there again takes its place.
   * `recording`: the video's own footage, framed as the shot has it, until something frames it another way.
   */
  shot: z.object({ id: Id, layer: z.number().int().nonnegative(), fixed: z.literal(true).optional(), recording: z.literal(true).optional() }).optional(),
  /** Soft-disable without removing. */
  enabled: z.boolean().default(true),
});

export const MediaClip = ClipBase.extend({
  kind: z.literal("media"),
  mediaId: Id,
  /** Source in/out (seconds in the source file). For images, out-in = display duration. */
  sourceIn: Seconds,
  sourceOut: Seconds,
  /** Playback speed. 1 = normal. Duration on timeline = (sourceOut-sourceIn)/speed. */
  speed: z.number().positive().default(1),
  /** Optional smooth speed ramp keyframes (clip-local timeline seconds -> speed multiplier). */
  speedKeyframes: z.array(SpeedKeyframe).optional(),
  /** Play the clip's source window backward (both video and audio). */
  reverse: z.boolean().optional(),
  /** Hold the single frame at `sourceIn` for the clip's full duration (silent). */
  freezeFrame: z.boolean().optional(),
  transform: Transform.optional(),
  mask: ClipMask.optional(),
  keyframes: z.array(TransformKeyframe).optional(),
  sphericalCamera: SphericalCamera.optional(),
  opacity: z.number().min(0).max(1).default(1),
  /** Compositing blend mode against lower video layers. Omitted or "normal" uses standard alpha overlay. */
  blendMode: BlendMode.optional(),
  /** Linear gain multiplier for the clip's audio. 0 = mute. */
  volume: z.number().min(0).default(1),
  /** The level moving over the clip, such as music dipping under speech. */
  volumeKeyframes: z.array(VolumeKeyframe).optional(),
  /** Audio fade durations in seconds. */
  audioFadeIn: Seconds.default(0),
  audioFadeOut: Seconds.default(0),
  /** Optional per-clip audio stream override (`0..N-1` or `"all"`). Absent inherits the asset's `audioTrack` (default `0`). */
  audioTrack: AudioTrackSelection.optional(),
  /** Video fade durations in seconds (fade from/to black or transparent). */
  videoFadeIn: Seconds.default(0),
  videoFadeOut: Seconds.default(0),
  effects: z.array(Effect).default([]),
  /** The transition into this clip from the one before it on its track. Absent: a straight cut. */
  transitionIn: Transition.optional(),
  /**
   * A split edit at this sound's ends: `leads`, the seconds it starts before the picture it belongs to cuts in (a J
   * cut); `trails`, the seconds it carries on after that picture has cut away (an L cut). Set on the sound a split
   * moved, which plays on an audio track apart from its silent picture (`splitJoinOps`). It only says what the edit
   * did: the clip's own times are what play. Absent: its sound cuts with its picture.
   */
  splitEdit: z.object({ leads: Seconds.optional(), trails: Seconds.optional() }).optional(),
});
export type MediaClip = z.infer<typeof MediaClip>;

export const CaptionStyle = z.object({
  fontFamily: z.string().default("Inter"),
  /** Weight variant matched when locating a font file (e.g. Bold, SemiBold, Medium, Black). */
  fontWeight: z.enum(["normal", "medium", "semibold", "bold", "black"]).optional(),
  fontSize: z.number().positive().default(0.05), // fraction of canvas height
  color: RenderColor.default("#FFFFFF"),
  backgroundColor: RenderColor.optional(), // e.g. "#000000AA"
  /** Corner rounding of the caption pill in ems (fraction of fontSize). 0 keeps square corners; omitted uses a soft pill radius. */
  borderRadius: z.number().min(0).max(1).optional(),
  /** Frosted-glass blur radius (px at 1080p, scaled with output height) applied to the video behind the caption pill. */
  backdropBlur: z.number().min(0).max(40).optional(),
  outlineColor: RenderColor.optional(),
  outlineWidth: z.number().min(0).default(0),
  /** Soft drop shadow behind caption text (auto-enabled when no background pill or outline is set). */
  shadow: z.boolean().optional(),
  /** Vertical position as fraction of canvas height from the top. */
  y: z.number().min(0).max(1).default(0.85),
  align: z.enum(["left", "center", "right"]).default("center"),
  maxWidth: z.number().min(0).max(1).default(0.9),
  uppercase: z.boolean().default(false),
  /** Highlight the currently spoken word (needs word timings). */
  highlightColor: RenderColor.optional(),
  /** How `highlightColor` emphasizes the active spoken word ("color", "pill", or "pop"). */
  highlightStyle: z.enum(["color", "pill", "pop"]).optional(),
  /** Cue entrance/exit animation ("none", "fade", or "pop" with smooth cubic-bezier easing). */
  animation: z.enum(["none", "fade", "pop"]).optional(),
});
export type CaptionStyle = z.infer<typeof CaptionStyle>;

export const CaptionWord = z.object({
  text: z.string(),
  /** Timeline seconds. */
  start: Seconds,
  end: Seconds,
});
export type CaptionWord = z.infer<typeof CaptionWord>;

export const CaptionClip = ClipBase.extend({
  kind: z.literal("caption"),
  timelineOut: Seconds,
  text: z.string(),
  /** Optional per-word timings for karaoke-style highlighting. */
  words: z.array(CaptionWord).optional(),
  style: CaptionStyle.partial().optional(),
});
export type CaptionClip = z.infer<typeof CaptionClip>;

/** Solid colour (backgrounds, white cards behind graphics). */
export const ColorClip = ClipBase.extend({
  kind: z.literal("color"),
  timelineOut: Seconds,
  color: RenderColor.default("#000000"),
  transform: Transform.optional(),
  mask: ClipMask.optional(),
  opacity: z.number().min(0).max(1).default(1),
  /** Compositing blend mode against lower video layers. Omitted or "normal" uses standard alpha overlay. */
  blendMode: BlendMode.optional(),
});
export type ColorClip = z.infer<typeof ColorClip>;

export const Clip = z.discriminatedUnion("kind", [MediaClip, CaptionClip, ColorClip]);
export type Clip = z.infer<typeof Clip>;

// ---------------------------------------------------------------------------
// Tracks, markers, timeline
// ---------------------------------------------------------------------------

export const TrackKind = z.enum(["video", "audio", "caption"]);
export type TrackKind = z.infer<typeof TrackKind>;

export const Track = z.object({
  id: Id,
  kind: TrackKind,
  name: z.string(),
  muted: z.boolean().default(false),
  hidden: z.boolean().default(false),
  /** Clip-level style defaults for caption tracks. */
  captionStyle: CaptionStyle.partial().optional(),
  /** Track-level effects applied to every clip on this track (e.g. shared color look, EQ, compressor, de-esser). */
  effects: z.array(Effect).optional(),
  clips: z.array(Clip).default([]),
});
export type Track = z.infer<typeof Track>;

export const Marker = z.object({
  id: Id,
  time: Seconds,
  /** Optional range marker. */
  end: Seconds.optional(),
  kind: z.enum(["note", "chapter", "todo", "agent"]).default("note"),
  text: z.string(),
  author: z.string().optional(),
  color: z.string().optional(),
  /** Link to a review note. */
  noteId: Id.optional(),
  /** A To do waiting specifically for the editor to supply a file. */
  missingMedia: z.boolean().optional(),
  resolved: z.boolean().default(false),
});
export type Marker = z.infer<typeof Marker>;

export const Timeline = z.object({
  /** Content-addressed version id (assigned by the store; "draft" while unsaved). */
  version: Id,
  parent: Id.nullable().default(null),
  projectId: Id,
  name: z.string().default("Main"),
  tracks: z.array(Track).default([]),
  markers: z.array(Marker).default([]),
  /** Default caption style for the whole timeline. */
  captionStyle: CaptionStyle.partial().optional(),
  /** Background colour under all video tracks. */
  background: RenderColor.default("#000000"),
  /** Master audio bus effects applied once to the final mixed soundtrack (e.g. limiter, loudnorm, compressor, eq). */
  audioEffects: z.array(Effect).optional(),
  createdAt: z.string().datetime().optional(),
});
export type Timeline = z.infer<typeof Timeline>;

export function duplicateClipId(tracks: Track[]): string | undefined {
  const seen = new Set<string>();
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (seen.has(clip.id)) return clip.id;
      seen.add(clip.id);
    }
  }
}

/** Validate new writes while keeping historical versions readable. */
export const WritableTimeline = Timeline.superRefine((timeline, ctx) => {
  const issue = timelinePlanningIssue(timeline);
  if (issue) ctx.addIssue({ code: "custom", path: ["tracks"], message: issue });
  const duplicate = duplicateClipId(timeline.tracks);
  if (duplicate !== undefined) {
    ctx.addIssue({ code: "custom", path: ["tracks"], message: `duplicate clip id: ${duplicate}` });
  }
});
