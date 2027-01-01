/**
 * Pure filter-graph building blocks: clip placement, timing helpers, color
 * normalization, atempo factoring, keyframed transforms (position, scale,
 * rotation, crop), custom easing curves, and canvas-space animated masks.
 */
import {
  ClipMask as ClipMaskSchema,
  Transform as TransformSchema,
  clipEnd,
  cubicBezierAt,
  eased,
  isExtendedEase,
  parseColor,
} from "@scarlet/timeline";
import type {
  Clip,
  ClipMask,
  Effect,
  KeyframeEase,
  LayerShadow,
  MaskShape,
  MediaAsset,
  MediaClip,
  SourceWindow,
  SpeedRampSlice,
  TimeRange,
  Track,
  Transform,
  TransformKeyframe,
} from "@scarlet/timeline";
import { repeatCoverageAlpha, roundedCornersFilter } from "./alpha.js";
import { hasPixelSizedEffect } from "./effects.js";
import { even, fnum, hasFilter } from "./exec.js";
import { segments } from "./grade.js";
import { isMovingAsset, parseRate } from "./probe.js";

/** Where a clip sits inside the render range. */
export interface Placement {
  /** Clip-local time at the first visible frame (>0 when the range starts mid-clip). */
  local0: number;
  /** Output time of the first visible frame. */
  pos: number;
  /** Visible duration. */
  vis: number;
  /** Full clip duration on the timeline. */
  clipDur: number;
}

/** An edge within a millisecond of a frame is on it, as on the timeline. Times are written to six decimals,
 * so a start written as 0.666667 is a hair after its own frame at 20/30 s, and an end written as 0.5 is on
 * the first frame past it. Testing a millisecond early puts both frames on the right side. */
export const FRAME_SLACK = 0.001;

/**
 * Containers whose clock ticks once a frame, where most tick thousands of times a second: FFmpeg reads an AVI, an MXF
 * and an Ogg video on a clock of 1/30 s or 1001/30000 s at those rates. A file's clock is not on its record, so its
 * name says so to the cache key.
 */
export const FRAME_CLOCKED = /\.(avi|mxf|ogv)$/i;

/**
 * The part of a frame from which a tick of a file's clock is long enough to matter where a take is moved by whole ticks.
 * The graph reads the clock in the file: a movie's own app can have it count frames too.
 */
export const COARSE_TICK = 0.25;

/** The same intersection and minimum span must drive both the graph and its cache key. */
export function clipPlacement(clip: Clip, range: TimeRange, minimum: number): Placement | undefined {
  const end = clipEnd(clip);
  const a = Math.max(clip.timelineIn, range.start);
  const b = Math.min(end, range.end);
  if (b - a < minimum) return undefined;
  return { local0: a - clip.timelineIn, pos: a - range.start, vis: b - a, clipDur: end - clip.timelineIn };
}

/**
 * How long before its clip a fade-out begins, once a cut has left the clip shorter than the fade. The fade goes on from
 * partway down and still ends at nothing with the clip. Within a millisecond the two begin together.
 */
export function fadeOutLead(fadeOut: number, clipDur: number): number {
  return fadeOut - clipDur > 0.001 ? fadeOut - clipDur : 0;
}

/** Plain clips can run entirely in segment time after the input seek. Keeping
 * their old clip origin would introduce two unnecessary PTS rounding steps. */
export function videoClockStart(
  clip: Pick<MediaClip, "keyframes" | "videoFadeIn" | "videoFadeOut" | "effects">,
  localStart: number,
  extraEffects?: readonly { enabled?: boolean }[],
): number {
  return clip.keyframes?.length || clip.videoFadeIn || clip.videoFadeOut ||
    clip.effects.some(effect => effect.enabled) || extraEffects?.some(effect => effect.enabled !== false)
    ? localStart : 0;
}

/**
 * Smallest source picture that preserves the layer at this canvas size. Pixel-sized effects run before scaling,
 * so they need the original. A border or shadow is drawn after fitting the layer, in canvas pixels, and a
 * colour adjustment or sound effect can use the same picture on a clip as on its track. A clip that moves or zooms
 * (keyframes) needs its closest pose's picture: the copy is the same picture at every pose, only smaller.
 */
export function proxyHeightForClip(clip: MediaClip, asset: MediaAsset, width: number, height: number, trackEffects?: readonly Effect[]): number | undefined {
  if (!asset.width || !asset.height || hasPixelSizedEffect(clip.effects) || hasPixelSizedEffect(trackEffects) ||
      clip.reverse || clip.speedKeyframes?.length) return;
  if (clip.freezeFrame) {
    // A seek on the boundary of two pictures can pick a different one once the timestamp is rounded
    // to the recording's millisecond clock and again in the copy. Never hold that ambiguity for the
    // whole freeze. Keep the original for unknown clocks and near a frame boundary (except frame 0).
    const clock = asset.previewClock, rate = asset.fps;
    if (!rate || clock?.startPts !== 0 || clock.videoStart !== 0 || parseRate(clock.frameRate) !== rate) return;
    const tick = clip.sourceIn * rate;
    if (clip.sourceIn !== 0 && Math.abs(tick - Math.round(tick)) <= 0.002 * rate) return;
  }
  const poses = [clip.transform, ...(clip.keyframes ?? []).map(key => ({ ...clip.transform, ...key.transform }))];
  let needed = 0;
  for (const t of poses) {
    // Crops that add up to the whole frame or more leave the 1 percent the render draws (`transformChain`), not less.
    const croppedWidth = Math.max(0.01, 1 - (t?.cropLeft ?? 0) - (t?.cropRight ?? 0));
    const croppedHeight = Math.max(0.01, 1 - (t?.cropTop ?? 0) - (t?.cropBottom ?? 0));
    needed = Math.max(needed, Math.ceil(Math.min(height / croppedHeight, width * asset.height / (asset.width * croppedWidth)) * Math.abs(t?.scale ?? 1)));
  }
  return needed;
}

/**
 * How far a moving preview may stretch a source's preview copy rather than read the original. A punch-in or a crop
 * asks for a little more picture than the preview's own height, and the copy is made at that height, so every zoomed
 * or cropped shot was read from the 4K camera original (on 2026-12-05 a 2% crop was enough).
 * A third more is a soft punch-in in the player, gone in the export; a still the editor or Scarlet inspects keeps
 * asking for the full picture.
 */
export const PREVIEW_COPY_STRETCH = 1.35;

/** The smallest preview copy a moving preview reads for a layer that needs `needed` lines (`proxyHeightForClip`). */
export function previewCopyHeight(needed: number): number {
  return Math.ceil(needed / PREVIEW_COPY_STRETCH);
}

/** Whether a placed clip has a frame of the range to draw. One there for half a frame or more always did. A shorter
 * one does when a frame's time falls inside it: a take that runs a fraction of a frame into a section is still the
 * picture on the section's first frame, which the take after it does not draw. A still's length is counted in whole
 * frames, so less than half of one is none of it, unless another picture starts there (`endsAtCut`). The graph and
 * its cache key share this. */
export function holdsFrame(p: Placement, fps: number, still = false): boolean {
  return p.vis >= 0.5 / fps || (!still && Math.ceil((p.pos - FRAME_SLACK) * fps) / fps < p.pos + p.vis - FRAME_SLACK);
}

/** Whether another picture, on any track, starts partway into the frame this clip ends in, and so shows from the next. */
export function endsAtCut(clip: Clip, tracks: readonly Track[], fps: number): boolean {
  const next = (seconds: number) => Math.ceil((seconds - FRAME_SLACK) * fps);
  const end = next(clipEnd(clip));
  return tracks.some(track => track.kind === "video" && !track.hidden && track.clips.some(other =>
    other !== clip && other.enabled !== false && next(other.timelineIn) === end && other.timelineIn < end / fps));
}

/** Whether a photo, a held frame or a colour card runs out before a frame that is still its own. It starts on the
 * nearest frame and lasts a whole number of them (a card's rounded up), so one that ends partway into a frame can have
 * no picture there. The frame is its own when it holds half of it, or when another picture starts at its end (`atCut`):
 * what is beneath would flash between the two. The graph, the Mac's renderer and the cache key share this. */
export function stopsShort(p: Placement, fps: number, atCut: boolean, card = false): boolean {
  const length = Number(fnum(p.vis)) * fps, end = (p.pos + p.vis) * fps;
  const drawn = Math.round(Number(fnum(p.pos)) * fps) + (card ? Math.ceil(length) : Math.round(length));
  return drawn < (atCut ? Math.ceil(end - FRAME_SLACK * fps) : Math.round(end));
}

/** Whether a placed clip ends a little way into a frame of its own: more than `FRAME_SLACK` past the frame's time and
 * less than half a frame. Footage drawn filled to the project's frames used to end on the frame nearest its end, which
 * left that frame without its picture. The graph's cache key uses this to set those sections apart. */
export function endsJustPastFrame(p: Placement, fps: number): boolean {
  const end = p.pos + p.vis;
  const last = Math.ceil((end - FRAME_SLACK) * fps) - 1;
  return last >= 0 && last / fps >= p.pos - FRAME_SLACK && end - last / fps < 0.5 / fps;
}

/** Whether a placed clip ends inside `FRAME_SLACK` past a frame tick (`0 < end - k/fps <= FRAME_SLACK`).
 * Before overlays shared a half-open `[pos - FRAME_SLACK, pos + vis - FRAME_SLACK)` window, an unfilled overlay
 * kept its raw `end` (and a filled one used inclusive `between`), so a clip ending here stayed drawn on frame `k`
 * after the next clip had already started. The graph's cache key uses this to set only those sections apart. */
export function endsWithinFrameSlack(p: Placement, fps: number): boolean {
  const end = p.pos + p.vis;
  if (!(end > 0)) return false;
  const tick = Math.floor(end * fps + 1e-9);
  const past = end - tick / fps;
  return tick >= 0 && past > 1e-6 && past <= FRAME_SLACK + 1e-6;
}

/** Whether a span of sound, written as it is passed to ffmpeg, is a sample or more. ffmpeg reads a length of no
 * samples as no limit, and the clip would play on to the end of the range. The graph and its cache key share this. */
export function holdsSample(seconds: number, sampleRate: number): boolean {
  return Math.round(Number(fnum(seconds)) * sampleRate) >= 1;
}

/** Footage has one picture for each of the project's frames only at the project's rate and at normal speed. At any
 * other rate or speed it has too few or too many, so its layer is filled: one picture on every frame, each held until
 * the next. A file with no rate on record is taken to be at the project's. The graph and its cache key share this. */
export function fillsFrames(
  clip: Pick<MediaClip, "speed" | "speedKeyframes" | "reverse" | "freezeFrame">,
  asset: Pick<MediaAsset, "kind" | "path" | "fps">,
  fps: number,
): boolean {
  return isMovingAsset(asset) && (
    (clip.speed ?? 1) !== 1 ||
    Boolean(clip.speedKeyframes?.length) ||
    Boolean(clip.reverse) ||
    Boolean(clip.freezeFrame) ||
    (asset.fps !== undefined && asset.fps !== fps)
  );
}

/** Whether a clip's speed changes while it plays. A frozen one shows one picture, whatever its speed. */
export const ramps = (clip: Pick<MediaClip, "freezeFrame" | "speedKeyframes">) => !clip.freezeFrame && !!clip.speedKeyframes?.length;

/** A fractional seek can discard the first source tick, and placing the
 * remaining pictures can lose another tick to rounding. Only the clip's
 * half-open window may use the repeated tail, never a real gap after it.
 * Reframed layers were held first. `heldPictures` covers every other clip,
 * and keeps this rule so that the sections cached with it still stand. */
export function needsTrimTail(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, win: SourceWindow, fps: number) {
  if (!clip.transform && !clip.mask && !clip.keyframes?.length) return false;
  if (asset?.kind !== "video" || clip.freezeFrame || clip.reverse || clip.speedKeyframes?.length ||
      (asset.duration !== undefined && win.end > asset.duration + 1e-6)) return false;
  const rate = asset.fps || fps;
  return offGrid(p.pos * fps) || offGrid((p.pos + p.vis) * fps) || offGrid(win.start * rate) || offGrid(win.end * rate);
}

/** Whether a moment, counted in frames or in pictures, falls between two of them. */
export const offGrid = (tick: number) => Math.abs(tick - Math.round(tick)) > 1e-6;

/** A camera and the project can both be 29.97 fps but differ in the last digits of
 * their measured rates. At a fractional cut, round the placement once. Adding it
 * to each 33/34 ms source timestamp before rounding can alternate skips and holds. */
export function wholeFrameShift(clip: MediaClip, asset: MediaAsset | undefined, p: Placement, fps: number): number | undefined {
  if (!p.pos || p.local0 || asset?.kind !== "video" || !asset.fps || asset.fps === fps ||
      Math.abs(asset.fps - fps) >= 0.001 || clip.speed !== 1 || clip.reverse || clip.freezeFrame ||
      clip.speedKeyframes?.length || clip.keyframes?.length) return;
  const position = p.pos * fps;
  const frame = Math.round(position);
  return Math.abs(position - frame) > 1e-6 ? frame : undefined;
}

/**
 * Build a piecewise-linear FFmpeg `setpts` expression (in source timestamp `T`, seconds from the
 * trimmed playback-ordered slice start) mapping each source frame to its exact speed-ramped output time.
 */
export function speedRampPtsExpr(slices: readonly SpeedRampSlice[]): string {
  if (!slices.length) return "T";
  if (slices.length === 1) {
    const s = slices[0]!;
    return s.speed === 1 ? "T" : `(T/${fnum(s.speed)})`;
  }
  const segExpr = (s: SpeedRampSlice) => {
    const ds = Math.max(1e-9, s.srcEnd - s.srcStart);
    const slope = (s.outEnd - s.outStart) / ds;
    const base = s.outStart === 0 ? "" : `${fnum(s.outStart)}+`;
    const dt = s.srcStart === 0 ? "T" : `(T-${fnum(s.srcStart)})`;
    return `(${base}${dt}*${fnum(slope)})`;
  };
  return segments(slices.length, i => slices[i]!.srcEnd, i => segExpr(slices[i]!), "T", 6);
}

/**
 * Normalize CSS-ish colours ("#RGB", "#RRGGBB", "#RRGGBBAA", "0x...", names)
 * to ffmpeg syntax, optionally multiplying in an extra alpha.
 */
export function ffColor(color: string, alpha = 1): string {
  const parsed = parseColor(color);
  if (!parsed || !Number.isFinite(alpha) || alpha < 0 || alpha > 1) throw new Error("Invalid render color or opacity");
  const opacity = parsed.alpha * alpha;
  return opacity < 1 || parsed.explicitAlpha ? `${parsed.color}@${fnum(opacity, 4)}` : parsed.color;
}

/** `+x` / `-x` so expressions never contain "+-". */
export function signed(n: number, unit = ""): string {
  if (n === 0) return "";
  return `${n < 0 ? "-" : "+"}${fnum(Math.abs(n))}${unit}`;
}

/** Split a playback speed into atempo factors inside the filter's 0.5..2 sweet spot. */
export function atempoFactors(speed: number): number[] {
  const out: number[] = [];
  let s = speed;
  if (!Number.isFinite(s) || s <= 0 || s === 1) return out;
  while (s > 2) {
    out.push(2);
    s /= 2;
  }
  while (s < 0.5) {
    out.push(0.5);
    s /= 0.5;
  }
  out.push(s);
  return out;
}

const T = "__T__";
const DEG_TO_RAD = "0.01745329252";

interface QuadSeg {
  a: number;
  b: number;
  ya: number;
  linear: number;
  quadratic: number;
}

/**
 * Approximate a CSS cubic-bezier by quadratic pieces. The native sampler and
 * FFmpeg expression need the same coefficients, even for subpixel moves.
 */
function bezierPieces(x1: number, y1: number, x2: number, y2: number): QuadSeg[] {
  const f = (x: number) => cubicBezierAt(x1, y1, x2, y2, x);
  const segs: QuadSeg[] = [];
  const subdivide = (a: number, b: number, ya: number, yb: number, depth: number) => {
    const m = 0.5 * (a + b);
    const ym = f(m);
    const A = 4 * ym - 3 * ya - yb;
    const B = 2 * (ya - 2 * ym + yb);
    const q1 = ya + 0.25 * A + 0.0625 * B;
    const q3 = ya + 0.75 * A + 0.5625 * B;
    const err = Math.max(Math.abs(q1 - f(a + 0.25 * (b - a))), Math.abs(q3 - f(a + 0.75 * (b - a))));
    if (err > 0.0005 && depth < 4) {
      subdivide(a, m, ya, ym, depth + 1);
      subdivide(m, b, ym, yb, depth + 1);
    } else {
      const flat = Math.abs(B) < 1e-5;
      const linear = flat ? (Math.abs(yb - ya) < 1e-6 ? 0 : yb - ya) : A;
      segs.push({ a, b, ya, linear, quadratic: flat ? 0 : B });
    }
  };
  subdivide(0, 1, 0, 1, 0);
  return segs;
}

/** Compile once per keyframe. Use the precision of the constants written into the filter. */
export function pictureEase(ease: KeyframeEase | undefined): (progress: number) => number {
  if (!Array.isArray(ease) || (ease[0] === ease[1] && ease[2] === ease[3])) return p => eased(ease, p);
  const pieces = bezierPieces(...ease).map(s => ({
    ...s, ya: Number(fnum(s.ya)), linear: Number(fnum(s.linear)), quadratic: Number(fnum(s.quadratic)),
  }));
  return progress => {
    const p = Math.max(0, Math.min(1, progress));
    const s = pieces.find(piece => p < piece.b) ?? pieces[pieces.length - 1]!;
    const u = (p - s.a) / (s.b - s.a);
    return (s.quadratic * u + s.linear) * u + s.ya;
  };
}

/** Compile the same pieces to a register-free balanced binary tree. */
function cubicBezierExpr(x1: number, y1: number, x2: number, y2: number, p: string): string {
  if (x1 === y1 && x2 === y2) return p;
  const segs = bezierPieces(x1, y1, x2, y2);
  const evalSeg = (s: QuadSeg): string => {
    const h = s.b - s.a;
    const u = s.a === 0 ? `(${p}/${fnum(h)})` : `((${p}-${fnum(s.a)})/${fnum(h)})`;
    if (!s.quadratic) return s.linear ? `(${fnum(s.ya)}${signed(s.linear)}*${u})` : fnum(s.ya);
    return `((${fnum(s.quadratic)}*${u}${signed(s.linear)})*${u}${signed(s.ya)})`;
  };

  const buildTree = (lo: number, hi: number): string => {
    if (lo === hi) return evalSeg(segs[lo]!);
    const mid = (lo + hi) >> 1;
    const split = segs[mid]!.b;
    return `if(lt(${p},${fnum(split)}),${buildTree(lo, mid)},${buildTree(mid + 1, hi)})`;
  };
  return buildTree(0, segs.length - 1);
}

export function easeExpr(ease: KeyframeEase | undefined, p: string): string {
  if (Array.isArray(ease)) return cubicBezierExpr(ease[0], ease[1], ease[2], ease[3], p);
  switch (ease) {
    case "easeIn":
      return `pow(${p},2)`;
    case "easeOut":
      return `(1-pow(1-${p},2))`;
    case "easeInOut":
      return `(${p}*${p}*(3-2*${p}))`;
    case "cubicIn":
      return `pow(${p},3)`;
    case "cubicOut":
      return `(1-pow(1-${p},3))`;
    case "cubicInOut":
      return `if(lt(${p},0.5),4*pow(${p},3),1-4*pow(1-${p},3))`;
    case "expoIn":
      return `((pow(2,10*${p})-1)/1023)`;
    case "expoOut":
      return `(1-(pow(2,10*(1-${p}))-1)/1023)`;
    case "expoInOut":
      return `if(lt(${p},0.5),0.5*(pow(2,20*${p})-1)/1023,1-0.5*(pow(2,20*(1-${p}))-1)/1023)`;
    default:
      return p;
  }
}

interface KeyPoint {
  time: number;
  value: number;
  ease: KeyframeEase;
}

/**
 * Piecewise expression in the placeholder time variable: `if(lt(T, t_i+1), seg_i, ...)`
 * with the last value held after the final keyframe. A segment uses the ease
 * of the keyframe it starts from; "hold" keeps the start value.
 */
export function keyframeExpr(points: KeyPoint[], tVar: string): string {
  const n = points.length;
  if (n === 0) return "0";
  if (n === 1) return fnum(points[0]!.value);
  return segments(n, i => points[i + 1]!.time, i => {
    const p0 = points[i]!;
    const p1 = points[i + 1];
    const dt = p1 ? p1.time - p0.time : 0;
    if (!p1 || dt <= 0 || p0.ease === "hold" || p0.value === p1.value) return fnum(p0.value);
    const p = `clip((${tVar}${signed(-p0.time)})/${fnum(dt)},0,1)`;
    return `(${fnum(p0.value)}${signed(p1.value - p0.value)}*${easeExpr(p0.ease, p)})`;
  }, tVar, 6);
}

export interface AnimatedMask {
  shape: MaskShape;
  invert: boolean;
  /** True when at least one mask parameter changes over time across keyframes. */
  animated: boolean;
  /** Clip-local seconds from the first mask keyframe to the last: outside them the mask holds still. */
  span?: { start: number; end: number };
  progress: string | number;
  angle: string | number;
  centerX: string | number;
  centerY: string | number;
  radius: string | number;
  x: string | number;
  y: string | number;
  width: string | number;
  height: string | number;
  cornerRadius: string | number;
  feather: string | number;
}

export interface AnimatedTransform {
  base: Transform;
  /** Expressions in `__T__` (clip-local seconds) or null when static. */
  x: string | null;
  y: string | null;
  scale: string | null;
  rotation: string | null;
  cropLeft: string | null;
  cropRight: string | null;
  cropTop: string | null;
  cropBottom: string | null;
  /** Resolved static or animated canvas-space mask, or null when unmasked. */
  mask: AnimatedMask | null;
  /** True when any keyframe uses an extended easing preset (expo*, cubic*) or custom cubic-bezier. */
  usesExtendedEase: boolean;
  /** Maximum scale reached across base and all keyframes (including cubic-bezier overshoot). */
  maxScale: number;
  /** Clip-local stretches in which x, y, scale, rotation or a crop changes. Outside them the pose holds. */
  moving?: Array<{ start: number; end: number }>;
  /** Every resolved keyframe (or base) pose, for canvas-coverage checks. */
  poses: Array<{ x: number; y: number; scale: number; rotation: number }>;
}

const TRANSFORM_PROPS = ["x", "y", "scale", "rotation", "cropLeft", "cropRight", "cropTop", "cropBottom"] as const;

function resolveMask(
  baseMask: ClipMask | undefined,
  kfs: readonly TransformKeyframe[],
): AnimatedMask | null {
  const maskKfs = kfs.filter((k) => k.mask !== undefined);
  if (!baseMask && !maskKfs.length) return null;
  const parsed = ClipMaskSchema.parse(baseMask ?? {});
  const shape = parsed.shape;
  const defaults = {
    progress: parsed.progress ?? 1,
    angle: parsed.angle ?? 0,
    centerX: parsed.centerX ?? 0.5,
    centerY: parsed.centerY ?? 0.5,
    radius: parsed.radius ?? parsed.progress ?? 1,
    x: parsed.x ?? 0.5,
    y: parsed.y ?? 0.5,
    width: parsed.width ?? 1,
    height: parsed.height ?? 1,
    cornerRadius: parsed.cornerRadius ?? 0,
    feather: parsed.feather ?? 0,
  };
  let animated = false;
  const resolveField = (
    prop: keyof typeof defaults,
    read: (m: NonNullable<TransformKeyframe["mask"]>) => number | undefined,
  ): string | number => {
    if (!maskKfs.length) return defaults[prop];
    const points: KeyPoint[] = maskKfs.map((k) => ({
      time: k.time,
      value: read(k.mask!) ?? defaults[prop],
      ease: k.ease ?? "linear",
    }));
    const first = points[0]!.value;
    if (points.every((p) => p.value === first)) return first;
    animated = true;
    return keyframeExpr(points, T);
  };
  return {
    shape,
    invert: parsed.invert,
    progress: resolveField("progress", (m) => m.progress),
    angle: resolveField("angle", (m) => m.angle),
    centerX: resolveField("centerX", (m) => m.centerX),
    centerY: resolveField("centerY", (m) => m.centerY),
    radius: resolveField("radius", (m) => m.radius ?? (shape === "circle" ? m.progress : undefined)),
    x: resolveField("x", (m) => m.x),
    y: resolveField("y", (m) => m.y),
    width: resolveField("width", (m) => m.width),
    height: resolveField("height", (m) => m.height),
    cornerRadius: resolveField("cornerRadius", (m) => m.cornerRadius),
    feather: resolveField("feather", (m) => m.feather),
    animated,
    ...(animated ? { span: { start: maskKfs[0]!.time, end: maskKfs.at(-1)!.time } } : {}),
  };
}

/** Estimate peak scale across segments including any custom cubic-bezier overshoot so working canvas stays sharp. */
function maxScaleAcross(points: readonly KeyPoint[], fallback: number): number {
  let hi = 0;
  for (const p of points) hi = Math.max(hi, p.value);
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;
    if (!Array.isArray(a.ease) || a.value === b.value || b.time <= a.time) continue;
    for (let s = 1; s < 16; s++) {
      const v = a.value + (b.value - a.value) * eased(a.ease, s / 16);
      if (v > hi) hi = v;
    }
  }
  return hi || fallback;
}

export function resolveTransform(
  clip: { transform?: Transform; mask?: ClipMask; keyframes?: TransformKeyframe[]; id: string },
  _warn?: (m: string) => void,
): AnimatedTransform {
  const base = TransformSchema.parse(clip.transform ?? {});
  const kfs = (clip.keyframes ?? []).slice().sort((a, b) => a.time - b.time);
  const mask = resolveMask(clip.mask, kfs);
  const usesExtendedEase = kfs.some((k) => isExtendedEase(k.ease));
  const out: AnimatedTransform = {
    base,
    x: null,
    y: null,
    scale: null,
    rotation: null,
    cropLeft: null,
    cropRight: null,
    cropTop: null,
    cropBottom: null,
    mask,
    usesExtendedEase,
    maxScale: base.scale,
    poses: [{ x: base.x, y: base.y, scale: base.scale, rotation: base.rotation }],
  };
  if (!kfs.length) return out;
  // Ignore pure mask-only keyframes when resolving transform tracks so an intermediate mask keyframe doesn't snap transform back to base.
  const tfKfs = kfs.filter((k) => !k.mask || Object.keys(k.transform ?? {}).length > 0);
  if (!tfKfs.length) return out;

  out.poses = tfKfs.map((k) => ({
    x: k.transform?.x ?? base.x,
    y: k.transform?.y ?? base.y,
    scale: k.transform?.scale ?? base.scale,
    rotation: k.transform?.rotation ?? base.rotation,
  }));
  const scalePoints: KeyPoint[] = tfKfs.map((k) => ({
    time: k.time,
    value: k.transform?.scale ?? base.scale,
    ease: k.ease ?? "linear",
  }));
  out.maxScale = maxScaleAcross(scalePoints, base.scale);

  for (const prop of TRANSFORM_PROPS) {
    const points: KeyPoint[] = tfKfs.map((k) => ({
      time: k.time,
      value: k.transform?.[prop] ?? base[prop],
      ease: k.ease ?? "linear",
    }));
    const first = points[0]!.value;
    if (points.every((p) => p.value === first)) {
      if (first !== base[prop]) base[prop] = first;
      continue;
    }
    out[prop] = keyframeExpr(points, T);
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]!, b = points[i + 1]!;
      if (a.value === b.value) continue;
      // As `keyframeExpr` has it: a hold jumps at its end, and the first move's value is held before it.
      (out.moving ??= []).push({ start: a.ease === "hold" ? b.time : a.time, end: b.time });
    }
  }
  return out;
}

/** True when any crop edge changes over time across keyframes. */
export function hasAnimatedCrop(tf: AnimatedTransform): boolean {
  return tf.cropLeft !== null || tf.cropRight !== null || tf.cropTop !== null || tf.cropBottom !== null;
}

/** True when x, y, scale, rotation, crop, or mask actually moves across the clip's keyframes. */
export function isAnimatedTransform(tf: AnimatedTransform): boolean {
  return (
    tf.x !== null ||
    tf.y !== null ||
    tf.scale !== null ||
    tf.rotation !== null ||
    hasAnimatedCrop(tf) ||
    tf.mask?.animated === true
  );
}

/** Whether an animated transform keeps one pose from `start` to `end`, in clip-local seconds. */
export function holdsPose(tf: AnimatedTransform, start: number, end: number): boolean {
  return !!tf.moving?.length && !tf.mask?.animated && tf.moving.every(move => move.end < start || move.start > end);
}

/** True when this clip uses canvas-aligned rendering via `smoothTransformStages` (any animation or mask). */
export function usesCanvasStage(tf: AnimatedTransform): boolean {
  return isAnimatedTransform(tf) || tf.mask !== null;
}

/** True when `smoothTransformStages` requires FFmpeg's `perspective` filter (non-identity or animated x/y/scale/rotation). */
export function needsPerspectiveStage(tf: AnimatedTransform): boolean {
  return !!(
    tf.x || tf.y || tf.scale || tf.rotation ||
    tf.base.x || tf.base.y || tf.base.scale !== 1 || tf.base.rotation
  );
}

/** Whether a clip uses any newly supported motion feature (animated rotation/crop, mask, or extended easing). */
export function usesExtendedMotion(clip: { transform?: Transform; mask?: ClipMask; keyframes?: TransformKeyframe[] }): boolean {
  if (clip.mask) return true;
  if (!clip.keyframes?.length) return false;
  const tf = resolveTransform({ id: "", transform: clip.transform, mask: clip.mask, keyframes: clip.keyframes });
  return tf.rotation !== null || hasAnimatedCrop(tf) || tf.mask !== null || tf.usesExtendedEase;
}

/** Whether a clip has an animated transform or animated mask (used by both graph building and segment keying). */
export function hasAnimatedTransform(clip: { transform?: Transform; mask?: ClipMask; keyframes?: TransformKeyframe[] }): boolean {
  if (!clip.keyframes?.length) return false;
  return isAnimatedTransform(resolveTransform({ id: "", transform: clip.transform, mask: clip.mask, keyframes: clip.keyframes }));
}

/** Whether this ffmpeg build has the `perspective` filter used for subpixel-smooth animated transforms. */
export function canPerspective(ffmpegPath?: string): Promise<boolean> { return hasFilter("perspective", ffmpegPath); }

function gcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a)), y = Math.abs(Math.round(b));
  while (y !== 0) { const r = x % y; x = y; y = r; }
  return x || 1;
}

/**
 * Pick an aspect-exact working canvas `(width, height)` for subpixel `perspective` zooms:
 * - Preserves source detail up to `min(maxScale, sourceHeadroom, 2)` without exceeding 4K (unless canvas > 4K).
 * - When `maxScale <= 1`, keeps the exact canvas size and pre-scales down cleanly (`sRel`) to avoid aliasing.
 */
export function smoothWorkingSize(
  W: number,
  H: number,
  maxScale: number,
  croppedSource?: { width: number; height: number },
): { width: number; height: number; sRel: number } {
  if (maxScale <= 1) {
    const sRel = maxScale * Math.min(W, H) < 64 ? 1 : Math.max(0.25, maxScale);
    return { width: W, height: H, sRel };
  }
  const headroom = croppedSource ? Math.max(croppedSource.width / W, croppedSource.height / H) : 1;
  const dimCap = Math.max(W, H, 3840) / Math.max(W, H);
  const m = Math.max(1, Math.min(maxScale, headroom, 2, dimCap));
  if (m <= 1.01) return { width: W, height: H, sRel: 1 };
  const g = gcd(W, H);
  const uw = W / g, uh = H / g;
  const parity = (uw % 2 === 0 && uh % 2 === 0) ? 1 : 2;
  const stepW = uw * parity, stepH = uh * parity;
  if (stepW <= W / 2) {
    const k = Math.max(1, Math.ceil((W * m) / stepW));
    const wp = k * stepW, hp = k * stepH;
    if (Math.max(wp, hp) <= Math.max(W, H, 3840) + stepW) return { width: wp, height: hp, sRel: 1 };
  }
  return m >= 1.5 && Math.max(W * 2, H * 2) <= Math.max(W, H, 3840)
    ? { width: even(W * 2), height: even(H * 2), sRel: 1 }
    : { width: W, height: H, sRel: 1 };
}

const NAMED_RGB: Record<string, [number, number, number]> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  red: [255, 0, 0],
  green: [0, 128, 0],
  lime: [0, 255, 0],
  blue: [0, 0, 255],
  yellow: [255, 255, 0],
  cyan: [0, 255, 255],
  aqua: [0, 255, 255],
  magenta: [255, 0, 255],
  fuchsia: [255, 0, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  darkgray: [169, 169, 169],
  lightgray: [211, 211, 211],
  silver: [192, 192, 192],
  orange: [255, 165, 0],
  gold: [255, 215, 0],
  purple: [128, 0, 128],
  pink: [255, 192, 203],
};

export function colorToRgba(input: string, fallback: [number, number, number] = [255, 255, 255]): { r: number; g: number; b: number; alpha: number } {
  const parsed = parseColor(input);
  if (!parsed) return { r: fallback[0], g: fallback[1], b: fallback[2], alpha: 1 };
  if (/^0x[0-9a-f]{6}$/i.test(parsed.color)) {
    const n = parseInt(parsed.color.slice(2), 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, alpha: parsed.alpha };
  }
  const rgb = NAMED_RGB[parsed.color] ?? fallback;
  return { r: rgb[0], g: rgb[1], b: rgb[2], alpha: parsed.alpha };
}

/**
 * `setup` worked out at the first pixel of each row and kept for the rest of it. `geq` gives each thread whole rows and
 * registers of its own. A moving edge's keyframes, with their easing, were otherwise worked out again for every pixel.
 */
const perRow = (setup: string, cov: string) => `ifnot(X,${setup});${cov}`;

/**
 * Per-frame subpixel-antialiased crop filter operating in the clip's own image coordinates `(W x H)`.
 * Trims edges in place (keeping picture steady) and optionally rounds the corners of the dynamic cropped rectangle.
 */
export function animatedCropFilter(tf: AnimatedTransform, tVar = "T"): string {
  const cL = tf.cropLeft ? `clip(${tf.cropLeft.replaceAll(T, tVar)},0,1)` : fnum(tf.base.cropLeft);
  const cR = tf.cropRight ? `clip(${tf.cropRight.replaceAll(T, tVar)},0,1)` : fnum(tf.base.cropRight);
  const cT = tf.cropTop ? `clip(${tf.cropTop.replaceAll(T, tVar)},0,1)` : fnum(tf.base.cropTop);
  const cB = tf.cropBottom ? `clip(${tf.cropBottom.replaceAll(T, tVar)},0,1)` : fnum(tf.base.cropBottom);
  const setup = `st(0,W*(${cL}));st(1,W*(1-(${cR})));st(2,H*(${cT}));st(3,H*(1-(${cB})));st(7,gt(ld(1),ld(0))*gt(ld(3),ld(2)))`;
  const cr = tf.base.cornerRadius ?? 0;
  let cov: string;
  if (cr > 0) {
    cov = perRow(
      `${setup};st(5,min(Y+0.5-ld(2),ld(3)-(Y+0.5)));st(6,min(max(0,ld(1)-ld(0)),max(0,ld(3)-ld(2)))*${fnum(cr)})`,
      `st(4,min(X+0.5-ld(0),ld(1)-(X+0.5)));` +
      `if(ld(7),if(lt(ld(4),ld(6))*lt(ld(5),ld(6)),clip(ld(6)+0.5-hypot(ld(6)-ld(4),ld(6)-ld(5)),0,1),clip(ld(4),0,1)*clip(ld(5),0,1)),0)`);
  } else {
    cov = perRow(setup,
      `if(ld(7),clip(X+0.5-ld(0),0,1)*clip(ld(1)-(X+0.5),0,1)*clip(Y+0.5-ld(2),0,1)*clip(ld(3)-(Y+0.5),0,1),0)`);
  }
  return `geq=lum='p(X,Y)':a='alpha(X,Y)*(${cov})':i=nearest`;
}

/**
 * Coverage expression (`0..1`) for a canvas-space alpha mask (`W x H` frame): linear/diagonal
 * split-screen wipes, circular iris reveals/spotlights, and rounded rectangular window masks.
 */
function maskCoverageExpr(mask: AnimatedMask, tVar = "T"): string {
  const numOrExpr = (v: string | number, clamp?: [number, number]): string => {
    if (typeof v === "number") return fnum(clamp ? Math.min(clamp[1], Math.max(clamp[0], v)) : v);
    const expr = v.replaceAll(T, tVar);
    return clamp ? `clip(${expr},${fnum(clamp[0])},${fnum(clamp[1])})` : `(${expr})`;
  };
  const wrapInvert = (covExpr: string) => (mask.invert ? `(1-(${covExpr}))` : covExpr);

  if (mask.shape === "linear") {
    const prog = numOrExpr(mask.progress, [0, 1]);
    const feather = numOrExpr(mask.feather, [0, 0.5]);
    let setup: string;
    let proj: string;
    if (typeof mask.angle === "number") {
      const rad = (mask.angle * Math.PI) / 180;
      const cosA = fnum(Math.cos(rad), 8);
      const sinA = fnum(Math.sin(rad), 8);
      const absCos = fnum(Math.abs(Math.cos(rad)), 8);
      const absSin = fnum(Math.abs(Math.sin(rad)), 8);
      setup = `st(0,0.5*W*${absCos}+0.5*H*${absSin});st(1,max(1,(${feather})*2*ld(0)));st(2,(${prog})*(2*ld(0)+ld(1))-ld(0)-0.5*ld(1))`;
      proj = `((X+0.5-0.5*W)*${cosA}+(Y+0.5-0.5*H)*${sinA})`;
    } else {
      const rad = `((${mask.angle.replaceAll(T, tVar)})*${DEG_TO_RAD})`;
      setup =
        `st(3,cos(${rad}));st(4,sin(${rad}));st(0,0.5*W*abs(ld(3))+0.5*H*abs(ld(4)));` +
        `st(1,max(1,(${feather})*2*ld(0)));st(2,(${prog})*(2*ld(0)+ld(1))-ld(0)-0.5*ld(1))`;
      proj = `((X+0.5-0.5*W)*ld(3)+(Y+0.5-0.5*H)*ld(4))`;
    }
    const cov = wrapInvert(`clip((ld(2)-${proj})/ld(1)+0.5,0,1)`);
    return `(${perRow(setup, cov)})`;
  }

  if (mask.shape === "circle") {
    const cx = numOrExpr(mask.centerX);
    const cy = numOrExpr(mask.centerY);
    const rad = numOrExpr(mask.radius, [0, 2]);
    const feather = numOrExpr(mask.feather, [0, 0.5]);
    const setup =
      `st(0,0.5*hypot(W,H));st(1,max(1,(${feather})*ld(0)));st(2,${rad});` +
      `st(3,ld(2)*(ld(0)+ld(1))-0.5*ld(1));st(4,W*(${cx}));st(5,Y+0.5-H*(${cy}))`;
    const dist = "hypot(X+0.5-ld(4),ld(5))";
    const cov = wrapInvert(`if(lte(ld(2),0),0,clip((ld(3)-${dist})/ld(1)+0.5,0,1))`);
    return `(${perRow(setup, cov)})`;
  }

  // shape === "rect"
  const rx = numOrExpr(mask.x);
  const ry = numOrExpr(mask.y);
  const rw = numOrExpr(mask.width, [0, 2]);
  const rh = numOrExpr(mask.height, [0, 2]);
  const cr = numOrExpr(mask.cornerRadius, [0, 0.5]);
  const feather = numOrExpr(mask.feather, [0, 0.5]);
  // Most pixels are clearly outside the rectangle or clearly inside it, and only those near its edge need the distance
  // to it. The distance is never less than the larger of the two offsets less the corner, nor more than that plus the
  // part of the larger offset past zero. Both limits keep a hundredth of a pixel and a millionth of the picture clear.
  const setup =
    `st(0,0.5*W*(${rw}));st(1,0.5*H*(${rh}));st(2,min(ld(0),ld(1))*2*(${cr}));` +
    `st(7,W*(${rx}));st(4,abs(Y+0.5-H*(${ry}))-(ld(1)-ld(2)));st(6,max(1,(${feather})*min(W,H)));` +
    `st(8,ld(6)/2+0.01+0.000001*max(W,H));st(9,if(lte(min(ld(0),ld(1)),0),-1e300,ld(8)))`;
  const edge = `st(5,hypot(max(ld(3),0),max(ld(4),0))+min(max(ld(3),ld(4)),0)-ld(2));${wrapInvert("clip(-ld(5)/ld(6)+0.5,0,1)")}`;
  const cov = `st(3,abs(X+0.5-ld(7))-(ld(0)-ld(2)));st(5,max(ld(3),ld(4)));` +
    `if(gt(ld(5)-ld(2),ld(9)),${wrapInvert("0")},if(lt(ld(5)+max(ld(5),0)-ld(2),-ld(8)),${wrapInvert("1")},${edge}))`;
  return `(${perRow(setup, cov)})`;
}

/**
 * Canvas-space alpha mask filter (`W x H` frame) for linear/diagonal split-screen wipes,
 * circular iris reveals/spotlights, and rounded rectangular window masks.
 */
export function maskFilter(mask: AnimatedMask, tVar = "T"): string {
  return `geq=lum='p(X,Y)':a='alpha(X,Y)*${maskCoverageExpr(mask, tVar)}':i=nearest`;
}

function hardEvenRectMask(
  mask: AnimatedMask,
  W: number,
  H: number,
  constantAlpha: boolean,
  nextName: () => string,
): string | undefined {
  if (mask.shape !== "rect" || mask.invert || mask.cornerRadius !== 0 || mask.feather !== 0 ||
      typeof mask.x !== "number" || typeof mask.y !== "number" ||
      typeof mask.width !== "number" || typeof mask.height !== "number") return undefined;

  // Match the numbers sent to geq. At whole-pixel edges its coverage is exactly zero or one.
  // Crop and pad on even boundaries so FFmpeg never shifts an edge to align 4:2:0 chroma.
  const cx = W * Number(fnum(mask.x)), cy = H * Number(fnum(mask.y));
  const w = W * Number(fnum(mask.width)), h = H * Number(fnum(mask.height));
  const x = cx - w / 2, y = cy - h / 2;
  if (!Number.isInteger(cx) || !Number.isInteger(cy) || [W, H, w, h, x, y].some(v => v % 2 !== 0) ||
      w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > W || y + h > H) return undefined;

  // Keep every colour sample and the incoming alpha inside the rectangle. Pad before extracting
  // alpha so transparent means zero even when black in the colour planes is limited-range. When
  // incoming alpha stays fixed, extract frame 0 alone so subsequent frames only merge alpha.
  const n = nextName();
  const once = constantAlpha ? "trim=end_frame=1," : "";
  return `split[${n}c][${n}a];[${n}a]${once}crop=${w}:${h}:${x}:${y},pad=${W}:${H}:${x}:${y}:color=black@0,alphaextract[${n}m];[${n}c][${n}m]alphamerge`;
}

/**
 * Draw a stationary coverage expression (`0..1`) once on frame 0 and multiply it into each frame's
 * changing alpha plane via `blend=all_mode=multiply`. Keeps `alphamerge` (8-bit) or `mergeplanes`
 * (10-bit) on the main stream so the original timebase, PTS, and colour planes stay untouched.
 */
function multiplyCoverageAlpha(covExpr: string, name: string, tenBit = false): string {
  if (tenBit) {
    return `split[${name}a][${name}b];[${name}a]extractplanes=y+u+v+a[${name}y][${name}u][${name}v][${name}aa];[${name}b]trim=end_frame=1,extractplanes=a,geq=lum='1023*${covExpr}':i=nearest[${name}m];[${name}aa][${name}m]blend=all_mode=multiply:eof_action=repeat[${name}am];[${name}y][${name}u][${name}v][${name}am]mergeplanes=0x00102030:yuva420p10le`;
  }
  return `split=3[${name}a][${name}b][${name}c];[${name}b]alphaextract[${name}aa];[${name}c]trim=end_frame=1,alphaextract,geq=lum='255*${covExpr}':i=nearest[${name}m];[${name}aa][${name}m]blend=all_mode=multiply:eof_action=repeat[${name}am];[${name}a][${name}am]alphamerge=ts_sync_mode=nearest`;
}

/**
 * An animated mask that holds still before its first keyframe and after its last, drawn per frame only while it moves.
 * `geq` works out the mask's coverage for every pixel of every frame, and on 2026-12-05 two masked shots that move for
 * 0.75 s of 10 made a 23 s preview run take 56 s instead of 7. Each hold's coverage is drawn once and multiplied into
 * every frame's alpha (as a still mask is, `multiplyCoverageAlpha`); `geq` runs only between the keyframes.
 */
function holdingMask(mask: AnimatedMask, span: { start: number; end: number }, name: string): string {
  const before = maskCoverageExpr(mask, `(${fnum(span.start)})`), after = maskCoverageExpr(mask, `(${fnum(span.end)})`);
  const t0 = fnum(span.start), t1 = fnum(span.end);
  return `split=4[${name}a][${name}b][${name}c][${name}d];[${name}b]alphaextract[${name}aa];` +
    `[${name}c]trim=end_frame=1,alphaextract,geq=lum='255*${before}':i=nearest[${name}m0];` +
    `[${name}d]trim=end_frame=1,alphaextract,geq=lum='255*${after}':i=nearest[${name}m1];` +
    `[${name}aa][${name}m0]blend=all_mode=multiply:eof_action=repeat:enable='lt(t,${t0})'[${name}h0];` +
    `[${name}h0][${name}m1]blend=all_mode=multiply:eof_action=repeat:enable='gt(t,${t1})'[${name}h1];` +
    `[${name}a][${name}h1]alphamerge=ts_sync_mode=nearest,` +
    `geq=lum='p(X,Y)':a='alpha(X,Y)*${maskCoverageExpr(mask)}':i=nearest:enable='between(t,${t0},${t1})'`;
}

export interface CanvasMaskOptions {
  /** Incoming alpha is identical on every frame. */
  constantAlpha?: boolean;
  /** Incoming stream is 10-bit (`yuva420p10le`). */
  tenBit?: boolean;
  /** Single-frame render: no subsequent frames to reuse the mask across. */
  singleFrame?: boolean;
  nextName: () => string;
}

/**
 * Apply a canvas-space alpha mask (`W x H`). Animated masks and single-frame samples evaluate per frame.
 * Stationary masks calculate coverage at most once:
 * - Hard even-pixel-aligned 8-bit rectangles skip `geq` via crop+pad+alphamerge.
 * - Constant incoming alpha computes exact masked alpha once on frame 0 and reuses it on every frame.
 * - Changing incoming alpha computes the mask once on frame 0 and multiplies it into each frame's alpha.
 */
export function applyCanvasMask(
  mask: AnimatedMask,
  W: number,
  H: number,
  opts: CanvasMaskOptions,
): string {
  if (mask.animated && !opts.singleFrame && !opts.tenBit && mask.span) return holdingMask(mask, mask.span, opts.nextName());
  if (mask.animated || opts.singleFrame) return maskFilter(mask);
  if (!opts.tenBit) {
    const rect = hardEvenRectMask(mask, W, H, Boolean(opts.constantAlpha), opts.nextName);
    if (rect) return rect;
  }
  const cov = maskCoverageExpr(mask);
  if (opts.constantAlpha) return repeatCoverageAlpha(cov, opts.nextName(), opts.tenBit);
  return multiplyCoverageAlpha(cov, opts.nextName(), opts.tenBit);
}

/** How wide a layer's border is, in pixels of a canvas `H` high. */
const borderPixels = (base: Transform, H: number) => base.borderWidth && base.borderWidth > 0 ? Math.max(1, Math.round((base.borderWidth * H) / 1080)) : 0;

/**
 * Corner rounding and optional border stroke around the layer.
 * - Square border: fast native `pad`.
 * - Rounded border: draws an anti-aliased inner/outer rounded border ring and outer alpha mask once (on frame 0 when static).
 */
function cornerAndBorderFilters(
  base: Transform,
  H: number,
  opts: { opaque?: boolean; dynamicSize?: boolean; tenBit?: boolean; singleFrame?: boolean; nextName: () => string },
): string[] {
  const bw = borderPixels(base, H);
  const cr = base.cornerRadius && base.cornerRadius > 0 ? base.cornerRadius : 0;
  if (!bw && !cr) return [];

  if (!bw && cr) {
    const repeat = opts.opaque && !opts.dynamicSize && !opts.singleFrame;
    return [roundedCornersFilter(cr, repeat ? opts.nextName() : undefined, opts.tenBit)];
  }

  const borderHex = base.borderColor ?? "#FFFFFF";
  if (bw && !cr) {
    return [`pad=w=iw+${2 * bw}:h=ih+${2 * bw}:x=${bw}:y=${bw}:color=${ffColor(borderHex)}`];
  }

  // Both borderWidth > 0 and cornerRadius > 0: concentric anti-aliased rounded border.
  const rgba = colorToRgba(borderHex, [255, 255, 255]);
  const borderAlpha255 = Math.round(rgba.alpha * 255);
  const rIn = `(min(W-${2 * bw},H-${2 * bw})*${fnum(cr)})`;
  const rOut = `(${rIn}+${bw})`;
  const ix = `min(X-${bw}+0.5,W-${bw}-X-0.5)`;
  const iy = `min(Y-${bw}+0.5,H-${bw}-Y-0.5)`;
  const arcIn = `clip(${rIn}+0.5-hypot(${rIn}-${ix},${rIn}-${iy}),0,1)`;
  const covIn = `if(lte(min(${ix},${iy}),0),0,if(lt(max(${ix},${iy}),${rIn}),${arcIn},1))`;
  const ox = "min(X+0.5,W-X-0.5)";
  const oy = "min(Y+0.5,H-Y-0.5)";
  const arcOut = `clip(${rOut}+0.5-hypot(${rOut}-${ox},${rOut}-${oy}),0,1)`;
  const covOut = `if(lt(max(${ox},${oy}),${rOut}),${arcOut},1)`;
  const maskExpr = borderAlpha255 >= 255
    ? `255*${covOut}`
    : `${covOut}*(${covIn}*255+(1-${covIn})*${borderAlpha255})`;
  const name = opts.nextName();
  const oneFrame = !opts.dynamicSize ? "trim=end_frame=1," : "";
  const eofRepeat = !opts.dynamicSize ? ":eof_action=repeat" : "";
  return [
    `pad=w=iw+${2 * bw}:h=ih+${2 * bw}:x=${bw}:y=${bw}:color=${ffColor(borderHex)}`,
    [
      `split[${name}m][${name}o]`,
      `[${name}o]${oneFrame}format=rgba,split[${name}o1][${name}o2]`,
      `[${name}o1]geq=r=${rgba.r}:g=${rgba.g}:b=${rgba.b}:a='${borderAlpha255}*(1-${covIn})':i=nearest[${name}rg]`,
      `[${name}o2]geq=r='${maskExpr}':g='${maskExpr}':b='${maskExpr}':a=255:i=nearest,format=gray[${name}mk]`,
      `[${name}m][${name}rg]overlay=0:0${eofRepeat}:format=auto,format=yuva420p[${name}wr]`,
      `[${name}wr][${name}mk]alphamerge`,
    ].join(";"),
  ];
}

/** A layer's shadow in pixels of a canvas `H` high. `pad` is how far it reaches past the layer on each side. */
function shadowShape(shadow: boolean | LayerShadow | undefined, H: number) {
  if (!shadow) return undefined;
  const cfg: LayerShadow = shadow === true ? {} : shadow;
  const blur = Math.max(0.5, ((cfg.blur ?? 18) * H) / 1080);
  const ox = Math.round(((cfg.offsetX ?? 0) * H) / 1080);
  const oy = Math.round(((cfg.offsetY ?? 10) * H) / 1080);
  const baseOpacity = Math.min(1, Math.max(0, cfg.opacity ?? 0.45));
  const rgba = colorToRgba(cfg.color ?? "#000000", [0, 0, 0]);
  const opacity = baseOpacity * rgba.alpha;
  if (opacity <= 1e-4) return undefined;
  const pad = even(Math.max(4, Math.ceil(blur * 3 + Math.max(Math.abs(ox), Math.abs(oy)) + 4)));
  return { blur, ox, oy, rgba, opacity, pad };
}

/**
 * Soft Gaussian drop shadow behind a layer, preserving the layer's exact center so overlay coordinates stay identical.
 */
function shadowFilter(shadow: boolean | LayerShadow | undefined, H: number, nextName: () => string, tenBit = false, turned = false, old = false): string | undefined {
  const shape = shadowShape(shadow, H);
  if (!shape) return undefined;
  const { blur, ox, oy, rgba, opacity, pad } = shape;
  // lutrgb makes every colour sample of a black shadow zero, including the
  // transparent padding. Only its alpha can change under the Gaussian blur.
  const planes = rgba.r === 0 && rgba.g === 0 && rgba.b === 0 ? ":planes=8" : "";
  const n = nextName();
  if (tenBit) {
    // The layer itself stays as it is, or as it was turned. Only the shadow is drawn in RGB, in sixteen bits.
    const deep = (value: number) => value * 257;
    // Before 6.1 FFmpeg counts the colours of an odd width wrong as it joins the planes, and stops. A turned picture can have one.
    const wide = `w=${turned && old ? "2*ceil(iw/2)" : "iw"}+${2 * pad}`;
    return [
      `format=yuva4${turned ? 44 : 20}p10le,split[${n}fg][${n}sh0]`,
      `[${n}fg]pad=${wide}:h=ih+${2 * pad}:x=${pad}:y=${pad}:color=black@0,format=yuva420p10le,split[${n}fgp][${n}fgq]`,
      `[${n}sh0]format=gbrap16le,pad=${wide}:h=ih+${2 * pad}:x=${pad + ox}:y=${pad + oy}:color=black@0,lutrgb=r=${deep(rgba.r)}:g=${deep(rgba.g)}:b=${deep(rgba.b)},colorchannelmixer=aa=${fnum(opacity, 4)},gblur=sigma=${fnum(blur)}:steps=2${planes},format=yuva420p10le,split[${n}sh],format=yuv420p10le[${n}shc]`,
      // In ten bits FFmpeg gets the colours wrong on a see-through ground, and only the transparency right. So the colours
      // are laid on the shadow's own, without its transparency, each pixel by the layer's share of what shows there.
      `[${n}sh][${n}fgp]overlay=0:0:format=yuv420p10,extractplanes=a,split[${n}a][${n}aa]`,
      `[${n}fgq]extractplanes=y+u+v+a[${n}y][${n}u][${n}v][${n}fa]`,
      `[${n}fa][${n}aa]lut2=c0='if(y,1023*x/y,0)'[${n}s]`,
      `[${n}y][${n}u][${n}v][${n}s]mergeplanes=0x00102030:yuva420p10le[${n}fgs]`,
      `[${n}shc][${n}fgs]overlay=0:0:format=yuv420p10,extractplanes=y+u+v[${n}oy][${n}ou][${n}ov]`,
      `[${n}oy][${n}ou][${n}ov][${n}a]mergeplanes=0x00102030:yuva420p10le`,
    ].join(";");
  }
  return [
    `format=rgba,split[${n}fg][${n}sh0]`,
    `[${n}fg]pad=w=iw+${2 * pad}:h=ih+${2 * pad}:x=${pad}:y=${pad}:color=black@0[${n}fgp]`,
    `[${n}sh0]pad=w=iw+${2 * pad}:h=ih+${2 * pad}:x=${pad + ox}:y=${pad + oy}:color=black@0,lutrgb=r=${rgba.r}:g=${rgba.g}:b=${rgba.b},colorchannelmixer=aa=${fnum(opacity, 4)},gblur=sigma=${fnum(blur)}:steps=2${planes}[${n}sh]`,
    `[${n}sh][${n}fgp]overlay=0:0:format=auto,format=yuva420p`,
  ].join(";");
}

export interface FrameAspect {
  width: number;
  height: number;
}

/**
 * When a scaled preview or export canvas `(W, H)` had to be rounded to even dimensions
 * (such as `406x720` or `304x540` for a 9:16 project, or `854x480` for 16:9), return
 * the project's logical aspect ratio so clips matching the project fill `(W, H)` edge
 * to edge instead of losing 2 pixels on the right or bottom edge. Returns `undefined`
 * when `(W, H)` already matches the project aspect or when an explicit override changed
 * the canvas to a different aspect ratio.
 */
export function roundedCanvasAspect(
  W: number,
  H: number,
  project: FrameAspect,
): FrameAspect | undefined {
  if (!(project.width > 0 && project.height > 0 && W > 0 && H > 0)) return undefined;
  if (W * project.height === H * project.width) return undefined;
  const expectedW = (project.width * H) / project.height;
  const expectedH = (project.height * W) / project.width;
  if (Math.abs(W - expectedW) <= 2.5 || Math.abs(H - expectedH) <= 2.5) {
    return project;
  }
  return undefined;
}

/**
 * Build the FFmpeg `scale` filter that contain-fits a clip into `(W, H)` at `scaleMul`.
 * When `frameAspect` differs from `(W, H)` (an even-rounded preview/export canvas),
 * contain-fit is evaluated in `frameAspect` and mapped onto `(W, H)` so footage with
 * the project's aspect fills the whole canvas with no edge sliver.
 * `exact`: the picture's colours are worked out after this, which makes more of the level or two that FFmpeg's quicker
 * way takes off on Intel and AMD processors.
 */
function containScaleFilter(
  W: number,
  H: number,
  scaleMul: string,
  evalOpt: string,
  frameAspect?: FrameAspect,
  exact = false,
): string {
  const flags = exact ? "bicubic+accurate_rnd+full_chroma_int" : "bicubic";
  if (frameAspect && W * frameAspect.height !== H * frameAspect.width) {
    const g = Number.isInteger(frameAspect.width) && Number.isInteger(frameAspect.height)
      ? gcd(frameAspect.width, frameAspect.height)
      : 1;
    const aw = frameAspect.width / g;
    const ah = frameAspect.height / g;
    return `scale=w='max(2,trunc(${W}*min(1,iw*sar*${ah}/(ih*${aw}))${scaleMul}/2+1e-9)*2)':h='max(2,trunc(${H}*min(1,ih*${aw}/(iw*sar*${ah}))${scaleMul}/2+1e-9)*2)'${evalOpt}:flags=${flags}`;
  }
  const fit = `min(${W}/(iw*sar),${H}/ih)`;
  return `scale=w='max(2,trunc(iw*sar*${fit}${scaleMul}/2+1e-9)*2)':h='max(2,trunc(ih*${fit}${scaleMul}/2+1e-9)*2)'${evalOpt}:flags=${flags}`;
}

/**
 * The contain-fit layer size and canvas coverage fractions `containScaleFilter` produces,
 * evaluated in the same order as ffmpeg.
 */
export function fittedLayerSize(
  iw: number,
  ih: number,
  W: number,
  H: number,
  scale: number,
  frameAspect?: FrameAspect,
): { w: number; h: number; fracW: number; fracH: number } {
  const s = Number(fnum(scale));
  if (frameAspect && W * frameAspect.height !== H * frameAspect.width) {
    const g = Number.isInteger(frameAspect.width) && Number.isInteger(frameAspect.height)
      ? gcd(frameAspect.width, frameAspect.height)
      : 1;
    const aw = frameAspect.width / g;
    const ah = frameAspect.height / g;
    const fracW = Math.min(1, (iw * ah) / (ih * aw));
    const fracH = Math.min(1, (ih * aw) / (iw * ah));
    return {
      w: Math.max(2, Math.trunc((W * fracW * s) / 2 + 1e-9) * 2),
      h: Math.max(2, Math.trunc((H * fracH * s) / 2 + 1e-9) * 2),
      fracW,
      fracH,
    };
  }
  const fit = Math.min(W / iw, H / ih);
  return {
    w: Math.max(2, Math.trunc((iw * fit * s) / 2 + 1e-9) * 2),
    h: Math.max(2, Math.trunc((ih * fit * s) / 2 + 1e-9) * 2),
    fracW: (iw * fit) / W,
    fracH: (ih * fit) / H,
  };
}

/** The size of the layer made of a picture (`transformChain`, or with `smooth` `smoothTransformStages`), where that is certain. */
export function layerSize(
  tf: AnimatedTransform,
  W: number,
  H: number,
  source: { width?: number; height?: number; sar?: number } | undefined,
  smooth: boolean,
  frameAspect?: FrameAspect,
): { width: number; height: number } | undefined {
  if (smooth) return { width: W, height: H };
  const { base } = tf;
  // What a crop leaves depends on how the recording stores its colours. A border, a shadow or a turn makes the layer larger.
  if (!source?.width || !source.height || tf.scale || tf.rotation || base.rotation || base.borderWidth || base.shadow ||
    hasAnimatedCrop(tf) || base.cropLeft || base.cropRight || base.cropTop || base.cropBottom) return;
  const { w, h } = fittedLayerSize(source.width * (source.sar ?? 1), source.height, W, H, base.scale, frameAspect);
  return { width: w, height: h };
}

/**
 * The size of the layer made of a picture (`transformChain`, or with `smooth` `smoothTransformStages`), if it keeps at
 * most half of the picture's pixels. Its colours are worked out on the small picture then, as they are for a preview copy:
 * in full size they took most of the time that a large HDR, Log or graded recording took.
 */
export function shrinksPicture(
  tf: AnimatedTransform,
  W: number,
  H: number,
  source: { width?: number; height?: number; sar?: number } | undefined,
  smooth: boolean,
  frameAspect?: FrameAspect,
): { width: number; height: number } | undefined {
  // A size that changes on every picture is one that zscale would have to start over for.
  if (!source?.width || !source.height || (tf.scale && !smooth)) return;
  const { base } = tf, whole = hasAnimatedCrop(tf);
  const width = source.width * (whole ? 1 : Math.max(0.01, 1 - base.cropLeft - base.cropRight));
  const height = source.height * (whole ? 1 : Math.max(0.01, 1 - base.cropTop - base.cropBottom));
  const shown = { width: width * (source.sar ?? 1), height };
  const work = smooth ? smoothWorkingSize(W, H, tf.maxScale, shown) : { width: W, height: H, sRel: base.scale };
  const { w, h } = fittedLayerSize(shown.width, shown.height, work.width, work.height, work.sRel, frameAspect);
  return 2 * w * h <= width * height ? { width: w, height: h } : undefined;
}

function cropFraction(before: number, after: number): string {
  return fnum(Math.max(0.01, 1 - before - after));
}

/** Visible rectangle of a static, opaque 4:2:0 original with the canvas size and square pixels.
 * Keep the normal crop and scale, then take exactly the pixels overlay would put on the canvas. */
export function opaqueCanvasWindow(base: Transform, W: number, H: number): { crop?: string } | undefined {
  if (base.scale < 1 || base.rotation || base.flipX || base.flipY || base.cornerRadius || base.borderWidth || base.shadow) return;
  // crop rounds each dimension down to a whole chroma sample before contain-fit.
  const iw = 2 * Math.floor(W * Number(cropFraction(base.cropLeft, base.cropRight)) / 2);
  const ih = 2 * Math.floor(H * Number(cropFraction(base.cropTop, base.cropBottom)) / 2);
  if (!iw || !ih) return;
  const { w, h } = fittedLayerSize(iw, ih, W, H, base.scale);
  // overlay truncates towards zero, then rounds down to an even pixel, including for negatives.
  const origin = (canvas: number, layer: number, offset: number) =>
    -2 * Math.floor(Math.trunc((canvas - layer) / 2 + Number(fnum(offset)) * canvas) / 2);
  const x = origin(W, w, base.x), y = origin(H, h, base.y);
  if (x < 0 || y < 0 || x + W > w || y + H > h) return;
  if (w === W && h === H) return {}; // blend itself checks both dimensions.
  // A changed source shape invalidates the computed origin. Fail the crop so delivery
  // retries with normal overlays, even when the smaller rectangle would still fit.
  return { crop: `crop=w='if(eq(iw,${w}),${W},0)':h='if(eq(ih,${h}),${H},0)':x=${x}:y=${y}` };
}

/**
 * Clear pixels around the canvas a moving layer is drawn on, `sRel` of its size. `perspective` repeats the outermost pixels
 * over everything past them, so those have to be transparent. A border or a shadow that doesn't fit on the canvas, as round
 * a clip that fills it, needs room for itself too: cut off there, its colour filled the picture around a clip that got smaller.
 */
function canvasRim(base: Transform, W: number, H: number, sRel: number): number {
  const reach = borderPixels(base, H) + (shadowShape(base.shadow, H)?.pad ?? 0);
  return 2 + (reach > (Math.min(W, H) * (1 - sRel)) / 2 ? reach : 0);
}

/** Whether a clip's border or shadow needs room past the canvas (`canvasRim`), on a picture of this size. */
export function needsEdgeRoom(clip: { transform?: Transform; mask?: ClipMask; keyframes?: TransformKeyframe[] }, W: number, H: number): boolean {
  if (!clip.transform?.borderWidth && !clip.transform?.shadow) return false;
  const tf = resolveTransform({ id: "", transform: clip.transform, mask: clip.mask, keyframes: clip.keyframes });
  return usesCanvasStage(tf) && needsPerspectiveStage(tf) && !hasAnimatedCrop(tf) &&
    canvasRim(tf.base, W, H, smoothWorkingSize(W, H, tf.maxScale).sRel) > 2;
}

let fallbackTransformLabel = 0;
export interface SmoothTransformContext {
  tenBit?: boolean;
  fps: number;
  /** Video whose alpha is known to stay fixed after the clip and track effects. */
  constantAlpha?: boolean;
  /** Single-frame render (or pre-loop static frame): no subsequent frames to reuse a mask across. */
  singleFrame?: boolean;
  /** Clip-local time in seconds at `perspective`'s first frame (`on = 1`). */
  startTime: number;
  /** Stored size, alpha and sample aspect ratio (`sampleAspectRatio`; 1 when absent). */
  source?: { width?: number; height?: number; hasAlpha?: boolean; sar?: number };
  /** Logical project aspect ratio when `(W, H)` was rounded to even dimensions. */
  frameAspect?: FrameAspect;
  /** Allocator for unique internal filter labels (for rounded border / shadow). */
  nextName?: () => string;
  /** Steps that change each pixel by its own colour alone, done once the picture has its size (`shrinksPicture`). */
  colors?: readonly string[];
}

export interface SmoothTransformStages {
  /** Static per-image preparation (crop, pre-scale, optional corner radius & transparent pad). For stills, runs once before looping. */
  prepare: string[];
  /** Per-frame subpixel transform (`animatedCrop`, `perspective`, optional crop/post-scale/unpremultiply, `mask`, `format=yuva420p`). */
  animate: string[];
}

/**
 * Subpixel-accurate canvas-aligned transform & mask pipeline.
 * - Uses FFmpeg's `perspective` filter with cubic interpolation for smooth animated/transformed x, y, scale, and rotation
 *   so slow zooms, pans, and rotations never stair-step or wobble.
 * - Supports per-frame subpixel-antialiased crop (`cropLeft/Right/Top/Bottom`) and canvas-space masks (`linear`/`circle`/`rect`).
 * - Skips `perspective` entirely when x/y/scale/rotation are all identity (e.g. mask-only or crop-only animations).
 *
 * Output is a full canvas-sized (`W x H`) `yuva420p` or `yuva420p10le` layer ready to overlay at `(0, 0)`.
 */
export function smoothTransformStages(
  tf: AnimatedTransform,
  W: number,
  H: number,
  ctx: SmoothTransformContext,
): SmoothTransformStages {
  const { base } = tf;
  const animCrop = hasAnimatedCrop(tf);
  const usePerspective = needsPerspectiveStage(tf);
  const layerFormat = ctx.tenBit ? "format=yuva420p10le" : "format=yuva420p";
  const prepare: string[] = [];
  const cropW = Math.max(0.01, 1 - base.cropLeft - base.cropRight);
  const cropH = Math.max(0.01, 1 - base.cropTop - base.cropBottom);
  const hasStaticCrop = !animCrop && !!(base.cropLeft || base.cropRight || base.cropTop || base.cropBottom);

  // Fast path: identity x/y/scale/rotation with animated crop and/or mask — no `perspective` resampling needed.
  if (!usePerspective) {
    const nextName = ctx.nextName ?? (() => `tf${fallbackTransformLabel++}`);
    if (hasStaticCrop) {
      prepare.push(
        `crop=w='trunc(iw*${fnum(cropW)})':h='trunc(ih*${fnum(cropH)})':x='trunc(iw*${fnum(base.cropLeft)})':y='trunc(ih*${fnum(base.cropTop)})'`,
      );
    }
    if (base.flipX) prepare.push("hflip");
    if (base.flipY) prepare.push("vflip");
    prepare.push(
      containScaleFilter(W, H, "", "", ctx.frameAspect, !!ctx.colors?.length),
      ...ctx.colors ?? [],
      layerFormat,
    );
    const animate: string[] = [];
    if (animCrop) {
      animate.push(
        animatedCropFilter(tf),
        `pad=w=${W}:h=${H}:x='(ow-iw)/2':y='(oh-ih)/2':color=black@0`,
      );
      if (tf.mask) {
        animate.push(applyCanvasMask(tf.mask, W, H, {
          constantAlpha: false,
          tenBit: ctx.tenBit,
          singleFrame: ctx.singleFrame,
          nextName,
        }));
      }
    } else {
      const cornerOpaque = ctx.constantAlpha ?? ctx.source?.hasAlpha === false;
      if (base.cornerRadius || base.borderWidth) {
        prepare.push(...cornerAndBorderFilters(base, H, { opaque: cornerOpaque, tenBit: ctx.tenBit, singleFrame: ctx.singleFrame, nextName }));
      }
      const sh = shadowFilter(base.shadow, H, nextName, ctx.tenBit);
      if (sh) prepare.push(sh);
      if (base.borderWidth || base.shadow) {
        prepare.push(
          `pad=w='max(${W},iw)':h='max(${H},ih)':x='(ow-iw)/2':y='(oh-ih)/2':color=black@0`,
          `crop=${W}:${H}:(iw-${W})/2:(ih-${H})/2`,
        );
      } else {
        prepare.push(`pad=w=${W}:h=${H}:x='(ow-iw)/2':y='(oh-ih)/2':color=black@0`);
      }
      if (tf.mask) {
        const maskTenBit = Boolean(ctx.tenBit) && !(base.borderWidth && base.cornerRadius && !sh);
        if (tf.mask.animated) animate.push(applyCanvasMask(tf.mask, W, H, { tenBit: maskTenBit, singleFrame: ctx.singleFrame, nextName }));
        else {
          prepare.push(applyCanvasMask(tf.mask, W, H, {
            constantAlpha: ctx.constantAlpha,
            tenBit: maskTenBit,
            singleFrame: ctx.singleFrame,
            nextName,
          }));
        }
      }
    }
    return { prepare, animate };
  }

  if (hasStaticCrop) {
    prepare.push(
      `crop=w='trunc(iw*${fnum(cropW)})':h='trunc(ih*${fnum(cropH)})':x='trunc(iw*${fnum(base.cropLeft)})':y='trunc(ih*${fnum(base.cropTop)})'`,
    );
  }
  if (base.flipX) prepare.push("hflip");
  if (base.flipY) prepare.push("vflip");
  const croppedSource = ctx.source?.width && ctx.source?.height
    ? {
      // Displayed width, as the fit below sees it.
      width: Math.max(1, Math.trunc(ctx.source.width * (hasStaticCrop ? cropW : 1))) * (ctx.source.sar ?? 1),
      height: Math.max(1, Math.trunc(ctx.source.height * (hasStaticCrop ? cropH : 1))),
    }
    : undefined;
  const { width: Wp, height: Hp, sRel } = smoothWorkingSize(W, H, tf.maxScale, croppedSource);

  // Stay on the fast unpadded `yuva420p` path when the opaque fitted image fills the entire working canvas
  // at every keyframe pose (typical 16:9 B-roll zoom or full-screen recording zoom): zero RGB round-trip
  // and zero edge clamping against transparent padding.
  let opaqueFullCanvas = false;
  if (
    ctx.source?.hasAlpha === false &&
    !base.cornerRadius &&
    !base.borderWidth &&
    !base.shadow &&
    !base.rotation &&
    !tf.rotation &&
    !animCrop &&
    sRel === 1 &&
    croppedSource
  ) {
    const { w: fittedW, h: fittedH, fracW: fwFrac, fracH: fhFrac } = fittedLayerSize(
      croppedSource.width,
      croppedSource.height,
      Wp,
      Hp,
      1,
      ctx.frameAspect,
    );
    if (fittedW === Wp && fittedH === Hp) {
      opaqueFullCanvas = tf.poses.every(
        (pose) =>
          !pose.rotation &&
          0.5 * fwFrac * pose.scale - Math.abs(pose.x) >= 0.5 - 1e-6 &&
          0.5 * fhFrac * pose.scale - Math.abs(pose.y) >= 0.5 - 1e-6,
      );
    }
  }

  // Contain-fit uses the displayed width (iw*sar) so non-square pixels keep their true shape.
  const sRelStr = sRel === 1 ? "" : `*${fnum(sRel)}`;
  prepare.push(containScaleFilter(Wp, Hp, sRelStr, "", ctx.frameAspect, !!ctx.colors?.length), ...ctx.colors ?? []);

  const rgbFormat = ctx.tenBit ? "format=gbrap16le" : "format=gbrap";
  // A moving crop draws no border and no shadow.
  const B = opaqueFullCanvas ? 0 : animCrop ? 2 : canvasRim(base, Wp, Hp, sRel);
  const PW = Wp + 2 * B;
  const PH = Hp + 2 * B;
  const animate: string[] = [];
  const nextName = ctx.nextName ?? (() => `tf${fallbackTransformLabel++}`);
  if (opaqueFullCanvas) {
    prepare.push(layerFormat);
  } else if (animCrop) {
    // Animated crop runs per frame on the clip's own fitted dimensions (before padding & perspective) so
    // the cropped window stays locked to the image and moves/scales/rotates smoothly with zero halos.
    prepare.push(layerFormat);
    animate.push(
      animatedCropFilter(tf),
      rgbFormat,
      `pad=w=${PW}:h=${PH}:x='(ow-iw)/2':y='(oh-ih)/2':color=black@0`,
      "premultiply=inplace=1",
    );
  } else {
    const cornerOpaque = ctx.constantAlpha ?? ctx.source?.hasAlpha === false;
    if (base.cornerRadius || base.borderWidth) {
      prepare.push(layerFormat, ...cornerAndBorderFilters(base, Hp, { opaque: cornerOpaque, tenBit: ctx.tenBit, singleFrame: ctx.singleFrame, nextName }));
    }
    const sh = shadowFilter(base.shadow, Hp, nextName, ctx.tenBit);
    if (sh) prepare.push(sh);
    // Pad with a transparent border (`canvasRim`) in planar RGB+A and premultiply so out-of-bounds pixels stay
    // transparent and subpixel cubic edges composite without dark halos.
    if (base.borderWidth || base.shadow) {
      prepare.push(
        rgbFormat,
        `pad=w='max(${PW},iw)':h='max(${PH},ih)':x='(ow-iw)/2':y='(oh-ih)/2':color=black@0`,
        `crop=${PW}:${PH}:(iw-${PW})/2:(ih-${PH})/2`,
        "premultiply=inplace=1",
      );
    } else {
      prepare.push(
        rgbFormat,
        `pad=w=${PW}:h=${PH}:x='(ow-iw)/2':y='(oh-ih)/2':color=black@0`,
        "premultiply=inplace=1",
      );
    }
  }

  // `perspective` exposes 1-based output frame count `on` (no `t`), so map `(on-1)/fps` to clip-local time.
  const tExpr = ctx.startTime === 0
    ? `((on-1)/${fnum(ctx.fps)})`
    : `(${fnum(ctx.startTime)}+(on-1)/${fnum(ctx.fps)})`;
  const sExpr = tf.scale
    ? `max(0.001,${tf.scale.replaceAll(T, tExpr)})`
    : fnum(Math.max(0.001, base.scale));
  const txExpr = tf.x ? `(${tf.x.replaceAll(T, tExpr)})` : null;
  const tyExpr = tf.y ? `(${tf.y.replaceAll(T, tExpr)})` : null;
  const rotExpr = tf.rotation ? `((${tf.rotation.replaceAll(T, tExpr)})*${DEG_TO_RAD})` : null;
  const halfW = PW / 2, halfH = PH / 2;
  const pxL = txExpr ? `(-${fnum(halfW)}-(${txExpr})*${Wp})` : fnum(-halfW - base.x * Wp);
  const pxR = txExpr ? `(${fnum(halfW)}-(${txExpr})*${Wp})` : fnum(halfW - base.x * Wp);
  const pyT = tyExpr ? `(-${fnum(halfH)}-(${tyExpr})*${Hp})` : fnum(-halfH - base.y * Hp);
  const pyB = tyExpr ? `(${fnum(halfH)}-(${tyExpr})*${Hp})` : fnum(halfH - base.y * Hp);
  const sMul = sRel === 1 ? "" : `*${fnum(sRel)}`;

  const corner = (px: string, py: string): [string, string] => {
    let rx = px, ry = py;
    if (rotExpr) {
      rx = `((${px})*cos(${rotExpr})+(${py})*sin(${rotExpr}))`;
      ry = `(-(${px})*sin(${rotExpr})+(${py})*cos(${rotExpr}))`;
    } else if (base.rotation) {
      const a = (base.rotation * Math.PI) / 180;
      const c = fnum(Math.cos(a), 8), s = fnum(Math.sin(a), 8);
      rx = `((${px})*${c}+(${py})*${s})`;
      ry = `(-(${px})*${s}+(${py})*${c})`;
    }
    return [
      `${fnum(halfW)}+(${rx})${sMul}/(${sExpr})`,
      `${fnum(halfH)}+(${ry})${sMul}/(${sExpr})`,
    ];
  };
  const [x0, y0] = corner(pxL, pyT);
  const [x1, y1] = corner(pxR, pyT);
  const [x2, y2] = corner(pxL, pyB);
  const [x3, y3] = corner(pxR, pyB);

  animate.push(
    `perspective=x0='${x0}':y0='${y0}':x1='${x1}':y1='${y1}':x2='${x2}':y2='${y2}':x3='${x3}':y3='${y3}':interpolation=cubic:sense=source:eval=frame`,
  );
  if (B > 0) animate.push(`crop=${Wp}:${Hp}:${B}:${B}`);
  if (Wp !== W || Hp !== H) animate.push(`scale=${W}:${H}:flags=bicubic`);
  if (!opaqueFullCanvas) animate.push("unpremultiply=inplace=1", layerFormat);
  if (tf.mask) {
    const maskConstantAlpha = Boolean(ctx.constantAlpha) && (!isAnimatedTransform(tf) || opaqueFullCanvas);
    animate.push(applyCanvasMask(tf.mask, W, H, {
      constantAlpha: maskConstantAlpha,
      tenBit: ctx.tenBit,
      singleFrame: ctx.singleFrame,
      nextName,
    }));
  }
  return { prepare, animate };
}

/**
 * crop → flip → scale (contain-fit × scale) → round corners & border → rotate → drop shadow (→ mask when fallback lacks perspective), as filter strings.
 * With `round`, a layer known to be opaque at its corners' step, of one size throughout, works out its corners once.
 */
export function transformChain(
  tf: AnimatedTransform,
  W: number,
  H: number,
  round?: { opaque: boolean; tenBit?: boolean; singleFrame?: boolean; copyOpaque?: boolean; name: () => string; colors?: readonly string[]; old?: boolean },
  frameAspect?: FrameAspect,
): string[] {
  const { base } = tf;
  const animCrop = hasAnimatedCrop(tf);
  const chain: string[] = [];
  if (!animCrop && (base.cropLeft || base.cropRight || base.cropTop || base.cropBottom)) {
    const w = cropFraction(base.cropLeft, base.cropRight);
    const h = cropFraction(base.cropTop, base.cropBottom);
    chain.push(
      `crop=w='trunc(iw*${w})':h='trunc(ih*${h})':x='trunc(iw*${fnum(base.cropLeft)})':y='trunc(ih*${fnum(base.cropTop)})'`,
    );
  }
  if (base.flipX) chain.push("hflip");
  if (base.flipY) chain.push("vflip");
  // Contain-fit uses the displayed width (iw*sar) so non-square pixels keep their true shape.
  // In scale expressions `t` is the input frame's timestamp (clip-local after setpts).
  const s = tf.scale ? `(${tf.scale.replaceAll(T, "t")})` : fnum(base.scale);
  const eval_ = tf.scale ? ":eval=frame" : "";
  chain.push(containScaleFilter(W, H, `*${s}`, eval_, frameAspect, !!round?.colors?.length), ...round?.colors ?? []);
  chain.push(round?.copyOpaque ? "format=yuv420p" : round?.tenBit ? "format=yuva420p10le" : "format=yuva420p");
  const nextName = round?.name ?? (() => `tf${fallbackTransformLabel++}`);
  if (animCrop) {
    chain.push(animatedCropFilter(tf));
  } else if (base.cornerRadius || base.borderWidth) {
    chain.push(...cornerAndBorderFilters(base, H, {
      opaque: round?.opaque,
      tenBit: round?.tenBit,
      singleFrame: round?.singleFrame,
      dynamicSize: Boolean(tf.scale),
      nextName,
    }));
  }
  const turned = !!(tf.rotation || base.rotation);
  // A turned picture can have an odd size. With a colour for every four pixels its last column or row would go as the shadow gets its room.
  if (turned && base.shadow && round?.tenBit) chain.push("format=yuva444p10le");
  if (tf.rotation) {
    // What the turned picture leaves free is see-through black. Left as it is, it has no colour values at all, which show as green dots along the edge.
    const a = `((${tf.rotation.replaceAll(T, "t")})*PI/180)`;
    chain.push(`rotate=a='${a}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':c=black@0`);
  } else if (base.rotation) {
    const a = `${fnum(base.rotation)}*PI/180`;
    chain.push(`rotate=a=${a}:ow='rotw(${a})':oh='roth(${a})':c=black@0`);
  }
  const sh = shadowFilter(base.shadow, H, nextName, round?.tenBit, turned, round?.old);
  if (sh) chain.push(sh);
  if (tf.mask) {
    if (tf.mask.animated || round?.singleFrame || tf.scale || tf.rotation) {
      chain.push(maskFilter(tf.mask));
    } else {
      const maskTenBit = Boolean(round?.tenBit) && !(base.borderWidth && base.cornerRadius && !sh);
      const cov = maskCoverageExpr(tf.mask);
      chain.push(round?.opaque && !animCrop
        ? repeatCoverageAlpha(cov, nextName(), maskTenBit)
        : multiplyCoverageAlpha(cov, nextName(), maskTenBit));
    }
  }
  return chain;
}

/** overlay x/y expressions centring the layer, offset by normalized x/y (static or keyframed). */
export function overlayPosition(tf: AnimatedTransform, localT: string): { x: string; y: string } {
  const x = tf.x ? `(W-w)/2+(${tf.x.replaceAll(T, localT)})*W` : `(W-w)/2${signed(tf.base.x, "*W")}`;
  const y = tf.y ? `(H-h)/2+(${tf.y.replaceAll(T, localT)})*H` : `(H-h)/2${signed(tf.base.y, "*H")}`;
  return { x, y };
}
