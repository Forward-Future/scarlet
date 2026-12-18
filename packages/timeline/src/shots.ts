/**
 * Saved shots: how one kind of moment looks, read off a video the editor approved and laid on another.
 *
 * A corner camera whose exact numbers were kept looked the same in every later video, while "me beside a card", which
 * was only described, came out differently each time (2026-12-14). It is a camera, a mirrored copy that fills the edge
 * its slide uncovers, a shade and a card, all moving together, and a sentence doesn't hold that. So a shot is read from
 * the timeline, never retyped, and laid back with the new footage and pictures in it. It is where the model starts, not
 * a rule: the model says whether a moment takes one, and what it shows.
 */
import { z } from "zod/v3";
import { eased } from "./easing.js";
import { newId } from "./ids.js";
import { makeMediaClip, makeTrack } from "./builders.js";
import { applyOps, type TimelineOp } from "./ops.js";
import type { MediaAsset } from "./mediaSchema.js";
import { Id, RenderColor, Seconds } from "./schemaBase.js";
import { clipEnd, sourceAt } from "./time.js";
import { BlendMode, ClipMask, Effect, Transform, TransformKeyframe, type Clip, type ColorClip, type MediaClip, type Timeline } from "./timelineSchema.js";

export const SHOT_LIMITS = { name: 80, when: 500, layerName: 80, layers: 12, keys: 24, perStyle: 40, fields: 40 } as const;

/** What a layer plays: a recording by its part in the video, a picture made or found for the moment, or a plain colour. */
export const ShotLayerPlays = z.enum(["camera", "screen", "picture", "color"]);
export type ShotLayerPlays = z.infer<typeof ShotLayerPlays>;

const Fraction = z.number().finite();
/** left, top, right, bottom, as fractions of a picture. */
const ShotBox = z.tuple([Fraction, Fraction, Fraction, Fraction]);
export type ShotBox = z.infer<typeof ShotBox>;

/** A moment of a layer's move. A move in keeps its distance from the shot's start and a move out from its end, so either plays at its own pace in a longer or shorter shot. */
export const ShotKey = z.object({
  from: z.enum(["start", "end"]),
  /** Seconds after the start, or before the end. */
  time: Seconds,
  transform: TransformKeyframe.shape.transform,
  mask: TransformKeyframe.shape.mask,
  ease: TransformKeyframe.shape.ease,
  /** The framing the video already had here, which the move starts from or goes back to, rather than part of the look. */
  rest: z.boolean().optional(),
});
export type ShotKey = z.infer<typeof ShotKey>;

export const ShotLayer = z.object({
  plays: ShotLayerPlays,
  name: z.string().trim().min(1).max(SHOT_LIMITS.layerName).optional(),
  /** Another copy of the camera or the screen, silent, that moves with it: a mirrored one filling the edge a slide uncovers. */
  copy: z.boolean().optional(),
  /** The recording's own picture size, and where the presenter's face was in it, so another recording can be fitted to look the same. */
  source: z.object({ width: z.number().positive(), height: z.number().positive(), face: ShotBox.optional() }).optional(),
  /** picture: the saved design that draws it, one of the shot's own or of its style's. */
  graphicId: Id.optional(),
  /** picture: nothing in it changes from one use to the next (a shade, a frame), so Scarlet draws it itself. */
  fixed: z.boolean().optional(),
  /** picture: the design's settings as this shot had them (a card's width, its side). Its words and pictures are each use's own. */
  fields: z.record(z.string().max(200)).optional(),
  /** Where it landed on the video, [left, top, right, bottom] in fractions: a card's solid part, so a taller or wider one keeps the edge this one sat by, or the place a page `fills`. */
  landed: ShotBox.optional(),
  /** Whatever plays here is cropped to fill `landed`, and the part of it that shows is each use's own: a page in a screen recording was framed on what was being said that day. */
  fills: z.boolean().optional(),
  color: RenderColor.optional(),
  /** Where it sits once any move in has settled. */
  transform: Transform,
  mask: ClipMask.optional(),
  keys: z.array(ShotKey).max(SHOT_LIMITS.keys).optional(),
  /** Seconds after the shot starts that it comes in, and before the shot ends that it goes, when it isn't there throughout. */
  begins: Seconds.optional(),
  ends: Seconds.optional(),
  opacity: z.number().min(0).max(1).optional(),
  blendMode: BlendMode.optional(),
  fadeIn: Seconds.optional(),
  fadeOut: Seconds.optional(),
  /** Effects that are part of the look: on a copy, the ones its recording doesn't have. */
  effects: z.array(Effect).max(12).optional(),
});
export type ShotLayer = z.infer<typeof ShotLayer>;

export const SavedShot = z.object({
  id: Id,
  /** What the editor would call it: "Me beside a card". */
  name: z.string().trim().min(1).max(SHOT_LIMITS.name),
  /** The kind of moment it is for, in a sentence. */
  when: z.string().trim().max(SHOT_LIMITS.when).default(""),
  /** Bottom first, as tracks stack. */
  layers: z.array(ShotLayer).min(1).max(SHOT_LIMITS.layers),
  /** How long it ran where it was read, in seconds. */
  duration: z.number().positive(),
  /** The shape of the video it was read from. */
  canvas: z.object({ width: z.number().positive(), height: z.number().positive() }),
  /** A picture of it, kept with the style's files. */
  pictureAssetId: Id.optional(),
  /** The video and second it was read from. */
  from: z.object({ projectId: Id, projectName: z.string().max(255).optional(), time: Seconds }).optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
});
export type SavedShot = z.infer<typeof SavedShot>;

interface Size { width: number; height: number; fps?: number }
interface CanvasSize extends Size { fps?: number }

const POSE = ["x", "y", "scale", "rotation", "cropLeft", "cropRight", "cropTop", "cropBottom"] as const;
type Pose = Record<(typeof POSE)[number], number>;
type PoseKey = { at: number; pose: Pose; mask?: ShotKey["mask"]; ease: ShotKey["ease"] };
/** A moment of a clip's framing as the timeline has it, its mask whole. */
type PathKey = Omit<PoseKey, "mask"> & { mask?: ClipMask };

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
const poseOf = (t: Transform): Pose => Object.fromEntries(POSE.map(p => [p, t[p]])) as Pose;
const samePose = (a: Pose, b: Pose, slack = 1e-4) => POSE.every(p => Math.abs(a[p] - b[p]) <= slack);
/** Two framings a viewer reads as one: a hair of extra size to cover an edge doesn't make another. */
const nearPose = (a: Pose, b: Pose) => POSE.every(p => Math.abs(a[p] - b[p]) <= (p === "scale" ? 0.02 : p === "rotation" ? 0.5 : 0.01));
const roundPose = (p: Pose): Pose => Object.fromEntries(POSE.map(k => [k, r4(p[k])])) as Pose;

/** Where a clip's picture sits `local` seconds after its start, its keyframes and their eases played. */
function poseAt(clip: Pick<MediaClip, "transform" | "keyframes">, local: number): Pose {
  const base = poseOf(Transform.parse(clip.transform ?? {}));
  const keys = (clip.keyframes ?? []).filter(k => Object.keys(k.transform ?? {}).length).sort((a, b) => a.time - b.time)
    .map(k => ({ at: k.time, pose: { ...base, ...k.transform } as Pose, ease: k.ease }));
  return keys.length ? alongKeys(keys, local) : base;
}

function alongKeys(keys: ReadonlyArray<Pick<PoseKey, "at" | "pose" | "ease">>, at: number): Pose {
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i]!, b = keys[i + 1]!;
    if (at >= b.at) continue;
    const span = b.at - a.at;
    if (span <= 0 || a.ease === "hold") return a.pose;
    const p = eased(a.ease, clamp((at - a.at) / span, 0, 1));
    return Object.fromEntries(POSE.map(k => [k, a.pose[k] + (b.pose[k] - a.pose[k]) * p])) as Pose;
  }
  return keys.at(-1)!.pose;
}

/** How a recording lands on the canvas in a pose: canvas fractions per source fraction, and where the source's corner falls. */
function mapOf(pose: Pose, source: Size, canvas: Size) {
  const cw = Math.max(0.01, 1 - pose.cropLeft - pose.cropRight) * source.width, ch = Math.max(0.01, 1 - pose.cropTop - pose.cropBottom) * source.height;
  const fit = Math.min(canvas.width / cw, canvas.height / ch) * pose.scale;
  const ax = fit * source.width / canvas.width, ay = fit * source.height / canvas.height;
  return { fit, ax, ay,
    bx: 0.5 + pose.x - ax * (pose.cropLeft + 1 - pose.cropRight) / 2,
    by: 0.5 + pose.y - ay * (pose.cropTop + 1 - pose.cropBottom) / 2 };
}

/** The part of the canvas a picture fills in a pose. It can reach past the canvas. */
function boxOf(pose: Pose, source: Size, canvas: Size): ShotBox {
  const { ax, ay, bx, by } = mapOf(pose, source, canvas);
  return [bx + ax * pose.cropLeft, by + ay * pose.cropTop, bx + ax * (1 - pose.cropRight), by + ay * (1 - pose.cropBottom)];
}

const WHOLE: ShotBox = [0, 0, 1, 1];
/** How far past an edge that the video or a mask cuts a picture reaches, so rounding to whole pixels never leaves a line of background there. */
const OVERSCAN = 1.003;
const meet = (a: ShotBox, b: ShotBox): ShotBox => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const sameBox = (a: ShotBox, b: ShotBox, slack: number) => a.every((n, i) => Math.abs(n - b[i]!) <= slack);
const areaOf = (b: ShotBox) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
/** A place and the hair past it that a picture filling it reaches. */
const past = (b: ShotBox): ShotBox => {
  const x = (b[2] - b[0]) * (OVERSCAN - 1) / 2, y = (b[3] - b[1]) * (OVERSCAN - 1) / 2;
  return [b[0] - x, b[1] - y, b[2] + x, b[3] + y];
};

/** The part of the video a mask leaves showing: all of it with none. Undefined for one that isn't a plain rectangle. */
function windowOf(mask: ClipMask | undefined): ShotBox | undefined {
  if (!mask) return WHOLE;
  if (mask.shape !== "rect" || mask.invert) return undefined;
  const { x = 0.5, y = 0.5, width = 1, height = 1 } = mask;
  return meet([x - width / 2, y - height / 2, x + width / 2, y + height / 2], WHOLE);
}

/** The part of the video a picture shows in, inside its mask and the video's edges. Undefined where it is turned or masked to another shape, or shows nothing. */
function placeOf(pose: Pose, mask: ClipMask | undefined, source: Size, canvas: Size): ShotBox | undefined {
  const window = pose.rotation ? undefined : windowOf(mask);
  if (!window) return undefined;
  const place = meet(boxOf(pose, source, canvas), window);
  return place[2] - place[0] > 0.01 && place[3] - place[1] > 0.01 ? place : undefined;
}

/** The part of a picture that shows in a place it covers. */
function partIn(place: ShotBox, pose: Pose, source: Size, canvas: Size): ShotBox {
  const { ax, ay, bx, by } = mapOf(pose, source, canvas);
  return [clamp((place[0] - bx) / ax, 0, 1), clamp((place[1] - by) / ay, 0, 1), clamp((place[2] - bx) / ax, 0, 1), clamp((place[3] - by) / ay, 0, 1)];
}

/** How wide a part of a picture is over how tall, in fractions of it, to have a place's shape. */
const acrossOf = (place: ShotBox, source: Size, canvas: Size) => (place[2] - place[0]) * canvas.width * source.height / ((place[3] - place[1]) * canvas.height * source.width);

/** The tightest part of a picture of that shape that holds `show`, never past the picture: where the shape can't hold it all, the middle of it. */
function partHolding(show: ShotBox, across: number): ShotBox {
  const w = Math.min(1, across, Math.max(show[2] - show[0], (show[3] - show[1]) * across)), h = w / across;
  const left = clamp((show[0] + show[2] - w) / 2, 0, 1 - w), top = clamp((show[1] + show[3] - h) / 2, 0, 1 - h);
  return [left, top, left + w, top + h];
}

/** The framing that fills a place with a part of its shape, whatever picture that is of. */
function fillPose(place: ShotBox, free: boolean): Pose {
  return roundPose({ x: (place[0] + place[2]) / 2 - 0.5, y: (place[1] + place[3]) / 2 - 0.5, scale: Math.max(place[2] - place[0], place[3] - place[1]) * (free ? 1 : OVERSCAN), rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
}
const showing = (pose: Pose, part: ShotBox): Pose => roundPose({ ...pose, cropLeft: part[0], cropTop: part[1], cropRight: Math.max(0, 1 - part[2]), cropBottom: Math.max(0, 1 - part[3]) });

/** The same picture on the video with what its mask hides cropped away, so a split made with a crop and one made with a mask read as one framing. */
function tight(pose: Pose, mask: ClipMask | undefined, source: Size, canvas: Size): Pose {
  const window = mask && !mask.feather && !pose.rotation ? windowOf(mask) : undefined;
  if (!window) return pose;
  const box = boxOf(pose, source, canvas), kept = meet(box, past(window));
  if (sameBox(kept, box, 1e-3) || !(areaOf(kept) > 0)) return pose;
  const part = partIn(kept, pose, source, canvas), { fit } = mapOf(pose, source, canvas);
  return showing({ ...pose, x: (kept[0] + kept[2]) / 2 - 0.5, y: (kept[1] + kept[3]) / 2 - 0.5,
    scale: fit / Math.min(canvas.width / ((part[2] - part[0]) * source.width), canvas.height / ((part[3] - part[1]) * source.height)) }, part);
}

/** Where a graphic's solid part lands on the canvas in a pose. Undefined when the pose crops or turns it. */
function landedBox(box: readonly number[] | undefined, pose: Pose): ShotBox | undefined {
  if (!box || pose.rotation || pose.cropLeft || pose.cropRight || pose.cropTop || pose.cropBottom) return undefined;
  const x = (n: number) => r4(0.5 + pose.x + pose.scale * (n - 0.5)), y = (n: number) => r4(0.5 + pose.y + pose.scale * (n - 0.5));
  return [x(box[0]!), y(box[1]!), x(box[2]!), y(box[3]!)];
}

/** How far to move a card of another size along one axis so it stays by the edge the saved one sat closer to, or in the middle where that one did. */
function keepPlace(was: readonly [number, number], now: readonly [number, number]): number {
  if (Math.abs((was[1] - was[0]) - (now[1] - now[0])) < 0.005) return 0;
  const before = was[0], after = 1 - was[1];
  if (Math.abs(before - after) < 0.04) return r4((was[0] + was[1] - now[0] - now[1]) / 2);
  return r4(before < after ? was[0] - now[0] : was[1] - now[1]);
}

type Layer = { track: number; clip: MediaClip | ColorClip };
const visual = (clip: Clip): clip is MediaClip | ColorClip => (clip.kind === "media" || clip.kind === "color") && clip.enabled !== false && clip.opacity > 0;

function layersOf(timeline: Timeline): Layer[] {
  return timeline.tracks.flatMap((track, index) => track.kind === "video" && !track.hidden ? track.clips.filter(visual).map(clip => ({ track: index, clip })) : []);
}
const plays = (clip: Clip, at: number) => clip.timelineIn <= at + 1e-6 && at < clipEnd(clip) - 1e-6;
const during = (clip: Clip, from: number, to: number) => clip.timelineIn < to - 1e-3 && clipEnd(clip) > from + 1e-3;

export interface ReadShotOptions {
  /** The stretch of the timeline the shot runs over, and a second in it where it has settled. */
  from: number; to: number; at?: number;
  canvas: CanvasSize;
  /** The recordings that are the camera and the screen. */
  camera?: string; screen?: string;
  /** The saved shot's own layer for the screen recording, when a clip is a page that shot was laid with in its place. */
  standsFor?: (mark: NonNullable<MediaClip["shot"]>) => ShotLayer | undefined;
}

export interface ShotReading {
  layers: ShotLayer[];
  /** What each layer played, in the same order, and its settled framing as that clip has it. `page`: one drawn for the moment, in the screen recording's place. */
  played: Array<{ trackId: string; mediaId?: string; clipIds: string[]; pose?: Record<string, number>; page?: true }>;
  from: number; to: number; at: number;
}

/** Whether two moments of a layer's keys differ, so the picture is moving between them. */
const movesOf = (clip: MediaClip): Array<[number, number]> => {
  const keys = [...clip.keyframes ?? []].sort((a, b) => a.time - b.time), out: Array<[number, number]> = [];
  for (let i = 0; i < keys.length - 1; i++) {
    const a = clip.timelineIn + keys[i]!.time, b = clip.timelineIn + keys[i + 1]!.time;
    if (keys[i]!.ease !== "hold" && !samePose(poseAt(clip, keys[i]!.time), poseAt(clip, keys[i + 1]!.time))) out.push([a, b]);
  }
  return out;
};

/** The middle of the longest part of a stretch where nothing moves and the most of its pictures are up. */
function settledMoment(layers: readonly Layer[], from: number, to: number): number {
  const moves = layers.flatMap(l => l.clip.kind === "media" ? movesOf(l.clip) : []).filter(([a, b]) => a < to && b > from);
  const edges = [from, to, ...[...moves.flat(), ...layers.flatMap(l => [l.clip.timelineIn, clipEnd(l.clip)])].filter(t => t > from && t < to)].sort((a, b) => a - b);
  let best: { at: number; still: boolean; up: number; length: number } | undefined;
  for (let i = 0; i < edges.length - 1; i++) {
    const length = edges[i + 1]! - edges[i]!, at = edges[i]! + length / 2;
    if (length < 1e-3) continue;
    const still = !moves.some(([s, e]) => s < at && at < e), up = layers.filter(l => plays(l.clip, at)).length;
    // A cut in the footage doesn't end a layout: its clips on either side count alike, and the longer side wins.
    if (!best || Number(still) - Number(best.still) > 0 || still === best.still && (up > best.up || up === best.up && length > best.length + 1e-6)) best = { at, still, up, length };
  }
  return best?.at ?? (from + to) / 2;
}

/** The share of the canvas a layer is seen in at a moment, past the solid pictures over it. */
function seenShare(layer: Layer, over: readonly Layer[], at: number, sizeOf: (clip: MediaClip | ColorClip) => Size, solid: (clip: MediaClip | ColorClip) => boolean, canvas: Size): number {
  const boxAt = ({ clip }: Layer) => {
    const box = boxOf(clip.kind === "media" ? poseAt(clip, at - clip.timelineIn) : poseOf(Transform.parse(clip.transform ?? {})), sizeOf(clip), canvas);
    const key = clip.kind === "media" ? clip.keyframes?.filter(k => k.mask && clip.timelineIn + k.time <= at + 1e-6).sort((a, b) => a.time - b.time).at(-1) : undefined;
    return meet(box, clip.mask && windowOf({ ...clip.mask, ...key?.mask }) || box);
  };
  const own = boxAt(layer), covers = over.filter(l => solid(l.clip)).map(boxAt);
  const COLS = 64, ROWS = 36;
  let seen = 0;
  for (let i = 0; i < COLS; i++) for (let j = 0; j < ROWS; j++) {
    const x = (i + 0.5) / COLS, y = (j + 0.5) / ROWS;
    const inside = (b: ShotBox) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3];
    if (inside(own) && !covers.some(inside)) seen++;
  }
  return seen / (COLS * ROWS);
}

const sameMask = (a: ClipMask | undefined, b: ClipMask | undefined) => !a === !b && (!a || Object.keys({ ...a, ...b }).every(k => {
  const x = a[k as keyof ClipMask], y = b![k as keyof ClipMask];
  return typeof x === "number" && typeof y === "number" ? Math.abs(x - y) < 1e-4 : x === y;
}));
const sameKey = (a: PathKey, b: PathKey) => samePose(a.pose, b.pose, 1e-3) && sameMask(a.mask, b.mask);

/** A path without the keys that say nothing: a framing that only repeats the ones beside it, or one held up to the stretch's edge. */
function plainPath(keys: readonly PathKey[], from: number, to: number): PathKey[] {
  const said = keys.filter((k, i) => !keys[i - 1] || !keys[i + 1] || !sameKey(keys[i - 1]!, k) || !sameKey(k, keys[i + 1]!));
  while (said.length > 1 && (sameKey(said[0]!, said[1]!) || said[0]!.ease === "hold" && said[1]!.at <= from + 2e-3)) said.shift();
  while (said.length > 1 && (sameKey(said.at(-1)!, said.at(-2)!) || said.at(-2)!.ease === "hold" && said.at(-1)!.at >= to - 2e-3)) said.pop();
  return said;
}

/** A layer's framing through a stretch, one key per change, its clips' cuts read through. */
function pathOf(clips: readonly MediaClip[], from: number, to: number): PathKey[] {
  const keys: PathKey[] = [];
  for (const clip of clips) {
    const base = poseOf(Transform.parse(clip.transform ?? {})), masked = (own?: ShotKey["mask"]) => clip.mask && { mask: { ...clip.mask, ...own } };
    const own: PathKey[] = clip.keyframes?.length
      ? [...clip.keyframes].sort((a, b) => a.time - b.time).map(k => ({ at: clip.timelineIn + k.time, pose: { ...base, ...k.transform } as Pose, ...masked(k.mask), ease: k.ease }))
      : [{ at: clip.timelineIn, pose: base, ...masked(), ease: "linear" }];
    // A clip shows only its own seconds of a move it shares with the clip beside it, and a framing held into it from before its start begins with it.
    const start = Math.max(from, clip.timelineIn), end = Math.min(to, clipEnd(clip));
    const shown = own.flatMap((k, i): PathKey[] => {
      const next = own[i + 1], last = own[i - 1];
      if (k.at >= start - 1e-3 && k.at <= end + 1e-3) return [k];
      if (k.at < start) return next && next.at > start + 1e-3 ? [k.ease === "hold" ? { ...k, at: start } : k] : [];
      return last && last.at < end - 1e-3 && last.ease !== "hold" ? [k] : [];
    });
    if (!shown.length) shown.push({ at: start, pose: poseAt(clip, start - clip.timelineIn), ...masked(own.findLast(k => k.at <= start)?.mask), ease: "linear" });
    for (const key of shown) {
      if (keys.some(k => Math.abs(k.at - key.at) < 2e-3 && sameKey(k, key))) continue;
      const last = keys.at(-1);
      // The clip before ended in another framing: that one holds to the cut.
      if (last && key === shown[0] && !sameKey(last, key) && key.at >= start - 1e-3) last.ease = "hold";
      keys.push(key);
    }
  }
  return plainPath(keys.sort((a, b) => a.at - b.at), from, to);
}

/** Read a shot off a timeline. Its pictures' designs and the presenter's face are measured by the caller, who has the files. */
export function readShot(timeline: Timeline, media: readonly MediaAsset[], opts: ReadShotOptions): ShotReading {
  const { from: askedFrom, to: askedTo, canvas } = opts;
  if (!(askedTo > askedFrom)) throw new Error("A shot needs a start before its end.");
  const frame = 1 / (canvas.fps && canvas.fps > 0 ? canvas.fps : 30);
  const assets = new Map(media.map(m => [m.id, m]));
  const size = (clip: MediaClip | ColorClip): Size => {
    const asset = clip.kind === "media" ? assets.get(clip.mediaId) : undefined;
    return { width: asset?.width || canvas.width, height: asset?.height || canvas.height };
  };
  const solid = (clip: MediaClip | ColorClip) => {
    // Behind the two halves of a split screen, each inside its own hard-edged mask, nothing shows.
    if (clip.opacity < 1 || clip.mask && (clip.mask.feather || !windowOf(clip.mask)) || (clip.blendMode && clip.blendMode !== "normal")) return false;
    const asset = clip.kind === "media" ? assets.get(clip.mediaId) : undefined;
    return clip.kind === "color" || !!asset && (asset.kind === "graphic" ? !!asset.graphic?.fullFrame || asset.hasAlpha === false : !asset.hasAlpha);
  };
  const all = layersOf(timeline);
  const within = all.filter(l => during(l.clip, askedFrom, askedTo));
  if (!within.length) throw new Error("No picture plays there.");
  const at = opts.at !== undefined ? clamp(opts.at, askedFrom, askedTo - frame / 2) : settledMoment(within, askedFrom, askedTo);
  const showing = within.filter(l => plays(l.clip, at));
  const seen = showing.filter((l, i) => seenShare(l, showing.slice(i + 1), at, size, solid, canvas) > 0.002);
  if (!seen.length) throw new Error("No picture shows there.");

  // The ends fall on what comes and goes there when they nearly meet it.
  const meet = (t: number) => {
    const near = seen.flatMap(l => [l.clip.timelineIn, clipEnd(l.clip)]).filter(e => Math.abs(e - t) <= frame * 3).sort((a, b) => Math.abs(a - t) - Math.abs(b - t))[0];
    return near ?? t;
  };
  // A move already under way as the stretch starts, or not over as it ends, belongs to the shot.
  let from = meet(askedFrom), to = meet(askedTo);
  for (const l of seen) if (l.clip.kind === "media") for (const [a, b] of movesOf(l.clip)) {
    if (a < from && b > from && from - a <= 3) from = Math.max(a, 0);
    if (a < to && b > to && b - to <= 3) to = b;
  }

  // A page this moment was given in a saved shot's place for the screen recording isn't part of the look: read as a
  // picture of its own, a yes to the shot as it was laid took the recording out of it for good (2026-12-15).
  const recorded = seen.flatMap(l => l.clip.kind === "media" && l.clip.mediaId === opts.screen ? [l.clip.shot] : []);
  const standing = new Map(seen.flatMap(({ clip }) => {
    const mark = clip.kind === "media" && clip.mediaId !== opts.camera && clip.mediaId !== opts.screen && !clip.shot?.recording ? clip.shot : undefined;
    const layer = mark && recorded.every(r => r?.id === mark.id && r.layer === mark.layer) ? opts.standsFor?.(mark) : undefined;
    return layer ? [[clip.id, layer] as const] : [];
  }));
  const roleOf = (clip: MediaClip): ShotLayerPlays => clip.mediaId === opts.camera ? "camera" : clip.mediaId === opts.screen || standing.has(clip.id) ? "screen" : "picture";
  // Of two pictures from one recording, the one the video goes on with is the recording and the other its copy.
  const main = new Map<string, Layer>();
  for (const l of seen) if (l.clip.kind === "media" && roleOf(l.clip) !== "picture") {
    const id = l.clip.mediaId, held = main.get(id);
    const goesOn = (x: Layer) => timeline.tracks[x.track]!.clips.filter(c => c.kind === "media" && c.mediaId === id && !during(c, from, to)).length + (Transform.parse(x.clip.transform ?? {}).flipX ? 0 : 0.5);
    if (!held || goesOn(l) > goesOn(held)) main.set(id, l);
  }

  const layers: ShotLayer[] = [], played: ShotReading["played"] = [];
  for (const l of seen) {
    const track = timeline.tracks[l.track]!;
    if (l.clip.kind === "color") {
      const c = l.clip;
      layers.push({ plays: "color", name: c.label?.slice(0, SHOT_LIMITS.layerName) || "Colour", color: c.color, transform: Transform.parse(c.transform ?? {}), ...(c.mask && { mask: c.mask }),
        ...edges(c.timelineIn, clipEnd(c)), ...(c.opacity !== 1 && { opacity: c.opacity }), ...(c.blendMode && c.blendMode !== "normal" && { blendMode: c.blendMode }) });
      played.push({ trackId: track.id, clipIds: [c.id] });
      continue;
    }
    const clip = l.clip, role = roleOf(clip), copy = role !== "picture" && main.get(clip.mediaId) !== l, saved = standing.get(clip.id);
    // Around the page the recording shows in the same place: that is the shot's.
    if (saved && recorded.length) continue;
    const clips = track.clips.filter((c): c is MediaClip => c.kind === "media" && visual(c) && c.mediaId === clip.mediaId && during(c, from, to)).sort((a, b) => a.timelineIn - b.timelineIn);
    const asset = assets.get(clip.mediaId), last = clips.at(-1)!;
    let path = pathOf(clips, from, to), mask = (path.findLast(k => k.at <= at + 1e-6) ?? path[0])?.mask;
    const raw = roundPose(poseAt(clip, at - clip.timelineIn));
    let settled = raw;
    // One mask throughout is where the layer sits, not a move: what it hides isn't part of the framing.
    if (path.every(k => sameMask(k.mask, mask))) {
      const within = (pose: Pose) => role === "picture" ? pose : tight(pose, mask, size(clip), canvas);
      settled = roundPose(within(raw));
      path = plainPath(path.map(k => ({ at: k.at, pose: within(k.pose), ease: k.ease })), from, to);
    }
    // A page's crop is of that day's page: the shot keeps the place it filled, and a move of that place, not of the page inside it.
    const place = placeOf(settled, mask, size(clip), canvas), box = boxOf(settled, size(clip), canvas);
    const fills = !!place && (role === "screen" || role === "picture" && !asset?.graphic && (settled.cropLeft + settled.cropRight + settled.cropTop + settled.cropBottom > 1e-3 || !sameBox(box, place, 0.01)));
    if (fills) {
      const was = settled;
      settled = fillPose(place, !mask && sameBox(box, place, 1e-4) && place[0] > 1e-3 && place[1] > 1e-3 && place[2] < 1 - 1e-3 && place[3] < 1 - 1e-3);
      path = plainPath(path.map(k => {
        const there = placeOf(k.pose, k.mask ?? mask, size(clip), canvas);
        return { ...k, pose: there && sameBox(there, place, 0.01) ? settled : { ...settled, x: settled.x + k.pose.x - was.x, y: settled.y + k.pose.y - was.y, scale: settled.scale * k.pose.scale / was.scale, rotation: k.pose.rotation } };
      }), from, to);
    }
    const moving = path.length > 1 || path.some(k => k.mask && !sameMask(k.mask, mask));
    // Where the video was before the shot and goes after it, to tell a move in from a push that is the look itself.
    const beside = (time: number, side: "before" | "after") => {
      const own = role === "picture" || copy ? undefined : track.clips.find((c): c is MediaClip => c.kind === "media" && visual(c) && c.mediaId === clip.mediaId
        && (side === "before" ? c.timelineIn < time - frame && clipEnd(c) >= time - frame : c.timelineIn <= time + frame && clipEnd(c) > time + frame));
      return own && poseAt(own, (side === "before" ? Math.min(time, clipEnd(own)) - frame / 2 : Math.max(time, own.timelineIn) + frame / 2) - own.timelineIn);
    };
    const before = beside(from, "before"), after = beside(to, "after");
    const keys = moving ? path.map((k, i): ShotKey => {
      const start = k.at <= at, rest = !samePose(k.pose, settled) && (i === 0 && start && !!before && nearPose(before, k.pose) || i === path.length - 1 && !start && !!after && nearPose(after, k.pose));
      const { shape: _shape, invert: _invert, ...window } = k.mask ?? {} as ClipMask;
      return { from: start ? "start" : "end", time: r4(Math.max(0, start ? k.at - from : to - k.at)), transform: varying(k.pose, path), ...(k.mask && { mask: window }), ease: k.ease, ...(rest && { rest: true }) };
    }) : undefined;
    const still = Transform.parse(clip.transform ?? {});
    const base = role !== "picture" ? main.get(clip.mediaId) : undefined;
    const baseEffects = new Set(copy && base?.clip.kind === "media" ? base.clip.effects.map(e => JSON.stringify(e)) : []);
    const effects = role === "picture" || copy ? clip.effects.filter(e => e.enabled !== false && !baseEffects.has(JSON.stringify(e))) : [];
    const landed = fills ? place.map(r4) as ShotBox : role === "picture" ? landedBox(asset?.graphic?.box, settled) : undefined;
    if (saved) {
      played.push({ trackId: track.id, mediaId: clip.mediaId, clipIds: clips.map(c => c.id), pose: raw, page: true });
      if (landed && saved.landed && sameBox(landed, saved.landed, 0.004)) { layers.push(saved); continue; }
    }
    layers.push({
      plays: role,
      name: (copy ? still.flipX ? "Mirrored edge" : role === "camera" ? "Second camera picture" : "Second screen picture" : role === "camera" ? "Camera" : role === "screen" ? "Screen" : clip.label || asset?.name.replace(/\.[a-z0-9]{2,4}$/i, "") || "Picture").slice(0, SHOT_LIMITS.layerName),
      ...(copy && { copy: true }),
      ...(role !== "picture" && { source: saved?.source ?? { width: size(clip).width, height: size(clip).height } }),
      ...(landed && { landed }), ...(fills && { fills }),
      transform: { ...still, ...settled },
      ...(mask && { mask }),
      ...(keys?.length && { keys: keys.slice(0, SHOT_LIMITS.keys) }),
      ...(role === "picture" ? edges(clips[0]!.timelineIn, clipEnd(last)) : {}),
      ...(clip.opacity !== 1 && { opacity: clip.opacity }),
      ...(clip.blendMode && clip.blendMode !== "normal" && { blendMode: clip.blendMode }),
      ...((role === "picture" || copy) && clips[0]!.videoFadeIn > 0 && { fadeIn: clips[0]!.videoFadeIn }),
      ...((role === "picture" || copy) && last.videoFadeOut > 0 && { fadeOut: last.videoFadeOut }),
      ...(effects.length && { effects }),
    });
    if (!saved) played.push({ trackId: track.id, mediaId: clip.mediaId, clipIds: clips.map(c => c.id), pose: raw });
  }
  return { layers, played, from, to, at };

  function edges(start: number, end: number) {
    const begins = start - from, ends = to - end;
    return { ...(begins > frame * 1.5 && { begins: r4(begins) }), ...(ends > frame * 1.5 && { ends: r4(ends) }) };
  }
}

/** The values of a framing that change along its path; the rest are the layer's own. */
function varying(pose: Pose, path: ReadonlyArray<{ pose: Pose }>): ShotKey["transform"] {
  const moved = POSE.filter(p => path.some(k => Math.abs(k.pose[p] - path[0]!.pose[p]) > 1e-5));
  // Every position key gives all three, so a later edit to the resting framing can't bend the move.
  const keep = new Set<string>(["x", "y", "scale", ...moved]);
  return Object.fromEntries(POSE.filter(p => keep.has(p)).map(p => [p, r4(pose[p])])) as ShotKey["transform"];
}

export interface ShotPicture {
  mediaId: string;
  /** Timeline seconds it shows over. The whole of its place in the shot when absent; several follow one another. */
  from?: number; to?: number;
  /** Which of the shot's pictures it is, by that layer's name, when the shot has several. In their order when absent. */
  part?: string;
}

export interface PlaceShotOptions {
  from: number; to: number;
  canvas: CanvasSize;
  camera?: string; screen?: string;
  /** What this moment shows, for the shot's own pictures. */
  pictures?: readonly ShotPicture[];
  /** The shot's fixed pictures as drawn for this stretch, by layer, each with the second of it to begin at: past its way in, where the shot cuts in. */
  drawn?: Readonly<Record<number, { mediaId: string; from?: number }>>;
  /** Where the presenter's face is in this camera's picture. Given, the camera is fitted so it lands where the shot has it. */
  face?: ShotBox;
  /** Whether the shot plays its move in and its move out, or cuts straight to where it settles. Absent: it moves where the video has the framing the move was made for, and cuts from any other layout. */
  moveIn?: boolean; moveOut?: boolean;
  /** Lay the shot with only the pictures given, to look at it before the rest are drawn. */
  withoutPictures?: boolean;
  /** Lay it with a picture's place left empty where nothing is given for it and nothing is there. */
  emptyPlaces?: boolean;
  /** A page is about to take the screen recording's place (`drawnPageAt`), so the shot doesn't need the recording there. */
  drawsPage?: boolean;
  /** Clips the same save has just put on the timeline: with no pictures given, they are the ones meant. */
  added?: ReadonlySet<string>;
  /** Which part of a page fills its place in the shot. Absent: what shows there now, as much of it as the place's shape takes. */
  page?: (ask: PageAsk) => ShotBox;
}

/** A page about to fill its place in a shot: one clip of its recording, or a picture given for it. Boxes are fractions. */
export interface PageAsk {
  mediaId: string;
  /** The screen recording itself, a page drawn to take its place, or one of the shot's own pictures. */
  of: "recording" | "page" | "picture";
  /** Set for a recording a page hides all through. */
  covered?: true;
  /** Timeline seconds the clip plays over, and the source second in the middle of it. */
  from: number; to: number; source: number;
  /** The place, in the video, and the camera over it, in the place. */
  place: ShotBox; covers: ShotBox[];
  /** The part of the page that shows there now, in the page. */
  shows: ShotBox;
  /** How wide the part that fills the place is over how tall, in the page. */
  across: number;
}

export interface PlacedShot {
  ops: TimelineOp[];
  timeline: Timeline;
  from: number; to: number;
  layers: Array<{ name: string; plays: ShotLayerPlays; trackId: string; clipIds: string[] }>;
  /** The ends where the shot has a move and this lay cuts instead, because the video shows another layout there. */
  cuts: Array<"in" | "out">;
  /** Clips an earlier shot, or an earlier lay of this one, had there. */
  replaced: string[];
  /** The camera's settled framing when this recording was fitted, beside the shot's own. */
  fitted?: { saved: { x: number; y: number; scale: number }; here: { x: number; y: number; scale: number }; cropped?: boolean };
  /** Pictures already over the footage there that aren't part of the shot. */
  alsoOver: Array<{ clipId: string; mediaId?: string; from: number; to: number }>;
  /** A picture that ends before its place does, or runs past it, so its own way out is cut off. */
  lengths: Array<{ mediaId: string; lasts: number; place: number }>;
  /** Pictures given one after another with no time of their own, each with where Scarlet starts it. */
  shared: Array<{ mediaId: string; from: number }>;
  /** Pictures given that the shot has no place for, and its own parts this stretch is too short to show. */
  noPlace: string[]; noTime: string[];
  /** The shot's own pictures left empty, when the lay allows it (`emptyPlaces`). */
  empty: string[];
  /** How many times as fast its moves play, where the stretch is too short for them. */
  faster?: number;
  /** Where each of this moment's pictures lands, where the saved one did, and the sides of the video it runs past, as a taller page than the shot's does. */
  landed: Array<{ mediaId: string; box: ShotBox; saved?: ShotBox; past: Array<"left" | "top" | "right" | "bottom"> }>;
}

/** How far the presenter may sit from where the shot has them before the camera is fitted: closer than this, the shot's exact numbers stand. */
const FACE_OFF = 0.02, FACE_SIZE_OFF = 0.05;

/** A recording's framing fitted so its face lands where the shot's did, at the same size, the shot's edges still covered. */
function fitPose(pose: Pose, saved: { source: Size; face: ShotBox }, here: { source: Size; face: ShotBox }, canvas: Size, window: ShotBox = WHOLE): Pose {
  const map = mapOf(pose, saved.source, canvas), box = boxOf(pose, saved.source, canvas);
  const cx = map.bx + map.ax * (saved.face[0] + saved.face[2]) / 2, cy = map.by + map.ay * (saved.face[1] + saved.face[3]) / 2;
  let fit = map.fit * (saved.face[3] - saved.face[1]) * saved.source.height / ((here.face[3] - here.face[1]) * here.source.height);
  const cropped = pose.cropLeft + pose.cropRight + pose.cropTop + pose.cropBottom > 1e-6;
  const perX = here.source.width / canvas.width, perY = here.source.height / canvas.height;
  const fx = (here.face[0] + here.face[2]) / 2, fy = (here.face[1] + here.face[3]) / 2;
  if (cropped) {
    // An inset keeps its place and shape on the video: what changes is the part of the camera seen through it.
    fit = Math.max(fit, (box[2] - box[0]) / perX, (box[3] - box[1]) / perY);
    const ax = fit * perX, ay = fit * perY;
    const w = (box[2] - box[0]) / ax, h = (box[3] - box[1]) / ay;
    const left = clamp(fx - (cx - box[0]) / ax, 0, 1 - w), top = clamp(fy - (cy - box[1]) / ay, 0, 1 - h);
    const scale = fit / Math.min(canvas.width / (w * here.source.width), canvas.height / (h * here.source.height));
    return roundPose({ ...pose, scale, cropLeft: left, cropRight: Math.max(0, 1 - left - w), cropTop: top, cropBottom: Math.max(0, 1 - top - h) });
  }
  // A full picture still reaches past every side of the video, or of its mask, the shot's did.
  const over = [box[0] <= window[0] + 1e-3, box[1] <= window[1] + 1e-3, box[2] >= window[2] - 1e-3, box[3] >= window[3] - 1e-3];
  if (over[0] && over[2]) fit = Math.max(fit, (window[2] - window[0]) / perX);
  if (over[1] && over[3]) fit = Math.max(fit, (window[3] - window[1]) / perY);
  const ax = fit * perX, ay = fit * perY;
  let left = cx - ax * fx, top = cy - ay * fy;
  if (over[0]) left = Math.min(left, window[0]);
  if (over[2]) left = Math.max(left, window[2] - ax);
  if (over[1]) top = Math.min(top, window[1]);
  if (over[3]) top = Math.max(top, window[3] - ay);
  return roundPose({ ...pose, x: left + ax / 2 - 0.5, y: top + ay / 2 - 0.5, scale: fit / Math.min(canvas.width / here.source.width, canvas.height / here.source.height) });
}

/** How far a face sits from where the shot has it: its middle in canvas fractions, and its size as a ratio. */
export function faceOff(layer: ShotLayer, here: { source: Size; face: ShotBox }, canvas: Size): { x: number; y: number; size: number } | undefined {
  if (!layer.source?.face) return undefined;
  const pose = poseOf(layer.transform), was = mapOf(pose, layer.source, canvas), now = mapOf(pose, here.source, canvas);
  const middle = (m: ReturnType<typeof mapOf>, f: ShotBox) => [m.bx + m.ax * (f[0] + f[2]) / 2, m.by + m.ay * (f[1] + f[3]) / 2] as const;
  const a = middle(was, layer.source.face), b = middle(now, here.face);
  return { x: r4(b[0] - a[0]), y: r4(b[1] - a[1]), size: r4(now.ay * (here.face[3] - here.face[1]) / (was.ay * (layer.source.face[3] - layer.source.face[1]))) };
}

/**
 * The layer whose place a page drawn for the moment can take: the screen recording, where it is the shot's one page. A
 * page is another one every day, and an edit that drew its pages could only copy a corner shot's numbers by hand
 * (2026-12-15). Undefined for a shot with a picture of its own, or with no one page to give up.
 */
export function drawnPageAt(shot: Pick<SavedShot, "layers">): number | undefined {
  const at = shot.layers.findIndex(l => l.plays === "screen"), page = shot.layers[at];
  return page?.fills && page.landed && !shot.layers.some((l, i) => i !== at && l.plays === "screen" || l.plays === "picture" && !l.fixed) ? at : undefined;
}

/** Lay a saved shot over a stretch of a timeline: the recordings there framed and moved as it has them, its copies, fixed pictures and this moment's pictures added on tracks in its order. */
export function placeShot(timeline: Timeline, media: readonly MediaAsset[], shot: Pick<SavedShot, "id" | "name" | "layers">, opts: PlaceShotOptions): PlacedShot {
  const { canvas } = opts;
  const fps = canvas.fps && canvas.fps > 0 ? canvas.fps : 30, frame = 1 / fps;
  const assets = new Map(media.map(m => [m.id, m]));
  const size = (id: string): Size => ({ width: assets.get(id)?.width || canvas.width, height: assets.get(id)?.height || canvas.height });
  const name = (id: string) => `${id}${assets.get(id)?.name ? ` (${assets.get(id)!.name})` : ""}`;
  if (!(opts.to > opts.from)) throw new Error(`“${shot.name}” needs a \`from\` before its \`to\`.`);
  const given = [...opts.pictures ?? []];
  /** The page that can take the screen recording's place, over it and in its place's level of the shot. */
  const stand = drawnPageAt(shot), pageLayer: ShotLayer | undefined = stand === undefined ? undefined : { ...shot.layers[stand]!, plays: "picture", name: "Page" };
  /** Whether one shows over this stretch: given, about to be drawn, or laid with this shot before. */
  let paged = false;
  /** A page this shot was laid with before. The recording itself, laid again over the camera, isn't one. */
  const isPage = (c: Clip, recording?: string) => c.kind === "media" && c.shot?.id === shot.id && c.shot.layer === stand && !c.shot.recording && c.mediaId !== recording;
  /** Whether a page laid before is still up for this stretch: the one beside it can run a hair into it, and goes. */
  const stays = (c: Clip) => !(c.timelineIn < opts.from - 0.5 && clipEnd(c) <= opts.from + 0.5) && !(clipEnd(c) > opts.to + 0.5 && c.timelineIn >= opts.to - 0.5);
  const ops: TimelineOp[] = [];
  let made = timeline;
  const run = (op: TimelineOp) => { ops.push(op); made = applyOps(made, [op]); };

  const recorded = shot.layers.filter(l => (l.plays === "camera" || l.plays === "screen") && !l.copy);
  // Which recording plays each part, and the tracks it plays on all through, the fullest first.
  const parts = new Map<"camera" | "screen", { mediaId: string; trackId: string }>(), tracksOf = new Map<"camera" | "screen", number[]>();
  for (const layer of recorded) {
    const role = layer.plays as "camera" | "screen", other = role === "camera" ? opts.screen : opts.camera;
    const here = layersOf(made).filter((l): l is Layer & { clip: MediaClip } => l.clip.kind === "media" && assets.get(l.clip.mediaId)?.kind === "video" && during(l.clip, opts.from, opts.to));
    const candidates = [...new Set(here.map(l => l.clip.mediaId))].filter(id => id !== other);
    const mediaId = opts[role] ?? (candidates.length === 1 && recorded.length === 1 ? candidates[0] : undefined);
    if (role === "screen" && pageLayer) paged = !!opts.drawsPage || (given.length ? given.some(p => p.mediaId !== mediaId) : layersOf(made).some(l => isPage(l.clip, mediaId) && during(l.clip, opts.from, opts.to) && stays(l.clip)));
    const spared = role === "screen" && paged;
    if (!mediaId && spared) continue;
    if (!mediaId) throw new Error(`Say which recording is the ${role} for “${shot.name}”: ${candidates.length ? `${candidates.map(name).join(", ")} play there` : "no recording plays there"}.`);
    const own = here.filter(l => l.clip.mediaId === mediaId && (!l.clip.shot || l.clip.shot.recording));
    if (!own.length && spared) continue;
    if (!own.length) throw new Error(`${name(mediaId)}, the ${role} of “${shot.name}”, doesn't play at ${opts.from}–${opts.to} s. Lay it there first, in step with the sound (audio_sync gives its offset), with \`ops\` in the same call.`);
    const cover = new Map<number, number>();
    for (const l of own) cover.set(l.track, (cover.get(l.track) ?? 0) + Math.min(opts.to, clipEnd(l.clip)) - Math.max(opts.from, l.clip.timelineIn)
      - (Transform.parse(l.clip.transform ?? {}).flipX ? 1e-3 : 0));
    const fullest = Math.max(...cover.values()), tracks = [...cover].filter(([, n]) => n > fullest - frame).sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([track]) => track);
    tracksOf.set(role, tracks);
    parts.set(role, { mediaId, trackId: made.tracks[tracks[0]!]!.id });
  }
  if (!parts.size && !paged) throw new Error(`“${shot.name}” has no camera or screen in it.`);

  /** The recording this video has under the other and the shot has over it. Its picture is laid again over that one, silent, as an inset is. */
  let raised: "camera" | "screen" | undefined, misordered: { why: string; screenOver: boolean } | undefined;
  if (parts.size === 2) {
    const layerOf = (role: "camera" | "screen") => recorded.find(l => l.plays === role)!;
    const placeIn = (role: "camera" | "screen") => placeOf(poseOf(layerOf(role).transform), layerOf(role).mask, layerOf(role).source ?? size(parts.get(role)!.mediaId), canvas) ?? WHOLE;
    const cameraOver = shot.layers.indexOf(layerOf("camera")) > shot.layers.indexOf(layerOf("screen")), under = cameraOver ? "screen" : "camera";
    // Side by side, neither is over the other.
    const meets = areaOf(meet(placeIn("camera"), placeIn("screen"))) > 2e-3;
    const pair = tracksOf.get("camera")!.flatMap(camera => tracksOf.get("screen")!.map(screen => ({ camera, screen }))).find(t => !meets || t.camera > t.screen === cameraOver);
    if (pair) for (const role of ["camera", "screen"] as const) parts.get(role)!.trackId = made.tracks[pair[role]]!.id;
    else if (sameBox(placeIn(under), WHOLE, 0.01)) raised = cameraOver ? "camera" : "screen";
    else misordered = { why: `“${shot.name}” has the ${cameraOver ? "camera over the screen" : "screen over the camera"}, and this timeline has them the other way round. Move one with moveClip in the same call.`, screenOver: !cameraOver };
  }

  // The stretch falls on the cuts it nearly meets, else on whole frames, so no sliver of a clip is left at either end.
  const edgesOfParts = [...parts.values()].flatMap(p => made.tracks.find(t => t.id === p.trackId)!.clips.filter(c => c.kind === "media" && c.mediaId === p.mediaId).flatMap(c => [c.timelineIn, clipEnd(c)]));
  const settle = (t: number, onto: readonly number[] = edgesOfParts) => {
    const near = onto.reduce<number | undefined>((best, e) => Math.abs(e - t) <= Math.max(frame * 1.5, 0.05) && (best === undefined || Math.abs(e - t) < Math.abs(best - t)) ? e : best, undefined);
    return near ?? Math.round(t * fps) / fps;
  };
  const from = settle(opts.from), to = settle(opts.to);
  if (to - from < frame * 2) throw new Error(`“${shot.name}” has no length at ${opts.from}–${opts.to} s.`);

  /**
   * When each picture given for one place shows: at its own times, or in turn, where the ones with none share what is
   * between those that have one. Its times meet the stretch's ends and the cuts as the stretch's do: a page given the
   * stretch's own start, 355.29, came 1.9 ms after the cut the stretch went onto, and the bare screen recording played
   * for a frame before it (2026-12-16).
   */
  const spansOf = (given: readonly ShotPicture[], start: number, end: number) => {
    const onEdges = (t: number | undefined) => t === undefined ? undefined : settle(t, [start, end, ...edgesOfParts]);
    const pictures = given.map(p => ({ ...p, from: onEdges(p.from), to: onEdges(p.to) }));
    const begins = pictures.map((p, n) => p.from ?? (n ? pictures[n - 1]!.to : start)), untold = new Set<number>();
    begins.forEach((known, n) => {
      if (known !== undefined) return;
      let next = n;
      while (next < begins.length && begins[next] === undefined) next++;
      const since = begins[n - 1]!, until = begins[next] ?? end;
      begins[n] = Math.round((since + (until - since) / (next - n + 1)) * fps) / fps;
      untold.add(n);
    });
    return pictures.map((p, n) => {
      const a = Math.max(start, begins[n]!), b = Math.min(end, p.to ?? begins[n + 1] ?? end);
      if (b - a < frame) throw new Error(`${name(p.mediaId)} has no time in “${shot.name}”, which runs ${from.toFixed(2)}–${to.toFixed(2)} s. Give several pictures \`from\` and \`to\` inside it, in turn.`);
      return { mediaId: p.mediaId, a, b, shared: untold.has(n) };
    });
  };
  const lengthOf = (mediaId: string) => { const asset = assets.get(mediaId); return asset?.kind === "image" ? Infinity : asset?.duration || asset?.graphic?.duration || Infinity; };
  const recording = parts.get("screen")?.mediaId ?? (pageLayer && opts.screen);
  /** The pages and the recording in turn, when they are given. */
  const turns = paged && given.length ? spansOf(given, from, to) : [];
  /** Whether pages hide the recording all through. Where one ends early or is see-through, or the recording has a turn of its own, it is seen. */
  const covered = paged && (() => {
    const hides = (mediaId: string) => mediaId !== recording && (!assets.get(mediaId)?.hasAlpha || !!assets.get(mediaId)!.graphic?.fullFrame);
    const pages = given.length ? turns.filter(s => hides(s.mediaId)).map(s => [s.a, Math.min(s.b, s.a + lengthOf(s.mediaId))] as const)
      : opts.drawsPage ? [[from, to] as const] : layersOf(made).flatMap(l => isPage(l.clip, recording) && hides((l.clip as MediaClip).mediaId) ? [[l.clip.timelineIn, clipEnd(l.clip)] as const] : []);
    const near = frame * 2 + 1e-6;
    return pages.sort((a, b) => a[0] - b[0]).reduce((reached, [a, b]) => a <= reached + near ? Math.max(reached, b) : reached, from) >= to - near;
  })();
  if (misordered) {
    // Under the camera and behind the pages all through, the recording has no part in the shot and plays on as it did.
    if (!covered || !misordered.screenOver) throw new Error(misordered.why);
    parts.delete("screen");
  }
  /** Where nothing of the recording can be seen, behind the page or behind it and the camera beside it, it is left as it plays: framing it asks what of it viewers may see. */
  const untouched = covered && (() => {
    const place = pageLayer!.landed!, beside = recorded.find(l => l.plays === "camera"), solid = (l: ShotLayer) => !l.transform.cornerRadius && !l.transform.rotation && (l.opacity ?? 1) === 1;
    // One that slides in or out leaves its place bare on the way.
    if (!solid(pageLayer!) || pageLayer!.keys?.length) return false;
    if (sameBox(place, WHOLE, 0.01)) return true;
    const [under, over] = [parts.get("screen"), parts.get("camera")].map(p => made.tracks.findIndex(t => t.id === p?.trackId)) as [number, number];
    if (!beside?.source || !solid(beside) || recorded.some(l => l.keys?.length) || under > over) return false;
    const camera = placeOf(poseOf(beside.transform), beside.mask, beside.source, canvas);
    return !!camera && areaOf(camera) + areaOf(place) - areaOf(meet(camera, place)) > 0.995;
  })();

  const gaps: string[] = [];
  // Beside pages, the recording is needed only in its own turns.
  const needed = [...[...parts.keys()].filter(role => role === "camera" || !paged).map(role => ({ role, a: from, b: to })), ...turns.filter(t => t.mediaId === recording).map(({ a, b }) => ({ role: "screen" as const, a, b }))];
  for (const { role, a, b } of needed) {
    const p = parts.get(role);
    let reached = a;
    for (const c of p ? made.tracks.find(t => t.id === p.trackId)!.clips.filter(c => c.kind === "media" && c.mediaId === p.mediaId && visual(c) && during(c, a, b)).sort((x, y) => x.timelineIn - y.timelineIn) : []) {
      if (c.timelineIn > reached + frame * 1.5) gaps.push(`the ${role} at ${reached.toFixed(2)}–${c.timelineIn.toFixed(2)} s`);
      reached = Math.max(reached, clipEnd(c));
    }
    if (reached < b - frame * 1.5) gaps.push(`the ${role} at ${reached.toFixed(2)}–${b.toFixed(2)} s`);
  }
  if (gaps.length) throw new Error(`“${shot.name}” is missing ${gaps.join(" and ")}: that recording doesn't play there on its track. Lay it with \`ops\` in the same call, or give the stretch where it plays.`);

  // The framing each recording has at both ends of the stretch, for a move that starts from it or goes back to it.
  const restAt = (part: { mediaId: string; trackId: string }, time: number, side: "in" | "out") => {
    const clips = timeline.tracks.find(t => t.id === part.trackId)?.clips.filter((c): c is MediaClip => c.kind === "media" && c.mediaId === part.mediaId && visual(c)) ?? [];
    const under = side === "in" ? clips.find(c => plays(c, time)) : clips.find(c => plays(c, time)) ?? clips.find(c => Math.abs(clipEnd(c) - time) <= frame);
    return under && poseAt(under, clamp(time, under.timelineIn, clipEnd(under)) - under.timelineIn);
  };

  // A move in or out is made for the framing it left: the whole camera easing aside. Beside another layout, a corner
  // camera over a page, the same move would sweep the picture across the video, so the shot cuts there instead.
  const cuts: PlacedShot["cuts"] = [];
  const kindred = (a: Pose, b: Pose) => (["cropLeft", "cropRight", "cropTop", "cropBottom"] as const).every(c => Math.abs(a[c] - b[c]) < 0.05) && a.scale / b.scale < 1.5 && b.scale / a.scale < 1.5;
  const moves = { start: opts.moveIn ?? true, end: opts.moveOut ?? true };
  for (const layer of recorded) for (const side of ["start", "end"] as const) {
    const first = side === "start" ? layer.keys?.find(k => k.from === "start") : layer.keys?.findLast(k => k.from === "end");
    if (!first?.rest || opts[side === "start" ? "moveIn" : "moveOut"] !== undefined) continue;
    const part = parts.get(layer.plays as "camera" | "screen");
    // The page taking a recording's place where it doesn't play moves as the shot has it.
    if (!part) continue;
    const here = restAt(part, side === "start" ? from : to, side === "start" ? "in" : "out");
    if (here && !kindred(here, { ...poseOf(layer.transform), ...first.transform } as Pose)) moves[side] = false;
  }
  if (!moves.start && shot.layers.some(l => l.keys?.some(k => k.from === "start" && k.time > 0))) cuts.push("in");
  if (!moves.end && shot.layers.some(l => l.keys?.some(k => k.from === "end" && k.time > 0))) cuts.push("out");

  type Placed = { keys: PoseKey[]; settled: Pose; saved: { keys: PoseKey[]; settled: Pose; source: Size }; mediaId: string; pieces: MediaClip[]; shown: Map<string, ShotBox>; trackIndex: () => number };
  let squeezed = 1;
  const lengthened = (keys: readonly ShotKey[]): number[] => {
    // A shot too short for its moves plays both faster by the same share, and never past one another.
    const inFor = Math.max(0, ...keys.filter(k => k.from === "start").map(k => k.time)), outFor = Math.max(0, ...keys.filter(k => k.from === "end").map(k => k.time));
    const squeeze = Math.min(1, (to - from) / Math.max(1e-6, inFor + outFor));
    squeezed = Math.min(squeezed, squeeze);
    return keys.map(k => k.from === "start" ? from + k.time * squeeze : to - k.time * squeeze);
  };
  /** The keys of a layer this lay plays, each with where it falls on the timeline. */
  const keysOf = (layer: ShotLayer): Array<PoseKey & { own: ShotKey }> => {
    const base = poseOf(layer.transform), keys = (layer.keys ?? []).filter(k => moves[k.from]), times = lengthened(keys);
    return keys.map((own, i) => ({ at: times[i]!, pose: { ...base, ...own.transform } as Pose, ...(own.mask && { mask: own.mask }), ease: own.ease, own }));
  };
  const absolute = (layer: ShotLayer): PoseKey[] => keysOf(layer).map(({ own: _own, ...k }) => k);
  const patchFor = (layer: ShotLayer, clip: MediaClip, keys: readonly PoseKey[], settled: Pose): Record<string, unknown> => {
    const start = clip.timelineIn, end = clipEnd(clip);
    const near = keys.filter((k, i) => k.at > start + 1e-6 && k.at < end - 1e-6 || k.at <= start + 1e-6 && !(keys[i + 1] && keys[i + 1]!.at <= start + 1e-6) || k.at >= end - 1e-6 && !(keys[i - 1] && keys[i - 1]!.at >= end - 1e-6));
    const still = near.length === 0 ? settled : near.every(k => samePose(k.pose, near[0]!.pose)) && !near.some(k => k.mask) ? near[0]!.pose : undefined;
    const resting = still ?? settled;
    return {
      transform: { ...layer.transform, ...resting },
      keyframes: still ? [] : near.map(k => ({ time: Math.round((k.at - start) * 1e6) / 1e6, transform: varying(k.pose, near.length > 1 ? near : keys), ...(k.mask && { mask: k.mask }), ease: k.ease })),
      mask: layer.mask ?? null,
    };
  };

  /** The camera over a page, in the page's place. */
  const coversOf = (place: ShotBox, index: number): ShotBox[] => shot.layers.slice(index + 1).flatMap((l): ShotBox[] => {
    const box = l.plays === "camera" && !l.copy && l.source ? placeOf(poseOf(l.transform), l.mask, l.source, canvas) : undefined, on = box && meet(box, place);
    if (!on || !(on[2] - on[0] > 1e-3 && on[3] - on[1] > 1e-3) || areaOf(on) > 0.9 * areaOf(place)) return [];
    const w = place[2] - place[0], h = place[3] - place[1];
    return [[(on[0] - place[0]) / w, (on[1] - place[1]) / h, (on[2] - place[0]) / w, (on[3] - place[1]) / h]];
  });

  /**
   * A page over one clip of its recording: in the shot's place, and the part of it asked for or already showing. What it
   * moved to by itself is kept, each part fitted to the place, unless the shot moves the place.
   */
  const pageOver = (layer: ShotLayer, index: number, piece: MediaClip, source: Size, keys: readonly PoseKey[], settled: Pose): { keys: PoseKey[]; settled: Pose; part: ShotBox } | undefined => {
    if (!layer.fills || !layer.landed) return undefined;
    const place = layer.landed, across = acrossOf(place, source, canvas), start = piece.timelineIn, end = clipEnd(piece), middle = (start + end) / 2;
    const path = pathOf([piece], start, end);
    const seen = (k: Pick<PathKey, "pose" | "mask">): ShotBox => {
      const there = placeOf(k.pose, k.mask, source, canvas);
      return there ? partIn(meet(boxOf(k.pose, source, canvas), past(there)), k.pose, source, canvas) : WHOLE;
    };
    const still = seen({ pose: poseAt(piece, middle - start), mask: path.findLast(k => k.at <= middle)?.mask ?? piece.mask });
    const asked = opts.page?.({ mediaId: piece.mediaId, of: "recording", ...(covered && index === stand && { covered }), from: start, to: end, source: sourceAt(piece, middle), place, covers: coversOf(place, index), shows: still, across });
    const part = partHolding(asked ?? still, across);
    if (!asked && !keys.length && path.length > 1) return { keys: path.map(k => ({ at: k.at, pose: showing(settled, partHolding(seen(k), across)), ease: k.ease })), settled: showing(settled, part), part };
    return { keys: keys.map(k => ({ ...k, pose: showing(k.pose, part) })), settled: showing(settled, part), part };
  };

  /** What each layer became, by its level in the shot: a page in the recording's place is just over it. */
  const placed = new Map<number, PlacedShot["layers"][number]>();
  const based = new Map<ShotLayerPlays, Placed>();
  let fitted: PlacedShot["fitted"];
  shot.layers.forEach((layer, i) => {
    if (layer.copy || (layer.plays !== "camera" && layer.plays !== "screen")) return;
    const part = parts.get(layer.plays);
    if (!part) return;
    // Laid again over the other recording, it stays whole underneath: the cuts are only to copy it by.
    const source = size(part.mediaId), again = layer.plays === raised || i === stand && untouched;
    let cut = made;
    for (const time of [from, to]) {
      const under = cut.tracks.find(t => t.id === part.trackId)!.clips.find(c => c.kind === "media" && c.mediaId === part.mediaId && visual(c) && plays(c, time));
      if (!under || time <= under.timelineIn + frame / 2 || time >= clipEnd(under) - frame / 2) continue;
      const op: TimelineOp = { op: "splitClip", clipId: under.id, at: time, newClipId: newId("clip") };
      if (again) cut = applyOps(cut, [op]);
      else { run(op); cut = made; }
    }
    const savedSource = layer.source ?? source, held = keysOf(layer), keys = absolute(layer), settledSaved = poseOf(layer.transform);
    const off = layer.plays === "camera" && opts.face && layer.source?.face ? faceOff(layer, { source, face: opts.face }, canvas) : undefined;
    const refit = off && (Math.abs(off.x) > FACE_OFF || Math.abs(off.y) > FACE_OFF || Math.abs(off.size - 1) > FACE_SIZE_OFF)
      ? (pose: Pose) => fitPose(pose, { source: savedSource, face: layer.source!.face! }, { source, face: opts.face! }, canvas, windowOf(layer.mask)) : undefined;
    const settled = refit ? refit(settledSaved) : settledSaved;
    if (refit) fitted = { saved: pick(settledSaved), here: pick(settled), ...(settledSaved.cropLeft + settledSaved.cropRight + settledSaved.cropTop + settledSaved.cropBottom > 0 && { cropped: true }) };
    const newKeys = keys.map((k, n): PoseKey => {
      const { own } = held[n]!;
      const rest = own.rest ? restAt(part, own.from === "start" ? from : to, own.from === "start" ? "in" : "out") : undefined;
      return { ...k, pose: rest ?? (own.rest || !refit ? k.pose : refit(k.pose)) };
    });
    const pieces = cut.tracks.find(t => t.id === part.trackId)!.clips.filter((c): c is MediaClip => c.kind === "media" && c.mediaId === part.mediaId && visual(c) && c.timelineIn >= from - frame / 2 && clipEnd(c) <= to + frame / 2)
      .sort((a, b) => a.timelineIn - b.timelineIn);
    const shown = new Map<string, ShotBox>();
    for (const piece of pieces) {
      const page = pageOver(layer, i, piece, source, newKeys, settled);
      if (page) shown.set(piece.id, page.part);
      if (again) continue;
      const { mask, ...framing } = patchFor(layer, piece, page?.keys ?? newKeys, page?.settled ?? settled), opacity = layer.opacity ?? 1, blendMode = layer.blendMode ?? "normal";
      // Only what the shot changes, so the save reads as the framing it is.
      run({ op: "updateClip", clipId: piece.id, patch: { ...framing, ...((mask || piece.mask) && { mask }), ...(piece.opacity !== opacity && { opacity }), ...((piece.blendMode ?? "normal") !== blendMode && { blendMode }), shot: { id: shot.id, layer: i, recording: true } } });
    }
    based.set(layer.plays, { keys: newKeys, settled, saved: { keys, settled: settledSaved, source: savedSource }, mediaId: part.mediaId, pieces, shown, trackIndex: () => made.tracks.findIndex(t => t.id === part.trackId) });
    if (!again) placed.set(i, { name: layer.name ?? layer.plays, plays: layer.plays, trackId: part.trackId, clipIds: pieces.map(p => p.id) });
  });

  // What a shot laid here before goes, and so does a silent copy of the camera laid by hand: either would double the new one.
  const partTracks = new Set([...parts.values()].map(p => p.trackId));
  const replaced: string[] = [];
  const copies = shot.layers.filter(l => l.copy);
  for (const clip of made.tracks.flatMap(t => t.kind === "video" ? t.clips.filter(c => during(c, from, to) && (!partTracks.has(t.id) || !!c.shot && !c.shot.recording)) : [])) {
    // This shot's own picture, laid before, is what this moment shows still when no other is given.
    if (!given.length && !opts.withoutPictures && clip.shot?.id === shot.id && (paged ? isPage(clip, recording) : shot.layers[clip.shot.layer]?.plays === "picture" && !shot.layers[clip.shot.layer]!.fixed)) continue;
    const laid = clip.shot && !clip.shot.recording || clip.kind === "media" && clip.volume === 0 && copies.some(l => parts.get(l.plays as "camera")?.mediaId === clip.mediaId && !!l.transform.flipX === !!clip.transform?.flipX);
    if (!laid || given.some(p => clip.kind === "media" && p.mediaId === clip.mediaId && !clip.shot)) continue;
    // What it covers past this stretch stays, unless that is only a sliver.
    let id = clip.id;
    if (clip.timelineIn < from - 0.5) { id = newId("clip"); run({ op: "splitClip", clipId: clip.id, at: from, newClipId: id }); }
    if (clipEnd(clip) > to + 0.5) run({ op: "splitClip", clipId: id, at: to, newClipId: newId("clip") });
    run({ op: "removeClip", clipId: id });
    replaced.push(id);
  }

  // This moment's pictures: the ones given, else what is there already and stays.
  const content = paged ? [{ l: pageLayer!, i: stand!, level: stand! + 0.5 }] : shot.layers.map((l, i) => ({ l, i, level: i })).filter(({ l }) => l.plays === "picture" && !l.fixed);
  const isPart = (p: ShotPicture, l: ShotLayer) => p.part?.trim().toLowerCase() === (l.name ?? "Picture").toLowerCase();
  const lost = content.length > 1 ? given.find(p => p.part && !content.some(({ l }) => isPart(p, l))) : undefined;
  if (lost) throw new Error(`“${shot.name}” has no picture called “${lost.part}”. It has ${content.map(({ l }) => `“${l.name ?? "Picture"}”`).join(", ")}.`);
  // The only place takes them all, in turn. With several, each takes the ones that name it, or the next that names none.
  const spare = content.length === 1 ? [] : given.filter(p => (!p.part || !content.length) && !(pageLayer && p.mediaId === recording));
  const forPlace = content.length === 1 ? [given] : content.map(({ l }) => given.filter(p => p.part && isPart(p, l))).map(named => named.length ? named : spare.splice(0, 1));

  const own = new Set<string>([...placed.values()].flatMap(p => p.clipIds));
  const levelOf = (role: ShotLayerPlays) => shot.layers.findIndex(l => l.plays === role && !l.copy);
  const firstRecorded = Math.min(Infinity, ...[...based.keys()].map(levelOf));
  const lowest = () => Math.min(Infinity, ...[...based.values()].map(b => b.trackIndex()));
  const keeps = new Map<number, MediaClip[]>(), taken = new Set<string>();
  content.forEach(({ l: layer, i, level }, place) => {
    if (forPlace[place]!.length || opts.withoutPictures) return;
    const start = from + (layer.begins ?? 0), end = to - (layer.ends ?? 0);
    // Its own picture from an earlier lay, kept as long as it showed: what runs past this stretch stays as it was.
    for (const time of [from, to]) for (const l of layersOf(made)) if (l.clip.shot?.id === shot.id && l.clip.shot.layer === i && !l.clip.shot.recording && l.clip.timelineIn < time - 0.5 && clipEnd(l.clip) > time + 0.5)
      run({ op: "splitClip", clipId: l.clip.id, at: time, newClipId: newId("clip") });
    const mine = (l: Layer) => l.clip.shot?.id === shot.id && l.clip.shot.layer === i;
    const there = layersOf(made).filter((l): l is Layer & { clip: MediaClip } => l.clip.kind === "media" && !own.has(l.clip.id) && !taken.has(l.clip.id) && ![...parts.values()].some(p => p.mediaId === (l.clip as MediaClip).mediaId)
      // Under the camera, only what this shot or this save put there: the recording it covers plays there too.
      && (l.track > lowest() || mine(l) || level < firstRecorded && !!opts.added?.has(l.clip.id)) && during(l.clip, start, end) && l.clip.timelineIn >= from - 0.5 && clipEnd(l.clip) <= to + 0.5);
    // Then what this save has just put there, then whatever is there, when that is one picture for each place.
    const before = there.filter(mine), added = there.filter(l => opts.added?.has(l.clip.id));
    const meant = before.length ? before : added.length ? added : there, tracks = [...new Set(meant.map(l => l.track))];
    if (tracks.length > content.length - place) throw new Error(`“${shot.name}” shows ${content.length > 1 ? `${content.length} pictures` : "one picture"} and there are ${tracks.length} over ${from.toFixed(2)}–${to.toFixed(2)} s: ${
      meant.map(l => `${name(l.clip.mediaId)} at ${l.clip.timelineIn.toFixed(2)}–${clipEnd(l.clip).toFixed(2)} s`).join(", ")}. Give its mediaId in \`pictures\`.`);
    const kept = meant.filter(l => l.track === tracks[0]).map(l => l.clip);
    kept.forEach(c => taken.add(c.id));
    if (kept.length) keeps.set(level, kept);
  });

  // Every other layer goes on a track in the shot's order: one with room over the stretch, else a new one.
  const indexOf = (trackId: string) => made.tracks.findIndex(t => t.id === trackId);
  /** The tracks each layer is on, by its level: the next one goes over those of every level below it and under those above. */
  const levels = new Map<number, Set<string>>([...based.keys()].map(role => [levelOf(role), new Set([parts.get(role as "camera" | "screen")!.trackId])]));
  const trackOf = (c: Clip) => made.tracks.find(t => t.clips.some(k => k.id === c.id))!.id;
  /** A page laid before the recording was put over it: it goes over that one again, where the shot has it. */
  const sunk = (c: Clip) => paged && parts.has("screen") && indexOf(trackOf(c)) < indexOf(parts.get("screen")!.trackId);
  for (const [level, clips] of keeps) if (!clips.some(sunk)) levels.set(level, new Set(clips.map(trackOf)));
  const levelsOf = (which: (level: number) => boolean) => [...levels].filter(([level]) => which(level)).flatMap(([, tracks]) => [...tracks].map(indexOf));
  /** The highest track under the recordings with a picture of its own there: what goes under the camera still goes over that. */
  const shownBelow = () => made.tracks.reduce((top, t, n) => n < lowest() && t.kind === "video" && !t.hidden && !partTracks.has(t.id) && ![...levels.values()].some(tracks => tracks.has(t.id))
    && t.clips.some(c => visual(c) && !own.has(c.id) && during(c, from, to)) ? n : top, -1);
  const free = (index: number, start: number, end: number) => {
    const t = made.tracks[index]!;
    return t.kind === "video" && !t.hidden && !partTracks.has(t.id) && !t.effects?.length && !t.clips.some(c => during(c, start, end));
  };
  const trackFor = (level: number, start: number, end: number, label: string): string => {
    // The next layer up the shot is a ceiling: a copy under the camera stays under it. One laid again over the rest has none of its own yet.
    const ceiling = Math.min(made.tracks.length, ...levelsOf(n => n > level && !(raised && n === levelOf(raised))));
    // A page goes over every picture the video has there under the next layer: one between it and the camera would hide it.
    const shown = paged && level === stand! + 0.5 ? made.tracks.findLastIndex((t, n) => n < ceiling && t.kind === "video" && !t.hidden && !partTracks.has(t.id) && t.clips.some(c => visual(c) && !own.has(c.id) && during(c, from, to))) : -1;
    const under = level < firstRecorded, floor = Math.max(-1, shown, ...levelsOf(n => n < level), ...(under ? [shownBelow()] : []));
    let found: string | undefined;
    for (let n = floor + 1; n < ceiling && !found; n++) if (free(n, start, end)) found = made.tracks[n]!.id;
    if (!found) {
      const track = makeTrack("video", label);
      run({ op: "addTrack", track, index: under ? Math.min(lowest(), ceiling) : Math.min(floor + 1, made.tracks.length) });
      found = track.id;
    }
    levels.set(level, new Set([...levels.get(level) ?? [], found]));
    return found;
  };

  const lengths: PlacedShot["lengths"] = [], landed: PlacedShot["landed"] = [], shared: PlacedShot["shared"] = [], noTime: string[] = [], empty: string[] = [];
  /** The layers bottom first, a page just over the recording whose place it takes. */
  const order = shot.layers.flatMap((layer, i) => [{ layer, i, level: i }, ...(paged && i === stand ? [{ layer: pageLayer!, i, level: i + 0.5 }] : [])]);
  order.forEach(({ layer, i, level }) => {
    if (placed.has(level) || covered && level === stand) return;
    const start = from + (layer.begins ?? 0), end = to - (layer.ends ?? 0);
    const label = layer.name ?? "Picture";
    if ((layer.plays === "color" || layer.fixed) && end - start < frame * 2) { noTime.push(label); return; }
    if (layer.plays === "camera" || layer.plays === "screen") {
      const base = based.get(layer.plays);
      if (!base) return;
      const keys = absolute(layer), settledSaved = poseOf(layer.transform);
      // A copy cropped as its recording is keeps its place beside it; one framed some other way keeps the shot's numbers.
      const tied = (["cropLeft", "cropRight", "cropTop", "cropBottom"] as const).every(c => Math.abs(settledSaved[c] - base.saved.settled[c]) < 1e-3);
      const follow = (pose: Pose, was: Pose, now: Pose): Pose => {
        if (!tied) return pose;
        const a = boxOf(was, base.saved.source, canvas), b = boxOf(now, size(base.mediaId), canvas), ratio = pose.scale / was.scale;
        return roundPose({ ...now, x: now.x + (pose.x - was.x) / (a[2] - a[0]) * (b[2] - b[0]), y: now.y + (pose.y - was.y) / (a[3] - a[1]) * (b[3] - b[1]), scale: now.scale * ratio, rotation: pose.rotation - was.rotation + now.rotation });
      };
      const at = (list: PoseKey[], time: number, settled: Pose) => list.length ? alongKeys(list, time) : settled;
      const newKeys = keys.map(k => ({ ...k, pose: follow(k.pose, at(base.saved.keys, k.at, base.saved.settled), at(base.keys, k.at, base.settled)) }));
      const settled = follow(settledSaved, base.saved.settled, base.settled);
      const trackId = trackFor(level, from, to, label), ids: string[] = [];
      base.pieces.forEach((piece, n) => {
        const now = made.tracks.flatMap(t => t.clips).find(c => c.id === piece.id) as MediaClip | undefined ?? piece;
        const clip: MediaClip = {
          ...makeMediaClip(piece.mediaId, piece.sourceIn, piece.sourceOut, piece.timelineIn, { volume: 0, speed: piece.speed, label, shot: { id: shot.id, layer: i } }),
          ...(piece.speedKeyframes && { speedKeyframes: piece.speedKeyframes }), ...(piece.reverse && { reverse: true }), ...(piece.freezeFrame && { freezeFrame: true }),
          effects: [...now.effects, ...layer.effects ?? []], opacity: layer.opacity ?? 1, ...(layer.blendMode && { blendMode: layer.blendMode }),
          videoFadeIn: n === 0 ? layer.fadeIn ?? 0 : 0, videoFadeOut: n === base.pieces.length - 1 ? layer.fadeOut ?? 0 : 0,
        };
        // A second picture of a page shows the part the first does, in its own place.
        const beside = layer.fills && layer.landed ? base.shown.get(piece.id) : undefined, part = beside && partHolding(beside, acrossOf(layer.landed!, size(base.mediaId), canvas));
        const { mask, keyframes, transform } = part ? patchFor(layer, clip, keys.map(k => ({ ...k, pose: showing(k.pose, part) })), showing(settledSaved, part)) : patchFor(layer, clip, newKeys, settled);
        run({ op: "addClip", trackId, clip: { ...clip, transform: transform as Transform, ...((keyframes as unknown[]).length ? { keyframes: keyframes as MediaClip["keyframes"] } : {}), ...(mask ? { mask: mask as ClipMask } : {}) } });
        ids.push(clip.id);
      });
      placed.set(level, { name: label, plays: layer.plays, trackId, clipIds: ids });
      ids.forEach(id => own.add(id));
      return;
    }
    if (layer.plays === "color") {
      const trackId = trackFor(level, start, end, label), id = newId("clip");
      run({ op: "addClip", trackId, clip: { id, kind: "color", timelineIn: start, timelineOut: end, color: layer.color ?? "#000000", transform: layer.transform, enabled: true, opacity: layer.opacity ?? 1, label, shot: { id: shot.id, layer: i }, ...(layer.mask && { mask: layer.mask }), ...(layer.blendMode && { blendMode: layer.blendMode }) } });
      placed.set(level, { name: label, plays: "color", trackId, clipIds: [id] });
      own.add(id);
      return;
    }
    const keys = absolute(layer), settled = poseOf(layer.transform);
    /** The shot's place and move for one picture, kept by the edge the saved one sat at when this one is another size. */
    const placeFor = (mediaId: string, asset: MediaAsset, a: number, b: number, existing?: MediaClip): [PoseKey[], Pose] => {
      if (layer.fills && layer.landed) {
        const across = acrossOf(layer.landed, size(mediaId), canvas), was = existing?.shot?.id === shot.id ? existing.transform : undefined;
        const shows: ShotBox = was ? [was.cropLeft, was.cropTop, 1 - was.cropRight, 1 - was.cropBottom] : WHOLE;
        const part = partHolding(opts.page?.({ mediaId, of: layer === pageLayer ? "page" : "picture", from: a, to: b, source: (b - a) / 2, place: layer.landed, covers: coversOf(layer.landed, i), shows, across }) ?? shows, across);
        return [keys.map(k => ({ ...k, pose: showing(k.pose, part) })), showing(settled, part)];
      }
      const box = layer.fixed ? undefined : landedBox(asset.graphic?.box, settled);
      if (!box) return [keys, settled];
      const dx = layer.landed ? keepPlace([layer.landed[0], layer.landed[2]], [box[0], box[2]]) : 0, dy = layer.landed ? keepPlace([layer.landed[1], layer.landed[3]], [box[1], box[3]]) : 0;
      const here: ShotBox = [r4(box[0] + dx), r4(box[1] + dy), r4(box[2] + dx), r4(box[3] + dy)];
      landed.push({ mediaId, box: here, ...(layer.landed && { saved: layer.landed }), past: [here[0] < -0.002 && "left" as const, here[1] < -0.002 && "top" as const, here[2] > 1.002 && "right" as const, here[3] > 1.002 && "bottom" as const].filter(side => side !== false) });
      const shifted = (pose: Pose): Pose => ({ ...pose, x: r4(pose.x + dx), y: r4(pose.y + dy) });
      return dx || dy ? [keys.map(k => ({ ...k, pose: shifted(k.pose) })), shifted(settled)] : [keys, settled];
    };
    const lay = (mediaId: string, a: number, b: number, { existing, beside, skip = 0 }: { existing?: MediaClip; beside?: string; skip?: number } = {}): { trackId: string; id: string } => {
      const asset = assets.get(mediaId);
      if (!asset) throw new Error(`Media ${mediaId} is not in this project. graphic_render returns the id of a picture it drew.`);
      if (asset.kind === "audio") throw new Error(`${name(mediaId)} is a sound, not a picture.`);
      const [path, rests] = placeFor(mediaId, asset, a, b, existing);
      if (existing) {
        run({ op: "updateClip", clipId: existing.id, patch: { ...patchFor(layer, existing, path, rests), opacity: layer.opacity ?? 1, shot: { id: shot.id, layer: i } } });
        return { trackId: made.tracks.find(t => t.clips.some(c => c.id === existing.id))!.id, id: existing.id };
      }
      const lasts = asset.kind === "image" ? Infinity : (asset.duration || asset.graphic?.duration || Infinity) - skip;
      const place = b - a, length = Math.min(place, lasts);
      if (!layer.fixed && Math.abs(lasts - place) > frame * 2 && Number.isFinite(lasts)) lengths.push({ mediaId, lasts: r4(lasts), place: r4(place) });
      // A picture is drawn in whole frames, so it can end a hair before its place does, and the shot played bare for a
      // frame between two cards that were given the same time (2026-12-15). Slowed by that hair, it fills its place.
      const fills = place - length <= frame * 2, until = fills ? b : a + length;
      // Pictures that follow one another share a track.
      const next = beside === undefined ? -1 : made.tracks.findIndex(t => t.id === beside);
      const trackId = next >= 0 && free(next, a, until) ? beside! : trackFor(level, a, until, label);
      const clip = makeMediaClip(mediaId, skip, skip + length, a, { ...(fills && length < place && { speed: length / place }), volume: asset.hasAudio ? 1 : 0, opacity: layer.opacity ?? 1, videoFadeIn: layer.fadeIn ?? 0, videoFadeOut: layer.fadeOut ?? 0,
        effects: [...layer.effects ?? []], label: layer.fixed ? label : asset.name.replace(/\.[a-z0-9]{2,4}$/i, ""), shot: { id: shot.id, layer: i, ...(layer.fixed && { fixed: true }) }, ...(layer.blendMode && { blendMode: layer.blendMode }) });
      const { mask, keyframes, transform } = patchFor(layer, clip, path, rests);
      run({ op: "addClip", trackId, clip: { ...clip, transform: transform as Transform, ...((keyframes as unknown[]).length ? { keyframes: keyframes as MediaClip["keyframes"] } : {}), ...(mask ? { mask: mask as ClipMask } : {}) } });
      return { trackId, id: clip.id };
    };
    if (layer.fixed) {
      const drawn = opts.drawn?.[i];
      if (!drawn) return;
      const { trackId, id } = lay(drawn.mediaId, start, end, { skip: drawn.from });
      placed.set(level, { name: label, plays: "picture", trackId, clipIds: [id] });
      own.add(id);
      return;
    }
    const pictures = forPlace[content.findIndex(c => c.level === level)]!;
    if (opts.withoutPictures && !pictures.length) return;
    const ids: string[] = [];
    let trackId = "";
    if (pictures.length) for (const { mediaId, a, b, shared: told } of spansOf(pictures, start, end)) {
      if (told) shared.push({ mediaId, from: r4(a) });
      // In its own turn the recording shows, under the pages.
      if (paged && mediaId === recording) continue;
      const laid = lay(mediaId, a, b, { beside: trackId || undefined });
      trackId ||= laid.trackId;
      ids.push(laid.id);
    }
    else {
      const kept = keeps.get(level) ?? [];
      for (const clip of kept) {
        if (sunk(clip)) run({ op: "moveClip", clipId: clip.id, timelineIn: clip.timelineIn, trackId: trackId && free(indexOf(trackId), clip.timelineIn, clipEnd(clip)) ? trackId : trackFor(level, clip.timelineIn, clipEnd(clip), label) });
        const laid = lay(clip.mediaId, clip.timelineIn, clipEnd(clip), { existing: clip });
        trackId ||= laid.trackId;
        ids.push(laid.id);
      }
      const last = kept.at(-1), asset = last && assets.get(last.mediaId), lasts = last && clipEnd(last) - kept[0]!.timelineIn;
      // Cut off before its own end, or up for only part of the place: its way out no longer falls where the shot ends.
      const ownEnd = last && asset && asset.kind !== "image" && last.sourceOut < (asset.duration || asset.graphic?.duration || 0) - frame * 2;
      if (last && (ownEnd || end - start - lasts! > frame * 2)) lengths.push({ mediaId: last.mediaId, lasts: r4(ownEnd ? asset.duration || asset.graphic!.duration! : lasts!), place: r4(end - start) });
    }
    if (!ids.length && opts.emptyPlaces) { empty.push(label); return; }
    if (!ids.length) throw new Error(`“${shot.name}” shows a picture (${label}). Draw it with graphic_render and give its mediaId in \`pictures\`, or pass withoutVisual: true where its place is meant to be empty.`);
    placed.set(level, { name: label, plays: "picture", trackId, clipIds: ids });
    ids.forEach(id => own.add(id));
  });

  const alsoOver = layersOf(made).filter(l => l.track > lowest() && !own.has(l.clip.id) && during(l.clip, from, to) && !partTracks.has(made.tracks[l.track]!.id))
    .map(l => ({ clipId: l.clip.id, ...(l.clip.kind === "media" && { mediaId: l.clip.mediaId }), from: r4(Math.max(from, l.clip.timelineIn)), to: r4(Math.min(to, clipEnd(l.clip))) }));
  return { ops, timeline: made, from: r4(from), to: r4(to), layers: [...placed].sort(([a], [b]) => a - b).map(([, layer]) => layer), cuts, replaced, ...(fitted && { fitted }), alsoOver, lengths, landed, shared, noPlace: spare.map(p => p.mediaId), noTime, empty, ...(squeezed < 0.99 && { faster: Math.round(10 / squeezed) / 10 }) };
}

/** What tells whether a video still has a look: its recordings where they settled, and how its pictures sat beside them. A page is only there or not: which part of it shows isn't the look. */
export const ShotLook = z.array(z.object({ mediaId: Id.optional(), pose: z.record(z.number()) }));
export type ShotLook = z.infer<typeof ShotLook>;

export const lookOf = ({ layers, played }: Pick<ShotReading, "layers" | "played">): ShotLook => {
  // Beside the camera a page drawn for the moment may be drawn again: another in its place is the same look.
  const beside = layers.some(l => l.plays === "camera" && !l.copy);
  return layers.flatMap((l, i) => l.plays === "color" || l.copy || l.fixed ? []
    : [{ ...(l.plays !== "picture" && !(played[i]!.page && beside) && { mediaId: played[i]!.mediaId }), pose: l.fills ? {} : played[i]!.pose ?? poseOf(l.transform) }]);
};

/** Whether a video still shows a look anywhere: the recording settles in that framing, with a picture where each of its own sat. A card redrawn with other words is the same look. */
export function showsLook(timeline: Timeline, look: ShotLook): boolean {
  const recordings = new Set(look.flatMap(l => l.mediaId ?? [])), layers = layersOf(timeline).flatMap(l => l.clip.kind === "media" ? [l.clip] : []);
  const settles = (clip: MediaClip, pose: ShotLook[number]["pose"]) => {
    const is = (here: Pose) => POSE.every(p => pose[p] === undefined || Math.abs(here[p] - pose[p]!) <= 1e-3);
    const stops = [0, ...(clip.keyframes ?? []).map(k => k.time).sort((a, b) => a - b)].map(t => poseAt(clip, t));
    // A slow push is read partway: between two framings every part of it has gone the same share of its way.
    return stops.some(is) || stops.some((a, i) => {
      const b = stops[i + 1], widest = b && POSE.filter(p => pose[p] !== undefined).sort((p, q) => Math.abs(b[q] - a[q]) - Math.abs(b[p] - a[p]))[0];
      if (!b || !widest || Math.abs(b[widest] - a[widest]) < 1e-3) return false;
      const share = (pose[widest]! - a[widest]) / (b[widest] - a[widest]);
      return share > 0 && share < 1 && is(Object.fromEntries(POSE.map(p => [p, a[p] + (b[p] - a[p]) * share])) as Pose);
    });
  };
  // The camera first: where it sits is the look, and a page under it only has to be there.
  const [base, ...others] = look.filter(l => l.mediaId).sort((a, b) => Object.keys(b.pose).length - Object.keys(a.pose).length), pictures = look.filter(l => !l.mediaId);
  if (!base) return false;
  return layers.some(clip => clip.mediaId === base.mediaId && settles(clip, base.pose)
    && [...others, ...pictures].every(l => layers.some(c => (l.mediaId ? c.mediaId === l.mediaId : !recordings.has(c.mediaId)) && during(c, clip.timelineIn, clipEnd(clip)) && settles(c, l.pose))));
}

type ShotParts = { layers: readonly ShotLayer[]; designs?: ReadonlyArray<{ id: string; html?: string }> };
const blank = (v: string | undefined) => !v?.trim();

/** Whether a card sits where another did: the same framing, or by the same edge where it is another size. */
function sitsAlike(a: ShotLayer, b: ShotLayer): boolean {
  if (a.fills && b.fills && a.landed && b.landed) return sameBox(a.landed, b.landed, 0.004);
  const p = poseOf(a.transform), q = poseOf(b.transform);
  if (samePose(p, q, 2e-3)) return true;
  if (a.plays !== "picture" || !a.landed || !b.landed || Math.abs(p.scale - q.scale) > 2e-3) return false;
  const by = (i: 0 | 1) => {
    const was = [a.landed![i], a.landed![i + 2]!] as const, now = [b.landed![i], b.landed![i + 2]!] as const;
    return Math.abs((was[1] - was[0]) - (now[1] - now[0])) >= 0.005 && Math.abs(keepPlace(was, now)) < 0.004 || Math.abs(was[0] - now[0]) < 0.004;
  };
  return by(0) && by(1);
}

/** Whether two shots look the same: the same layers, sitting and set alike, each picture drawn by the same page. A setting only one of them gives is that use's own. */
export function sameShotLook(a: ShotParts, b: ShotParts): boolean {
  const own = (s: ShotParts) => s.layers.filter(l => !l.fixed), page = (s: ShotParts, l: ShotLayer) => s.designs?.find(d => d.id === l.graphicId)?.html;
  const x = own(a), y = own(b);
  return x.length === y.length && x.every((l, i) => {
    const m = y[i]!;
    return l.plays === m.plays && !!l.copy === !!m.copy && sitsAlike(l, m) && page(a, l) === page(b, m)
      && Object.entries(l.fields ?? {}).every(([k, v]) => blank(v) || blank(m.fields?.[k]) || v === m.fields![k]);
  });
}

/**
 * A saved shot's new look, read from a place it was laid: what that place left out isn't part of the change. Where the
 * video cut straight in or out, the shot keeps its moves, to and from where it settles now, and a setting the shot
 * leaves open stays open.
 */
export function renewShot<T extends { layers: ShotLayer[] }>(old: Pick<SavedShot, "layers">, read: T): T {
  if (old.layers.length !== read.layers.length || old.layers.some((l, i) => l.plays !== read.layers[i]!.plays || !!l.copy !== !!read.layers[i]!.copy)) return read;
  return { ...read, layers: read.layers.map((now, i) => {
    const was = old.layers[i]!, a = poseOf(was.transform), b = poseOf(now.transform);
    const moves = (keys: readonly ShotKey[] | undefined, from: ShotKey["from"]) => (keys ?? []).filter(k => k.from === from);
    // A key of the old move sits as far from where the shot settles as it did, unless it is the video's own framing.
    const kept = (from: ShotKey["from"]) => moves(now.keys, from).length > 1 || moves(was.keys, from).length < 2 ? moves(now.keys, from) : moves(was.keys, from)
      .map(k => k.rest ? k : { ...k, transform: Object.fromEntries(Object.entries(k.transform ?? {}).map(([p, v]) => [p, r4(v as number + b[p as keyof Pose] - a[p as keyof Pose])])) as ShotKey["transform"] });
    const keys = [...kept("start"), ...kept("end")];
    const fields = now.fields && Object.fromEntries(Object.entries(now.fields).map(([k, v]) => [k, was.fields && k in was.fields && blank(was.fields[k]) ? "" : v]));
    const { keys: _keys, begins: _begins, ends: _ends, ...rest } = now;
    return { ...rest, ...(keys.length && { keys }), ...(fields && { fields }),
      ...((now.begins ?? was.begins) && { begins: now.begins ?? was.begins }), ...((now.ends ?? was.ends) && { ends: now.ends ?? was.ends }) };
  }) };
}

const pick = (p: Pose) => ({ x: p.x, y: p.y, scale: p.scale });

/** What a shot is, in a line the model reads before it looks at the picture: each layer's place and move. */
export function describeShot(shot: Pick<SavedShot, "layers" | "duration" | "canvas">): string[] {
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  return shot.layers.map(l => {
    const size = l.source ?? shot.canvas, pose = poseOf(l.transform), box = l.landed ?? boxOf(pose, size, shot.canvas);
    const seen: ShotBox = [Math.max(0, box[0]), Math.max(0, box[1]), Math.min(1, box[2]), Math.min(1, box[3])];
    const whole = seen[0] <= 0.005 && seen[1] <= 0.005 && seen[2] >= 0.995 && seen[3] >= 0.995;
    const inFor = l.keys?.filter(k => k.from === "start").map(k => k.time) ?? [], outFor = l.keys?.filter(k => k.from === "end").map(k => k.time) ?? [];
    const moves = [inFor.length > 1 && `moves in over ${r4(Math.max(...inFor) - Math.min(...inFor))} s`, outFor.length > 1 && `out over ${r4(Math.max(...outFor) - Math.min(...outFor))} s`].filter(Boolean).join(", ");
    const face = l.plays === "camera" && !l.copy && l.source?.face ? mapOf(pose, l.source, shot.canvas) : undefined;
    const at = face && `face at ${pct(face.bx + face.ax * (l.source!.face![0] + l.source!.face![2]) / 2)} across, ${pct(face.by + face.ay * (l.source!.face![1] + l.source!.face![3]) / 2)} down`;
    const place = l.plays === "picture" && !l.graphicId && whole ? "over the whole video" : whole ? "fills the video" : `at ${pct(seen[0])}–${pct(seen[2])} across, ${pct(seen[1])}–${pct(seen[3])} down`;
    return [l.name ?? l.plays, l.copy ? `a ${l.transform.flipX ? "mirrored " : ""}copy beside it, laid by Scarlet` : l.fixed ? "drawn by Scarlet" : place, at, moves].filter(Boolean).join(", ");
  });
}

/**
 * Source seconds of a recording to look for the presenter in: the same ones each time, so every use of a shot in a video
 * is fitted alike. Whole minutes: faces are read a minute at a time, so a shorter look would cost as much and tell less.
 */
export function faceStretches(duration: number, count = 5, seconds = 60): Array<{ from: number; to: number }> {
  if (duration <= count * seconds) return [{ from: 0, to: duration }];
  return Array.from({ length: count }, (_, i) => {
    const from = Math.floor((i + 0.5) * duration / count / seconds) * seconds;
    return { from, to: Math.min(duration, from + seconds) };
  });
}

/**
 * The presenter's usual face box in a recording, from the faces found in the `looked` seconds of it: undefined with
 * nobody in it, two people sharing it, or a face that only comes by, as a picture on a page in a screen recording does.
 */
export function usualFace(spans: ReadonlyArray<{ start: number; end: number; box: readonly number[] }>, looked: number): ShotBox | undefined {
  // The same presenter is found again after every look away, so people are told apart by where they sit.
  const total = spans.reduce((n, s) => n + s.end - s.start, 0);
  if (!(total > 0)) return undefined;
  const middle = (p: 0 | 1 | 2 | 3) => {
    const sorted = [...spans].sort((a, b) => a.box[p]! - b.box[p]!);
    let seen = 0;
    for (const s of sorted) if ((seen += s.end - s.start) >= total / 2) return s.box[p]!;
    return sorted.at(-1)!.box[p]!;
  };
  const box: ShotBox = [r4(middle(0)), r4(middle(1)), r4(middle(2)), r4(middle(3))];
  const here = spans.filter(s => Math.abs((s.box[0]! + s.box[2]!) / 2 - (box[0] + box[2]) / 2) <= 1.5 * (box[2] - box[0])).reduce((n, s) => n + s.end - s.start, 0);
  return here < looked / 2 || total - here > total / 4 || !(box[2] > box[0] && box[3] > box[1]) ? undefined : box;
}

/** The source second a recording plays at a timeline moment, for a picture of the shot. */
export const shotSourceTime = (clip: MediaClip, at: number) => sourceAt(clip, at);
