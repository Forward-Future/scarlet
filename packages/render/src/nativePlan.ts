/** One picture plan shared by the Metal and Direct3D renderers. No audio, file encoding or cache policy here. */
import { mediaSourceWindow, parseColor, pictureOrder, planTransitions, snapToFrame, type BlendMode, type ClipMask, type ColorClip, type Effect, type MediaAsset, type MediaClip, type Project,
  type TimeRange, type Timeline, type TransformKeyframe, type TransitionMotion } from "@scarlet/timeline";
import { resolveMediaFileAsync } from "./assetPath.js";
import { hasVisibleCaptions } from "./captionCues.js";
import type { SampleColor } from "./look.js";
import type { CaptionPictures } from "./nativeCaptions.js";
import { changesPicture, clipFilters, clipLook, nativeLooks } from "./nativeLooks.js";
import { carried, glow, inTransition, plainPicture, turn, type LayerFrame, type StoredPicture } from "./nativeMotion.js";
import { blurredParts, flippedBy, hasSdrGrade, isBlur, type BlurredPart } from "./effects.js";
import { IPHONE_STILL_RGB_FILTER } from "./hdr.js";
import { even, fnum } from "./exec.js";
import { buildFilterGraph, type GraphOptions } from "./graph.js";
import { overlayWindow, sectionPictureClock } from "./graphOptimize.js";
import { COARSE_TICK, FRAME_SLACK, clipPlacement, colorToRgba, endsAtCut, fillsFrames, fittedLayerSize, hasAnimatedCrop, holdsFrame, pictureEase, previewCopyHeight,
  proxyHeightForClip, needsPerspectiveStage, ramps, resolveTransform, roundedCanvasAspect, smoothWorkingSize, stopsShort, usesCanvasStage, wholeFrameShift, type Placement,
  type AnimatedMask, type AnimatedTransform, type FrameAspect } from "./graphTransform.js";
import { ROUNDED, beatOf, counted, earlyEnd, exactRate, hair, hasSteadyRate, isUneven, nearsEnd, pictureAt, pictureFrom, pictureOn, sameRate } from "./pictureSeek.js";
import { followSteps } from "./pictureSteps.js";
import { pictureTimes } from "./pictureTimes.js";
import { motionsIn } from "./transitions.js";
import { hexDump, isStillAsset, parseRate, probeMedia, quarterTurns, sampleAspectRatio, singleLayerHevc, stillNeeds, unnamedMatrix,
  type FfprobeOutput, type ProbeResult } from "./probe.js";

type LayerMask = [x: number, y: number, halfWidth: number, halfHeight: number, corner: number, degrees: number, feather: number, outside: 0 | 1];

export interface NativeLayer {
  tenBit?: true;
  path: string;
  /** Nearest PTS by default. With seek, advance step source pictures from the first PTS at or after time. */
  time: number;
  seek?: boolean;
  step?: number;
  /** A leading gap some platform decoders remove from movie timestamps. */
  sourceStart?: number;
  /** The source interval in the selected file. Check actual sample timestamps at the cut. */
  sourceIn?: number;
  sourceOut?: number;
  /** Destination pixels, then source texture coordinates. Both origins are top left. */
  x: number; y: number; w: number; h: number;
  sx: number; sy: number; sw: number; sh: number;
  /** Mirror what the source coordinates show, inside the same destination. */
  flipX?: true;
  flipY?: true;
  /** Degrees clockwise about the middle of the destination, which is where the layer lies before that. */
  rotation?: number;
  /** A rounded rectangle of the canvas the finished layer is seen through: its middle, half its size, corner radius,
   * degrees clockwise, how many pixels its edge fades over, and 1 to see what is outside it instead. */
  mask?: LayerMask;
  opacity: number;
  /** How its color, with its border and shadow, mixes with what is under it. */
  blend?: Exclude<BlendMode, "normal">;
  /** Parts of the file's picture to blur or cut into blocks, in its own pixels and in order, before anything else is done to it. */
  blur?: BlurredPart[];
  /** The file with the table its colors are looked up in next. */
  look?: string;
  /** The finished layer on its way to a color: how much of its brightness and of its own color is left, then straight RGB. */
  fade?: [luma: number, color: number, r: number, g: number, b: number];
  radius: number;
  shadow: boolean;
  border?: number;
  borderRGBA?: [number, number, number, number];
  /** Horizontal and vertical offset, sigma in pixels, opacity and straight RGB. */
  shadowStyle?: [number, number, number, number, number, number, number];
}

export interface NativeRequest {
  width: number;
  height: number;
  fps: number;
  format: "jpeg" | "bgra";
  frames: NativeLayer[][];
  /** An exact-size AVC source exists. The worker checks each potential copy independently. */
  hasAvcSource?: boolean;
}

export interface NativePlanOptions extends Pick<GraphOptions, "mediaRoot" | "lutRoots" | "ffmpegPath" | "pictureSource" | "signal" | "transitions"> {
  start: number;
  count: number;
  width: number;
  height: number;
  format: NativeRequest["format"];
  outputHdr?: "hlg" | "pq";
  /** A paused seek uses the source picture on screen at start. A playback section starts a new decode there. */
  singleFrame?: boolean;
  /** A picture for a model to check: drawn from every source pixel, by workers of its own (`renderNativeFrames`). */
  check?: boolean;
  /** Draws a section's captions, once the rest of it can be drawn. Without it a captioned section is left to FFmpeg. */
  captions?: CaptionPictures;
  /** The first unsupported feature in this section. Never include media or project identifiers. */
  onFallback?: (reason: string) => void;
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));
/** A clip's blend mode, where the engine mixes it in itself. */
export const nativeBlend = ({ blendMode }: Pick<MediaClip | ColorClip, "blendMode">) => blendMode === "normal" || !nativeLooks() ? undefined : blendMode;
/** Whether the engine draws a transition: any but an imported one. */
const nativeMove = ({ type }: TransitionMotion) => type === "dissolve" || type === "push" || type === "wipe" || (type !== "pack" && nativeLooks());
/** Whether the engine draws a clip's transitions which only FFmpeg could draw before. */
export const nativeMoves = (moves: readonly TransitionMotion[]) => moves.some(m => m.type !== "dissolve" && m.type !== "push" && nativeMove(m));
export const blackBackground = (background: string) => {
  const { r, g, b, alpha } = colorToRgba(background, [-1, -1, -1]);
  return !r && !g && !b && alpha === 1;
};
/**
 * Whether the engine draws a clip's shape in a way of its own: turned, mirrored, masked, or moving with a push, which only FFmpeg could draw
 * before, or with soft edges or a shadow, which the Mac's drew differently.
 */
export function nativeShape(clip: MediaClip, asset?: MediaAsset, moves: readonly TransitionMotion[] = []) {
  const tf = resolveTransform(clip), { base } = tf;
  return !!((asset?.hasAlpha && !isStillAsset(asset)) || base.borderWidth || base.cornerRadius || base.shadow || base.flipX || base.flipY || base.rotation || tf.rotation || tf.mask ||
    (usesCanvasStage(tf) && moves.some(m => m.type === "push")));
}
const precision = (n: number) => Number(fnum(n));
/** FFmpeg's overlay starts a layer on a whole chroma sample. */
export const overlayPixel = (n: number) => 2 * Math.floor(Math.trunc(n) / 2);
/** The matrices a table can bring to Rec. 709, by ffprobe's names. Two of them are the same numbers. */
const MATRICES: Record<string, SampleColor["matrix"]> = { bt709: "bt709", bt2020nc: "bt2020nc", smpte170m: "smpte170m", bt470bg: "smpte170m" };
/** Whether a clip's colors may come from a table: a recording's, in an ordinary video, where the engine has them. */
const takesTable = (asset: MediaAsset, opts: NativePlanOptions) => nativeLooks() && asset.kind === "video" && !opts.outputHdr;

/** Compute the segment and eased progress once for all properties, including the mask. */
function sampler(keys: TransformKeyframe[]) {
  const curve = keys.map(key => pictureEase(key.ease));
  const time = keys.map(key => precision(key.time));
  return (at: number) => {
    const next = time.findIndex(t => t > at);
    const i = next < 0 ? keys.length - 1 : Math.max(0, next - 1);
    const a = keys[i], b = next > 0 ? keys[next] : undefined;
    const duration = a && b ? precision(b.time - a.time) : 0;
    const mix = duration ? curve[i]!((at - time[i]!) / duration) : 0;
    return (get: (key: TransformKeyframe) => number, base: number) => {
      if (!a) return base;
      const start = get(a);
      return precision(start) + (b && mix ? precision(get(b) - start) * mix : 0);
    };
  };
}

/** A clip's mask on the canvas, as `maskCoverageExpr` works it out: "all" or "nothing" when the clip is seen whole or not at all. */
function maskWindow({ shape, invert }: AnimatedMask, field: (key: Exclude<keyof ClipMask, "shape" | "invert">, fallback: number) => number,
  W: number, H: number): LayerMask | "all" | "nothing" {
  const within = (n: number, most: number) => Math.min(most, Math.max(0, n));
  const soft = within(field("feather", 0), .5), outside = invert ? 1 : 0, empty = invert ? "all" : "nothing";
  if (shape === "linear") {
    const degrees = field("angle", 0), [c, s] = turn(degrees);
    // How far the canvas reaches along the wipe, and how far its edge has come.
    const reach = .5 * W * Math.abs(c) + .5 * H * Math.abs(s), feather = Math.max(1, soft * 2 * reach);
    const edge = clamp(field("progress", 1)) * (2 * reach + feather) - reach - .5 * feather;
    // Everything on one side of a line is a rectangle whose other sides are far away.
    const far = 4 * reach + 4;
    return [.5 * W + c * (edge - far), .5 * H + s * (edge - far), far, far, 0, degrees, feather, outside];
  }
  if (shape === "circle") {
    const corner = .5 * Math.hypot(W, H), feather = Math.max(1, soft * corner), radius = within(field("radius", 1), 2);
    const size = radius * (corner + feather) - .5 * feather;
    return radius ? [W * field("centerX", .5), H * field("centerY", .5), size, size, size, 0, feather, outside] : empty;
  }
  const w = .5 * W * within(field("width", 1), 2), h = .5 * H * within(field("height", 1), 2);
  return w && h ? [W * field("x", .5), H * field("y", .5), w, h, Math.min(w, h) * 2 * within(field("cornerRadius", 0), .5), 0,
    Math.max(1, soft * Math.min(W, H)), outside] : empty;
}

/** Whether an opaque layer hides everything under it. */
function covers(layer: NativeLayer, width: number, height: number) {
  const { x, y, w, h, rotation = 0 } = layer;
  if (layer.opacity !== 1 || layer.blend || layer.radius || layer.mask || rotation % 90) return false;
  const aside = rotation % 180 ? (w - h) / 2 : 0; // A quarter turn swaps the sides, about the same middle.
  return x + aside <= 0 && y - aside <= 0 && x + w - aside >= width && y + h + aside >= height;
}

/** Trim without moving what remains (animated crop, or a rectangular mask in canvas coordinates). */
function intersect(layer: NativeLayer, left: number, top: number, right: number, bottom: number) {
  const x = Math.max(left, layer.x), y = Math.max(top, layer.y);
  const w = Math.min(right, layer.x + layer.w) - x, h = Math.min(bottom, layer.y + layer.h) - y;
  if (w <= 0 || h <= 0) { layer.opacity = 0; return; }
  // A mirrored picture loses the opposite side of its source.
  layer.sx += layer.sw * (Math.max(0, layer.flipX ? layer.x + layer.w - x - w : x - layer.x) / layer.w);
  layer.sy += layer.sh * (Math.max(0, layer.flipY ? layer.y + layer.h - y - h : y - layer.y) / layer.h);
  layer.sw = Math.min(1 - layer.sx, layer.sw * (w / layer.w));
  layer.sh = Math.min(1 - layer.sy, layer.sh * (h / layer.h));
  Object.assign(layer, { x, y, w, h });
}

/** Where a clip's picture goes, for any time in the clip. `stored` is how many quarter turns clockwise bring the file's picture upright. */
function layout(tf: AnimatedTransform, clip: Partial<Pick<MediaClip, "keyframes">> & Pick<MediaClip | ColorClip, "mask" | "blendMode">, source: Pick<ProbeResult, "path" | "width" | "height" | "pixFmt">,
  stored: number, W: number, H: number, aspect?: FrameAspect, [flippedX, flippedY] = flippedBy([])) {
  const base = tf.base, flipX = !!base.flipX !== flippedX, flipY = !!base.flipY !== flippedY;
  const keys = [...clip.keyframes ?? []].sort((a, b) => a.time - b.time);
  const poseAt = sampler(keys.filter(k => !k.mask || Object.keys(k.transform).length));
  const maskAt = sampler(keys.filter(k => k.mask));
  const animatedCrop = hasAnimatedCrop(tf);
  const smooth = usesCanvasStage(tf);
  const { width, height } = source;
  // The reference crop rounds the width and origin down to whole chroma samples before scaling.
  const format = source.pixFmt ?? "", [dx, dy] = /420/.test(format) ? [2, 2] : /422/.test(format) ? [2, 1] : [1, 1];
  const crop = (n: number, v: number, d: number) => d * Math.floor(n * precision(v) / d);
  const iw = animatedCrop ? width : crop(width, Math.max(.01, 1 - base.cropLeft - base.cropRight), dx);
  const ih = animatedCrop ? height : crop(height, Math.max(.01, 1 - base.cropTop - base.cropBottom), dy);
  if (!iw || !ih) return;
  // An effect mirrors the whole picture first, and what is cropped from it then is on the file's other side.
  const cut = (from: number, size: number, side: number, flipped: boolean) => (flipped ? side - size - from : from) / side;
  const sx = animatedCrop ? 0 : cut(Math.min(width - iw, crop(width, base.cropLeft, dx)), iw, width, flippedX);
  const sy = animatedCrop ? 0 : cut(Math.min(height - ih, crop(height, base.cropTop, dy)), ih, height, flippedY);
  const working = smooth ? smoothWorkingSize(W, H, tf.maxScale, { width: iw, height: ih }) : { width: W, height: H, sRel: 1 };
  // FFmpeg draws the border and the shadow of a moving clip on its working canvas, before it moves. A moving crop has neither.
  const border = base.borderWidth && !animatedCrop ? Math.max(1, Math.round(base.borderWidth * working.height / 1080)) : 0;
  const stroke = colorToRgba(base.borderColor ?? "#ffffff");
  const shadow = animatedCrop || !base.shadow ? undefined : typeof base.shadow === "object" ? base.shadow : {};
  const tint = colorToRgba(shadow?.color ?? "#000000", [0, 0, 0]);
  const cast = shadow && { x: Math.round((shadow.offsetX ?? 0) * working.height / 1080), y: Math.round((shadow.offsetY ?? 10) * working.height / 1080),
    blur: Math.max(.5, (shadow.blur ?? 18) * working.height / 1080) };
  const rim = border + (cast ? even(Math.max(4, Math.ceil(cast.blur * 3 + Math.max(Math.abs(cast.x), Math.abs(cast.y)) + 4))) : 0);
  const fitted = fittedLayerSize(iw, ih, working.width, working.height, smooth ? working.sRel : base.scale, aspect);
  // FFmpeg mixes a blended layer in RGB, which has no chroma samples to start on.
  const blend = nativeBlend(clip), firstPixel = blend ? Math.trunc : overlayPixel;
  /** The layer, carried across the canvas by its transitions, and the frame FFmpeg draws it into. */
  return (at: number, opacity: number, way: { x: number; y: number }): { layer: NativeLayer; frame: LayerFrame } => {
    const pose = poseAt(at);
    const value = (key: keyof TransformKeyframe["transform"]) =>
      pose(k => k.transform[key] ?? base[key], base[key]);
    const scale = smooth ? Math.max(.001, value("scale")) / working.sRel : 1, zoom = scale * W / working.width;
    const w = fitted.w * zoom, h = fitted.h * zoom;
    const degrees = smooth ? value("rotation") : precision(base.rotation), [c, s] = turn(degrees);
    let middleX = W / 2, middleY = H / 2, frame: LayerFrame = { x: 0, y: 0, w: W, h: H };
    if (smooth && !needsPerspectiveStage(tf)) {
      // Only a mask or a moving crop. FFmpeg's pad starts the layer on a whole chroma sample.
      middleX += 2 * Math.trunc((W - w) / 4 - rim / 2) + w / 2 + rim - W / 2;
      middleY += 2 * Math.trunc((H - h) / 4 - rim / 2) + h / 2 + rim - H / 2;
    } else if (smooth) {
      // FFmpeg perspective maps integer pixel indices, while the GPUs interpolate
      // from pixel centers. Convert the half-texel difference through the zoom, the turn and
      // the intermediate working size before translating to output coordinates.
      middleX += value("x") * W + .5 * (W / working.width - zoom * (c - s));
      middleY += value("y") * H + .5 * (W / working.width - zoom * (c + s));
    } else {
      // The reference overlay snaps the first pixel of everything it draws to chroma pixels: the border and shadow too,
      // and the box around a layer that was turned.
      const place = (across: number, along: number, canvas: number, offset: number) => {
        const size = (degrees ? Math.round(Math.abs(across * c) + Math.abs(along * s)) : across) + 2 * (rim - border);
        return [firstPixel((canvas - size) / 2 + offset), size] as const;
      };
      const outerW = w + 2 * border, outerH = h + 2 * border;
      const [x, across] = place(outerW, outerH, W, precision(base.x) * W + way.x), [y, along] = place(outerH, outerW, H, precision(base.y) * H + way.y);
      frame = { x, y, w: across, h: along };
      middleX = x + across / 2;
      middleY = y + along / 2;
    }
    // FFmpeg puts the picture inside a border on a whole chroma sample, so an odd border leaves it off center.
    if (border % 2) {
      middleX -= zoom * (c - s);
      middleY -= zoom * (c + s);
    }
    const x = middleX - w / 2, y = middleY - h / 2;
    const layer: NativeLayer = { path: source.path, time: 0, x, y, w, h, sx, sy, sw: iw / width, sh: ih / height,
      ...(flipX && { flipX: true }), ...(flipY && { flipY: true }), ...(degrees % 360 && { rotation: degrees }),
      opacity, radius: 0, shadow: !!shadow };
    if (blend) layer.blend = blend;
    if (border) {
      layer.border = border * zoom;
      layer.borderRGBA = [stroke.r / 255, stroke.g / 255, stroke.b / 255, stroke.alpha];
    }
    if (cast) {
      // A shadow falls the same way however a still layer is turned. One that moves was drawn before, and turns with it.
      const [dx, dy] = smooth ? [cast.x * c - cast.y * s, cast.x * s + cast.y * c] : [cast.x, cast.y];
      layer.shadowStyle = [dx * zoom, dy * zoom, cast.blur * zoom, (shadow!.opacity ?? .45) * tint.alpha, tint.r / 255, tint.g / 255, tint.b / 255];
    }
    if (animatedCrop) {
      intersect(layer, x + w * clamp(value("cropLeft")), y + h * clamp(value("cropTop")),
        x + w * (1 - clamp(value("cropRight"))), y + h * (1 - clamp(value("cropBottom"))));
      // What is left still turns about the middle of the whole picture.
      const dx = layer.x + layer.w / 2 - middleX, dy = layer.y + layer.h / 2 - middleY;
      layer.x += dx * c - dy * s - dx;
      layer.y += dx * s + dy * c - dy;
    }
    layer.radius = (base.cornerRadius ?? 0) * Math.min(layer.w, layer.h);
    if (tf.mask) {
      const mask = maskAt(at), given: Partial<ClipMask> = clip.mask ?? {}, circle = tf.mask.shape === "circle";
      const seen = maskWindow(tf.mask, (key, fallback) => {
        const base = given[key] ?? (key === "radius" ? given.progress : undefined) ?? fallback;
        return mask(k => k.mask?.[key] ?? (key === "radius" && circle ? k.mask?.progress : undefined) ?? base, base);
      }, W, H);
      if (seen === "nothing") layer.opacity = 0;
      else if (seen !== "all") {
        const [mx, my, mw, mh, corner, , feather, outside] = seen, sides = [mx - mw, my - mh, mx + mw, my + mh] as const;
        // Between whole pixels a sharp window is an ordinary crop, which leaves an untouched recording untouched.
        if (tf.mask.shape === "rect" && !corner && !outside && feather === 1 && !layer.radius && !layer.rotation && !rim &&
            sides.every(side => Math.abs(side - Math.round(side)) < 1e-6)) intersect(layer, ...sides);
        else layer.mask = seen;
      }
    }
    if (smooth && (way.x || way.y)) {
      // The finished canvas is carried, with the layer and its mask on it.
      const dx = firstPixel(way.x), dy = firstPixel(way.y);
      layer.x += dx;
      layer.y += dy;
      if (layer.mask) layer.mask = layer.mask.with(0, layer.mask[0] + dx).with(1, layer.mask[1] + dy) as LayerMask;
      frame = { x: dx, y: dy, w: W, h: H };
    }
    if (stored) {
      // The same picture, from a file that keeps it on its side or upside down.
      const { sx, sy, sw, sh, flipX, flipY } = layer;
      Object.assign(layer, stored === 1 ? { sx: sy, sy: 1 - sx - sw } : stored === 3 ? { sx: 1 - sy - sh, sy: sx } : { sx: 1 - sx - sw, sy: 1 - sy - sh });
      layer.rotation = degrees + stored * 90;
      if (stored !== 2) {
        const aside = (layer.w - layer.h) / 2;
        Object.assign(layer, { x: layer.x + aside, y: layer.y - aside, w: layer.h, h: layer.w, sw: sh, sh: sw });
        delete layer.flipX;
        delete layer.flipY;
        if (flipY) layer.flipX = true;
        if (flipX) layer.flipY = true;
      }
    }
    return { layer, frame };
  };
}

/** A clip's blur effects in the pixels of its file, which can keep the picture on its side or upside down. */
function storedParts(effects: readonly Effect[], { width, height }: ProbeResult, stored: number) {
  return blurredParts(effects, width!, height!)?.map(([x, y, w, h, ...rest]): BlurredPart => stored === 1 ? [y, width! - x - w, h, w, ...rest]
    : stored === 2 ? [width! - x - w, height! - y - h, w, h, ...rest] : stored === 3 ? [height! - y - h, x, h, w, ...rest] : [x, y, w, h, ...rest]);
}

async function picture(asset: MediaAsset, clip: MediaClip, trackEffects: readonly Effect[] | undefined, opts: NativePlanOptions, from: number, duration: number, single: boolean) {
  const still = isStillAsset(asset);
  let proxy;
  if (opts.pictureSource && !still && !(single && clip.freezeFrame)) {
    const needed = proxyHeightForClip(clip, asset, opts.width, opts.height, trackEffects);
    if (needed !== undefined) {
      proxy = await opts.pictureSource(asset, from, from + duration, needed);
      const less = previewCopyHeight(needed);
      if (!proxy && !single && less < needed) proxy = await opts.pictureSource(asset, from, from + duration, less, true);
      if (proxy && (proxy.start > from + 1e-6 || (clip.freezeFrame && proxy.start !== 0))) proxy = undefined;
    }
  }
  const file = proxy?.file ?? await resolveMediaFileAsync(opts.mediaRoot, asset, opts.signal);
  if (!file || !(still ? /\.(png|jpe?g|bmp)$/i : /\.(mov|mp4|m4v)$/i).test(file)) return;
  const source = await probeMedia(file, { signal: opts.signal, imported: proxy ? undefined : asset })
    .catch(() => { opts.signal?.throwIfAborted(); return undefined; });
  if (!source || !source.width || !source.height || source.videoStreamCount !== 1 || still !== source.isStillImage) return;
  const { hdr, log } = source.color ?? {};
  let samples: SampleColor | undefined;
  // A phone held upright keeps its pictures on their side, and asks for a turn when they are shown.
  let stored: number | undefined = 0;
  if (still) {
    if (hdr || log) return;
    const needs = await stillNeeds(file, opts.signal).catch(() => { opts.signal?.throwIfAborted(); return undefined; });
    if (!needs) return;
    stored = needs.turns;
  } else {
    // A 10-bit layer stays in the destination transfer. Never ask AVFoundation
    // to infer a tone map or to convert an unknown matrix.
    const tenBit = source.pixFmt === "yuv420p10le", table = takesTable(asset, opts);
    const proRes = source.videoCodec === "prores" && (source.videoCodecTag === "ap4h" || source.videoCodecTag === "ap4x");
    const stream = (source.raw as FfprobeOutput).streams?.find(s => s.codec_type === "video");
    if (source.displayMatrix || source.rotation) stored = quarterTurns(stream?.side_data_list?.find(d => d.displaymatrix)?.displaymatrix);
    if (!stream || (stream.field_order && !["progressive", "unknown"].includes(stream.field_order)) ||
        source.repairYuvTags || (asset.hasAlpha && !source.hasAlpha)) return;
    // One that names no matrix is read as players read it, and its preview copy as the recording is.
    const named = unnamedMatrix(source, asset) ?? stream.color_space ?? "bt709";
    const matrix = MATRICES[named === "bt601" ? "smpte170m" : named], full = stream.color_range === "pc", wide = matrix === "bt2020nc";
    // Only a table brings samples of another range or matrix to ordinary video.
    if (!matrix || (stream.color_range && !full && stream.color_range !== "tv") || (!table && (full || !(hdr ? wide : matrix === "bt709")))) return;
    if (hdr) {
      // A PQ picture's peak is in its file's own metadata, which no table knows.
      if (hdr !== opts.outputHdr && !(table && hdr === "hlg" && asset.color?.hdr === "hlg")) return;
      if (!wide || full || stream.color_primaries !== "bt2020" || source.videoCodec !== "hevc" || !tenBit ||
          stream.color_transfer !== (hdr === "hlg" ? "arib-std-b67" : "smpte2084")) return;
    } else if (!(table && asset.color?.log)) {
      // FFmpeg draws the primaries and the curve an ordinary recording names as if they were Rec. 709's.
      if (log || wide || source.color?.gamut || (!table && (source.color?.primaries || source.color?.transfer))) return;
    }
    if (!proRes) {
      if (source.hasAlpha || !(source.pixFmt === "yuv420p" || (table && source.pixFmt === "yuvj420p") || (tenBit && (hdr || table)))) return;
      if (source.videoCodec === "hevc") {
        if (!singleLayerHevc(hexDump(stream.extradata))) return;
      } else if (tenBit || source.videoCodec !== "h264") return;
    }
    if (table && (tenBit || full || matrix !== "bt709")) {
      samples = { ...(matrix !== "bt709" && { matrix }), ...(full && { full }), ...(hdr && { primaries: "bt2020", transfer: "arib-std-b67" }) };
    }
    if (sampleAspectRatio(source) !== 1 || source.videoStart === undefined || source.videoStart < 0 ||
        source.videoStartPts === undefined || !(source.fps > 0 && source.fps < 500) || !source.videoTimeBase ||
        Math.abs(source.videoStart - source.videoStartPts * parseRate(source.videoTimeBase)) > 1e-6) return;
  }
  if (stored === undefined) return;
  const end = source.videoDuration && source.videoDuration > 0 ? (source.videoStart ?? 0) + source.videoDuration : Infinity;
  return { source, stored, offset: proxy?.start ?? 0, proxy: !!proxy, end, samples };
}

// On a graded camera cut FFmpeg owns source timestamps, SDR grading and the
// edit clock. Lifting the final SDR canvas to HDR is equivalent only for
// opaque layers. Transitions, titles and ungraded HDR stay on the original graph.
export function gradedCameraCut(project: Project, timeline: Timeline, range: { start: number; end: number },
  transitions: NativePlanOptions["transitions"]) {
  const bg = parseColor(timeline.background);
  if (!bg || bg.alpha !== 1 || !["black", "0x000000"].includes(bg.color) ||
      hasVisibleCaptions(timeline, range, project.settings.fps, project.settings.sampleRate)) return false;
  const assets = new Map(project.media.map(asset => [asset.id, asset]));
  const plan = transitions ?? planTransitions(timeline, assets, project.settings.fps);
  let graded = false;
  for (const track of timeline.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || !clipPlacement(clip, range, .5 / project.settings.sampleRate)) continue;
      if (clip.kind !== "media" || plan.motions.get(clip.id)?.length || clip.transform || clip.keyframes?.length ||
          clip.mask || clip.opacity !== 1 || clip.videoFadeIn || clip.videoFadeOut || clip.reverse || clip.speedKeyframes?.length ||
          (clip.blendMode && clip.blendMode !== "normal")) return false;
      const asset = assets.get(clip.mediaId);
      const effects = [...clip.effects, ...track.effects ?? []].filter(changesPicture);
      if (asset?.kind !== "video" || asset.hasAlpha !== false || !asset.color || asset.color.log ||
          !hasSdrGrade(effects) || effects.some(effect => effect.type !== "color")) return false;
      graded = true;
    }
  }
  return graded;
}

/** What the file of a recording says, or undefined where it can't be read. A preview copy is drawn without it. */
async function recordingOf(asset: MediaAsset, opts: NativePlanOptions): Promise<ProbeResult | undefined> {
  const file = await resolveMediaFileAsync(opts.mediaRoot, asset, opts.signal);
  return file ? probeMedia(file, { signal: opts.signal, imported: asset }).catch(() => { opts.signal?.throwIfAborted(); return undefined; }) : undefined;
}

/** Which picture is on each frame of a clip where no one rule says so: the one that the steps of its own graph put there.
 * `copy` is when in the recording a preview copy begins that is read for it. */
async function graphPictures(project: Project, timeline: Timeline, clip: MediaClip, source: ProbeResult, copy: number | undefined,
  range: TimeRange, count: number, singleFrame: boolean, { mediaRoot, lutRoots, ffmpegPath, signal, outputHdr, width, height }: NativePlanOptions) {
  const times = await pictureTimes(source.path, source);
  const rate = (source.raw as FfprobeOutput).streams?.find(s => s.codec_type === "video")?.r_frame_rate;
  const graph = times && rate ? await buildFilterGraph(project, timeline, range, {
    mediaRoot, lutRoots, ffmpegPath, signal, outputHdr, width, height, singleFrame, only: clip.id, pictureOnly: true, transitions: { motions: new Map(), layers: new Set() },
    pictureSource: async () => copy === undefined ? undefined : { file: source.path, start: copy },
  }).catch(() => { signal?.throwIfAborted(); return undefined; }) : undefined;
  if (!graph) return;
  await graph.cleanup();
  const picture = graph.pictures.get(clip.id);
  // The graph can have its reasons to leave a copy and read the recording.
  if (picture && (copy === undefined || picture.file === source.path)) return followSteps(times!, rate!, picture, project.settings.fps, count);
}

/** A picture over the whole canvas. */
const canvasLayer = (path: string, w: number, h: number): NativeLayer => ({ path, time: 0, x: 0, y: 0, w, h, sx: 0, sy: 0, sw: 1, sh: 1, opacity: 1, radius: 0, shadow: false });

/** Return nothing for the whole request when even one visible frame needs the reference compositor. */
export async function nativePlan(project: Project, timeline: Timeline, opts: NativePlanOptions): Promise<NativeRequest | undefined> {
  const { fps, sampleRate } = project.settings;
  const { start, count, format } = opts;
  const single = opts.singleFrame ?? count === 1;
  const fallback = (reason: string) => { opts.onFallback?.(reason); return undefined; };
  if (!Number.isSafeInteger(count) || count <= 0 || count > 4096 || (single && count !== 1) ||
      !Number.isFinite(start) || start < 0 || !Number.isFinite(fps) || fps <= 0 ||
      ![opts.width, opts.height].every(n => Number.isFinite(n) && n > 0 && n <= 8192)) return fallback("request bounds");
  const width = even(opts.width), height = even(opts.height);
  if (width * height > 36_000_000) return fallback("canvas size");
  const aspect = roundedCanvasAspect(width, height, project.settings);
  // The very number the graph gets for a section that ends on a frame: the pieces a speed ramp is cut into depend on its last digit.
  const until = start + count / fps, frame = snapToFrame(until, fps);
  const range = { start, end: Math.abs(frame - until) < 1e-9 ? frame : until };
  const background = colorToRgba(timeline.background, [-1, -1, -1]), black = blackBackground(timeline.background);
  if (!black && (background.r < 0 || background.alpha !== 1 || opts.outputHdr)) return fallback("background");
  const captioned = hasVisibleCaptions(timeline, range, fps, sampleRate);
  if (captioned) {
    const reason = !opts.captions || opts.outputHdr ? "captions" : opts.captions.unsupported(timeline, range, fps, sampleRate);
    if (reason) return fallback(reason);
  }
  opts.signal?.throwIfAborted();
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const plan = opts.transitions ? { ...opts.transitions, timeline } : planTransitions(timeline, media, fps);
  const frames = Array.from({ length: count }, (): NativeLayer[] => []);
  const covered = new Uint8Array(count);
  const tables: { layers: NativeLayer[]; make: () => Promise<string> }[] = [];
  let hasAvcSource = false;
  /** Adds a clip's layers to a picture, as its transitions leave them. Returns why it can't. */
  const show = (i: number, { layer, frame }: { layer: NativeLayer; frame: LayerFrame }, moves: TransitionMotion[], stored?: StoredPicture, dress?: (layer: NativeLayer) => void, solid = true) => {
    const layers = moves.length ? inTransition(layer, frame, moves, i / fps, width, height, stored) : [layer];
    if (!layers) return "transition";
    for (const layer of layers.reverse()) {
      if (layer.opacity <= 0) continue;
      if (frames[i]!.length >= 64 || (layer.blur?.length ?? 0) > 32) return "layer limit";
      frames[i]!.push(layer);
      dress?.(layer);
      if (solid && covers(layer, width, height)) covered[i] = 1;
    }
  };
  /** Adds a color clip: a small picture, laid out like a photo as large as the canvas. Returns why it can't. */
  const showColor = (clip: ColorClip, trackEffects: readonly Effect[] | undefined, moves: TransitionMotion[], p: Placement, first: number, last: number) => {
    const { r, g, b, alpha } = colorToRgba(clip.color, [-1, -1, -1]), opacity = alpha * clip.opacity;
    const tf = resolveTransform({ id: clip.id, transform: clip.transform, mask: clip.mask });
    if (opts.outputHdr || r < 0 || trackEffects?.some(changesPicture)) return "generated layer";
    if (clip.blendMode && clip.blendMode !== "normal" && !nativeBlend(clip)) return "blend mode";
    // Its own transparency is there before the border and the shadow are drawn, not after.
    if (opacity < 1 && (tf.base.borderWidth || tf.base.shadow)) return "alpha styling";
    const draw = layout(tf, clip, { path: plainPicture(r, g, b), width, height, pixFmt: "yuva420p" }, 0, width, height);
    if (!draw) return "empty crop";
    const short = stopsShort(p, fps, endsAtCut(clip, plan.timeline.tracks, fps), true);
    const shift = Math.round(precision(p.pos) * fps), length = Math.round(precision(p.vis + (short ? 1 / fps : 0)) * 1e6);
    for (let i = Math.max(first, shift); i < last && Math.round((i - shift) / fps * 1e6) < length; i++) {
      const reason = !covered[i] && show(i, draw(0, opacity, carried(moves, i / fps, width, height)), moves);
      if (reason) return reason;
    }
  };
  // Walk top down, so a genuine opaque cover can spare an entire 4K decode underneath it.
  for (const track of plan.timeline.tracks.toReversed()) {
    if (track.kind !== "video" || track.hidden) continue;
    // The glow over a join lies over everything drawn so far: this track's clips, and those under it.
    const glows = new Map(track.clips.flatMap(clip => clip.enabled === false ? [] : motionsIn(plan.motions.get(clip.id), start, range.end)
      .filter(m => m.role === "in" && (m.type === "light" || m.type === "burn"))
      .map(m => [[m.type, fnum(m.start), fnum(m.end)].join(), m] as const)));
    for (const m of [...glows.values()].reverse()) {
      if (opts.outputHdr || !nativeMove(m)) return fallback("transition");
      for (let i = Math.max(0, Math.ceil(Number(fnum(m.start - FRAME_SLACK)) * fps)); i < count && i / fps < Number(fnum(m.end - FRAME_SLACK)); i++) {
        const layer = covered[i] ? undefined : glow(m, i / fps, width, height);
        if (layer) frames[i]!.push(layer);
      }
    }
    for (const clip of pictureOrder(track.clips).toReversed()) {
      if (clip.enabled === false) continue;
      // A flash or imported overlay is drawn above the whole track. Its own
      // clip may be transparent, covered, or outside this half of the join.
      const moves = motionsIn(plan.motions.get(clip.id), start, range.end);
      if (!moves.every(nativeMove) || (opts.outputHdr && nativeMoves(moves))) return fallback("transition");
      const p = clipPlacement(clip, range, .5 / sampleRate);
      if (!p || !holdsFrame(p, fps)) continue;
      const bounds = overlayWindow(p);
      const first = Math.max(0, Math.ceil(Number(bounds.start) * fps)), last = Math.min(count, Math.ceil(Number(bounds.end) * fps));
      if (last <= first || !covered.subarray(first, last).includes(0)) continue;
      if (plan.layers.has(clip.id) && !moves.length) return fallback("transition layer");
      if (clip.kind === "color") {
        const reason = showColor(clip, track.effects, moves, p, first, last);
        if (reason) return fallback(reason);
        continue;
      }
      if (clip.kind !== "media") continue;
      const asset = media.get(clip.mediaId);
      if (!asset) return fallback("missing asset");
      if (asset.kind === "audio" || clip.opacity === 0) continue;
      const still = isStillAsset(asset), held = still || !!clip.freezeFrame;
      const atCut = held && endsAtCut(clip, plan.timeline.tracks, fps);
      if (!holdsFrame(p, fps, held && !atCut)) continue;
      if (clip.sphericalCamera) return fallback("360° camera");
      if (clip.reverse && !clip.freezeFrame) return fallback("reverse");
      const blend = nativeBlend(clip);
      if (clip.blendMode && clip.blendMode !== "normal" && (!blend || opts.outputHdr)) return fallback("blend mode");
      const all = [...clip.effects, ...track.effects ?? []], blurs = all.filter(effect => isBlur(effect.type) && changesPicture(effect));
      if (blurs.length && (opts.outputHdr || !nativeLooks())) return fallback("blur effect");
      const effects = all.filter(effect => !isBlur(effect.type) && effect.type !== "flip"), effect = effects.find(changesPicture);
      // An area that is blurred once the picture is mirrored is measured from its other side.
      const flip = all.findIndex(effect => effect.type === "flip" && changesPicture(effect));
      if (flip >= 0 && blurs.some(blur => blur.type !== "blur" && all.indexOf(blur) > flip)) return fallback("blur effect");
      const table = takesTable(asset, opts);
      const iphoneStill = opts.format === "jpeg" && !opts.outputHdr && asset.color?.hdr === "hlg" && asset.color?.sdrLook === "iphone";
      if (iphoneStill && !table) return fallback("HDR or log");
      const filters = effect || asset.color?.log ? table ? clipFilters(asset, effects, opts) : undefined : [];
      if (!filters) return fallback(!effect ? "HDR or log" : "picture effect");
      if (iphoneStill) filters.push(IPHONE_STILL_RGB_FILTER);
      // The preview copy of an HDR recording is ordinary video already. One of a Log recording is as shot, as the file is.
      const hdr = !!asset.color?.hdr && asset.color.hdr !== opts.outputHdr;
      if (hdr && (opts.outputHdr || !(opts.pictureSource || (table && asset.color?.hdr === "hlg")))) return fallback("HDR or log");
      if (!still && !asset.fps) return fallback("unknown frame rate");
      const tf = resolveTransform(clip);
      const { base } = tf;
      // Its pictures are counted as the graph counts them. While its speed changes, or where they come unevenly, the graph's steps say which is up.
      const moving = asset.kind === "video" && !still, steady = hasSteadyRate(asset), win = mediaSourceWindow(clip, p.local0, p.vis);
      const recording = moving && !steady ? await recordingOf(asset, opts) : undefined;
      const { asset: timed, own: fileRate, end: lastTurn = Infinity } = await counted(asset, recording, fps, opts);
      const byGraph = ramps(clip) || win.end > lastTurn + ROUNDED || (fileRate === undefined && isUneven(recording));
      const rate = timed.fps ?? fps, own = fileRate ?? rate, pace = exactRate(rate, fps);
      const firstPicture = timed.previewClock?.videoStart ?? recording?.videoStart ?? 0;
      const t = still ? 0 : clip.sourceIn + (held ? 0 : p.local0 * clip.speed);
      const hold = !single && !held && !byGraph && asset.kind === "graphic" && p.vis >= 4 / fps - 1e-8 &&
        asset.graphic?.holds?.some(h => h.end - h.start >= 4 / rate &&
          t >= (h.start <= 1e-6 ? 0 : h.start + 1 / rate + 1e-6) &&
          t + p.vis * clip.speed <= (asset.duration && h.end >= asset.duration - .5 / rate ? h.end + 1e-6 : h.end - 1 / rate - 1e-6));
      const clock = single || held || hold || byGraph ? undefined : sectionPictureClock(clip, timed, p, fps, track.effects);
      const sourceAt = (origin: number) => byGraph && !held ? win.start : single ? origin + pictureOn(t, origin, rate) / rate
        : clock ? clock.start / rate : t;
      let from = sourceAt(firstPicture);
      const duration = held || hold ? Math.max(.5, 4 / rate) : clock ? (clock.end + 1 - clock.start) / rate : byGraph ? win.duration : p.vis * clip.speed;
      // Where the file has the first picture at or after a moment.
      const inFile = (seconds: number, early?: number) => pictureAt(pictureFrom(seconds, firstPicture, rate), rate, own, firstPicture, early);
      const [begin, length] = own === rate ? [from, duration] : [inFile(from, 0), inFile(from + duration, 0) - inFile(from, 0)];
      const read = (copies: boolean) => picture(asset, clip, track.effects, copies ? opts : { ...opts, pictureSource: undefined }, begin, length, single);
      let input = await read(true);
      // A preview copy can end early. Its missing pictures say nothing about the original.
      const through = single || held || hold ? from : Math.min(clip.sourceOut, byGraph ? win.end : t + p.vis * clip.speed);
      if (input?.proxy && (from - input.offset >= input.end || through - input.offset > input.end + 1e-6)) input = await read(false);
      // A copy can be even while its recording isn't, or come at another rate than the one its steps are counted at.
      const follow = byGraph || (!!input && !still && (isUneven(input.source) || Math.abs(input.source.fps - own) >= .001));
      const follows = () => input && graphPictures(project, plan.timeline, clip, input.source, input.proxy ? input.offset : undefined, range, count, single, opts);
      let shown = follow ? await follows() : undefined;
      if (follow && !shown && input?.proxy) {
        input = await read(false);
        shown = await follows();
      }
      if (!input) return fallback(hdr ? "HDR or log" : "source unavailable or unsupported");
      if (follow && !shown) return fallback(ramps(clip) ? "speed ramp" : "uneven frame rate");
      const { source, stored, offset, samples } = input;
      if ((filters.length || samples) && source.hasAlpha) return fallback("picture effect");
      const colored = filters.length || samples ? { layers: [] as NativeLayer[], make: () => clipLook(filters, samples ?? {}, { ...opts, asset, effects }) } : undefined;
      if (colored) tables.push(colored);
      const blur = blurs.length ? storedParts(blurs, source, stored) : undefined;
      if (blurs.length && !blur) return fallback("blur effect");
      // A file can round its pictures' times, and a read from the moment of one can then begin with the next. So its
      // moments are a little before the pictures they are for. So are those of a clip that was cut a hair after one.
      const beat = moving && !shown && (steady || fileRate) ? await beatOf(asset.path, source, own, opts) : undefined;
      const counting = !clock && !single && !held && !hold && !shown;
      const onBeat = !!beat && (beat.rounded || own !== rate || pictureFrom(from, firstPicture, rate) < (from - firstPicture) * rate - 1e-4 || (clip.speed !== 1 && counting));
      // An edit can outlast the file's picture track. A read starting past EOF
      // contributes no layer, including when it would have covered the canvas.
      // One that ends just before the sound keeps its last picture until then.
      if (!shown && from - offset >= input.end) {
        const kept = asset.kind === "video" && nearsEnd(asset, { end: through }) && earlyEnd(asset, source) !== undefined;
        if (!single && !held && !hold && !kept && source.previewClock?.startPts === 0 && source.videoFrameCount &&
            Math.abs(input.end * source.fps - source.videoFrameCount) <= .001 && from - offset > input.end + 1e-6) continue;
        return fallback("source ends during playback");
      }
      const copyable = !shown && !colored && !blur && !stored && !held && !hold && source.videoCodec === "h264" && source.width === width && source.height === height;
      // At nearly the project's rate, as 29.97 is in a project at 30, a plain clip has long runs of pictures that follow
      // each other too. Only those named by their first can be copied. The helper counts on from it at the file's average
      // rate, so that has to be the one they come at.
      const counts = copyable && clock?.origin !== undefined && Math.abs(own / fps - 1) < 0.01 && sameRate(own, asset.fps ?? own);
      let opening: number | undefined;
      if (copyable && (!clock || counts)) hasAvcSource = true;
      // A translucent logo casts its own silhouette, not a rounded-rectangle shadow.
      if (source.hasAlpha && (base.shadow || (base.borderWidth && base.cornerRadius))) return fallback("alpha styling");
      const origin = source.videoStart ?? 0;
      if (origin && !shown) {
        // Up to a millisecond late, it was counted as on time (`counted`).
        const late = origin > ROUNDED;
        if (offset || (late && (t < origin || clock))) return fallback("source start");
        if (late) from = sourceAt(origin);
      }
      // FFmpeg brings a photo into the video's colors before it crops it, with a color for every pixel.
      const draw = layout(tf, clip, still ? { ...source, pixFmt: "yuv444p" } : source, stored, width, height, aspect, flippedBy(all));
      if (!draw) return fallback("empty crop");
      const [across, along] = stored % 2 ? [source.height, source.width] : [source.width, source.height];
      const pixels: StoredPicture = { width: across!, height: along!, paired: !still && source.videoCodec !== "prores", seeThrough: !!source.hasAlpha };
      const tick = parseRate(source.videoTimeBase);
      const place = (seconds: number) => Math.max(0, onBeat ? inFile(seconds) - offset : seconds - offset);
      const coarse = counting && tick * fps > COARSE_TICK;
      const seek = still ? 0 : onBeat ? place(from) : (coarse ? Math.ceil(place(from) / tick - 0.5 - 1e-4) : Math.round(precision(place(from)) / tick)) * tick;
      // A generated animation can end just before the edit. An ordinary
      // overlay passes through to the layer below at EOF. Do this before
      // marking coverage, even for opaque graphics. Compare source ticks
      // because the first sample can be rounded onto the seek timestamp.
      const firstSample = still ? 0 : Math.max(0, Math.ceil((seek - origin - tick / 2 - 1e-7) * source.fps));
      const available = !still && !clock && source.videoFrameCount
        ? source.videoFrameCount - firstSample : Infinity;
      // Animated clips resample before placement. A regular, retimed clip
      // resamples after placement, so its fractional phase matters. Cameras
      // measured just off the project rate use the graph’s one-time rounding.
      const looped = held || hold;
      const shift = looped ? Math.round(precision(p.pos) * fps)
        : usesCanvasStage(tf) ? Math.floor(p.pos * fps + .001)
        : fillsFrames(clip, timed, fps) ? wholeFrameShift(clip, timed, p, fps) ?? p.pos * fps
        : Math.round(p.pos * fps);
      // A recorded hold represents the same pictures as normal decoding through
      // the last visible tick. Only stills and explicit freezes round their duration,
      // unless that would stop them short.
      const end = held && !shown && !stopsShort(p, fps, atCut) ? Math.min(last, shift + Math.round(precision(p.vis) * fps)) : last;
      for (let i = first; i < end; i++) {
        const given = shown?.[i];
        if (covered[i] || (shown && !given)) continue;
        const elapsed = given ? given.n / fps : Math.max(0, i - shift) / fps;
        const local = looped ? Math.max(0, start + i / fps - clip.timelineIn) : p.local0 + elapsed;
        let opacity = clip.opacity;
        if (given) opacity *= given.left;
        else {
          if (clip.videoFadeIn) opacity *= clamp(local / clip.videoFadeIn);
          if (clip.videoFadeOut) opacity *= clamp((p.clipDur - local) / clip.videoFadeOut);
        }
        const drawn = draw(local, opacity, carried(moves, i / fps, width, height)), { layer } = drawn;
        if (layer.opacity <= 0) continue;
        if (blur) layer.blur = blur;
        if (opts.outputHdr && (layer.border || layer.shadow)) return fallback("HDR styling");
        if (source.pixFmt === "yuv420p10le" && (opts.outputHdr || process.platform === "darwin")) layer.tenBit = true;
        if (given) {
          Object.assign(layer, { time: given.time, seek: true, step: 0 });
          if (origin) layer.sourceStart = origin;
        } else if (clock) {
          // fps rounds each source PTS to the nearest canvas tick, taking the last one that maps to this tick.
          // A fade runs in clip time before the placement shift. Undo both
          // shifts to find the source tick, then respect the trim on both sides.
          let index: number;
          if (clock.origin !== undefined) {
            index = clock.origin + Math.ceil((i - clock.shift + .5) * pace / fps - 1e-7) - 1;
          } else {
            const phase = clock.clipOffset !== undefined
              ? clock.clipOffset + clock.segmentShift : clock.graphicOffset ?? clock.offset;
            // The graph gives every picture 5 µs, so that one half way between two ticks goes to the later.
            index = Math.ceil(((i + .5) / fps - phase - 5e-6) * clip.speed * pace - 1e-7) - 1;
          }
          const sourceFrame = Math.max(clock.minStart ?? clock.origin ?? clock.start, Math.min(index, clock.end - 1));
          layer.time = Math.max(0, (onBeat ? pictureAt(sourceFrame, rate, own, firstPicture, 0) : sourceFrame / rate) - offset);
          if (origin) layer.sourceStart = origin;
          // A read spanning EOF can need a final repeated picture for the fps filter.
          // Let that filter resolve its phase before starting any native work.
          if (layer.time >= input.end) return fallback("source ends during playback");
          if (counts) {
            opening ??= sourceFrame;
            layer.seek = true;
            layer.time = Math.max(0, pictureAt(opening, rate, own, firstPicture) - offset);
            layer.step = sourceFrame - opening;
          }
        } else if (!still) {
          layer.time = seek;
          if (origin) layer.sourceStart = origin;
          layer.seek = true;
          // Anchor once, then advance in source pictures. At a fractional local start,
          // moving to clip time and back in whole ticks can skip a frame and duplicate the last.
          layer.step = looped || single ? 0 : Math.max(0, Math.ceil((i - shift + .5) * clip.speed * pace / fps - 1e-7) - 1);
          if (layer.step >= available) {
            // A graphic that outlasts its file uncovers what is below it. One that doesn't keeps its last picture up to the cut.
            const outlasts = asset.duration !== undefined && clip.sourceOut > asset.duration + 1e-6;
            if (asset.kind === "graphic" && outlasts) continue;
            if (asset.kind !== "graphic" || !available || clip.sourceOut - offset > input.end + 1e-6) return fallback("source ends during playback");
            layer.step = available - 1;
          }
          // Even at a constant rate, a camera or animated overlay can have
          // rounded timestamps. Check the actual sample against the clip trim.
          if (!single && !held) {
            layer.sourceIn = place(clip.sourceIn);
            // The graph lets a cut a hair after a picture end before it, on a clock of one or two ticks a picture.
            layer.sourceOut = place(clip.sourceOut) - (!onBeat && tick * fps > COARSE_TICK ? hair(0, 1 / tick) * tick : 0);
          }
          if (layer.step > 4096) return fallback("source step limit");
        }
        const reason = show(i, drawn, moves, pixels, layer => colored?.layers.push(layer), !source.hasAlpha);
        if (reason) return fallback(reason);
      }
    }
  }
  if (!black) {
    const path = plainPicture(background.r, background.g, background.b);
    for (const [i, layers] of frames.entries()) if (!covered[i]) layers.push(canvasLayer(path, width, height));
  }
  if (frames.some(layers => layers.length > 64)) return fallback("layer limit");
  for (const frame of frames) frame.reverse();
  // Chrome's pictures and FFmpeg's tables come last, once nothing else can send the section to FFmpeg.
  const [over] = await Promise.all([
    captioned ? opts.captions!.layers(project, timeline, range, { width, height, count, singleFrame: single, signal: opts.signal }) : [],
    ...tables.map(async ({ layers, make }) => {
      const look = layers.length ? await make() : undefined;
      for (const layer of layers) layer.look = look;
    }),
  ]);
  opts.signal?.throwIfAborted();
  if (!over) return fallback("caption blur");
  for (const [i, layers] of over.entries()) {
    if (frames[i]!.push(...layers) > 64) return fallback("layer limit");
  }
  return { width, height, fps, format, frames, hasAvcSource };
}
