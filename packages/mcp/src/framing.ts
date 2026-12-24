/**
 * Framing a recording's picture on an area of it, over a stretch of the edit.
 *
 * A crop leaves the timeline's background beside any area that isn't the canvas's shape, and a crop can't be
 * keyframed, so a pass that framed its screen demos with crops filled 49–80% of the frame's width and made no moves
 * (2026-11-16). Here the model names the area to show; this works out the frame that fills the canvas around it,
 * clear of any picture laid over it, and the clip transforms and keyframes that hold it and move between frames,
 * across the cuts that split a demo into clips.
 */
import { applyOps, clipEnd, eased, newId, sourceAt, Transform, type ClipMask, type CubicBezier, type MediaAsset, type MediaClip, type Timeline, type TimelineOp, type TransformKeyframe } from "@scarlet/timeline";
import { round4 } from "./analysis.js";

/** A box in a picture as fractions of its width and height: left, top, right, bottom. */
export type Box = [number, number, number, number];

export interface Framing {
  /** Timeline seconds where the picture starts moving to this frame. */
  at: number;
  /** The area that must be seen, as fractions of the source picture. */
  show: Box;
  /** The area the frame may show. Outside it is what should stay out of the video. */
  within?: Box;
  /** The area of the video canvas this picture fills, as fractions [left, top, right, bottom]. Whole canvas when omitted. */
  region?: Box;
  /** Where to place `show` horizontally inside the frame: left (opens the right half for floating visuals), center (default), or right (opens the left half). */
  align?: Alignment;
  /** Seconds the move takes. At the opening, side alignment glides by default and other shots start settled. */
  over?: number;
  /** How the move eases: the skill's feel for a zoom. easeInOut when absent. */
  ease?: MoveEase;
  /** The corner of the video the picture laid over the recording sits in from this framing on, at the size and margins it has. */
  inset?: Corner;
  /** The lines of text on the source as the frame settles, in its fractions: a frame keeps the rest of its column clear of what lies over it. */
  lines?: readonly TextLine[];
}

/** A line of text on a picture, its box in fractions of the source. */
export interface TextLine { box: readonly number[]; text?: string }

export const ALIGNMENTS = ["left", "center", "right"] as const;
export type Alignment = (typeof ALIGNMENTS)[number];
export const MOVE_EASES = ["easeInOut", "easeIn", "easeOut", "linear", "expoOut", "expoIn", "expoInOut", "cubicOut", "cubicIn", "cubicInOut"] as const;
export type MoveEase = (typeof MOVE_EASES)[number] | CubicBezier;
export const CORNERS = ["bottom-right", "bottom-left", "top-right", "top-left"] as const;
export type Corner = typeof CORNERS[number];

/** A box on the canvas moved to a corner, keeping its size and its distance from the two edges it is nearest. */
export function boxInCorner(box: Box, corner: Corner): Box {
  const width = w(box), height = h(box);
  const mx = Math.max(0, Math.min(box[0], 1 - box[2])), my = Math.max(0, Math.min(box[1], 1 - box[3]));
  const left = corner.endsWith("right") ? 1 - mx - width : mx, top = corner.startsWith("bottom") ? 1 - my - height : my;
  return [left, top, left + width, top + height];
}

/** The corner of the video a box on it sits nearest. */
export const cornerOf = (box: readonly number[]): Corner => `${(box[1]! + box[3]!) / 2 >= 0.5 ? "bottom" : "top"}-${(box[0]! + box[2]!) / 2 >= 0.5 ? "right" : "left"}`;

/** How much of a letter's width a cover has to take before it hides that letter: text boxes run a little past the ink. */
const LETTER_HIDDEN = 0.8;

const overlapArea = (a: readonly number[], b: readonly number[]) =>
  Math.max(0, Math.min(a[2]!, b[2]!) - Math.max(a[0]!, b[0]!)) * Math.max(0, Math.min(a[3]!, b[3]!) - Math.max(a[1]!, b[1]!));

/**
 * Whether pictures over the video (`covers`, canvas fractions) sit on a real part of any line of text, with `frame` the
 * area of the source that fills the video and each line's box in source fractions. A sentence whose end runs under the
 * inset counts, down to its last letter: two letters of a long line are under 5% of it, so 19 of the 21 page shots in
 * one edit whose line ends the inset cut off were saved with nothing said (2026-12-16).
 */
export function coverOnText(frame: Box, covers: readonly Box[], lines: readonly TextLine[]): boolean {
  const [fl, ft, fr, fb] = frame, fw = fr - fl, fh = fb - ft;
  return lines.some(s => {
    const onVideo: Box = [(s.box[0]! - fl) / fw, (s.box[1]! - ft) / fh, (s.box[2]! - fl) / fw, (s.box[3]! - ft) / fh];
    const seen = overlapArea(onVideo, WHOLE);
    if (seen <= 0) return false;
    const letters = s.text?.trim().length;
    return covers.some(c => {
      const on = meet(meet(onVideo, WHOLE), c);
      return overlapArea(onVideo, c) >= 0.05 * seen
        || (!!letters && w(on) >= LETTER_HIDDEN * w(onVideo) / letters && h(on) >= 0.4 * h(onVideo));
    });
  });
}

export interface PlacedFrame {
  /** The area of the source picture that fills the canvas. */
  frame: Box;
  /** How far the frame reaches past `within` on each side, as shares of the frame's width or height. */
  beyondWithin?: { left?: number; right?: number; top?: number; bottom?: number };
  /** The share of `show` that another picture covers or the frame leaves out. */
  hidden: number;
  /** How much wider the frame is than the tightest that shows `show` as well, as a share of that one: wide enough that the lines above and below `show` stay clear of the covers. */
  wider?: number;
  /** When the frame reaches past `within`: the largest frame that stays inside it around `show`, and the share of `show` that one hides. */
  insideWithin?: { frame: Box; hidden: number };
}

const w = (b: Box) => b[2] - b[0], h = (b: Box) => b[3] - b[1];
export const boxArea = (b: Box) => Math.max(0, w(b)) * Math.max(0, h(b));
const area = boxArea;
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);
export const boxMeet = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
const meet = boxMeet;
/** Where a box of a picture is once the clip is mirrored. Mirrored again, it is back where it was. */
export const mirrored = (b: Box, { flipX, flipY }: Pick<Transform, "flipX" | "flipY">): Box =>
  [flipX ? 1 - b[2] : b[0], flipY ? 1 - b[3] : b[1], flipX ? 1 - b[0] : b[2], flipY ? 1 - b[1] : b[3]];
const r4 = round4;
/** Whether a clip carries any explicit transform, mask, or keyframe framing. */
export const isClipFramed = (clip: MediaClip) => !!clip.transform || !!clip.mask || !!clip.keyframes?.length;
/** Normalized signature of a clip's transform, mask and keyframes for equality checks across saved versions. */
export const clipFramingKey = (clip: MediaClip) =>
  JSON.stringify([Transform.parse(clip.transform ?? {}), clip.mask ?? null, (clip.keyframes ?? []).map(k => [k.time, k.transform, k.mask ?? null, k.ease ?? "linear"])]);
const WHOLE: Box = [0, 0, 1, 1];
/** A cover this much of the canvas hides the recording under it: there is nothing to keep clear. */
const COVERS_ALL = 0.9;
/** The frame is drawn this much larger than the canvas, so rounding to whole pixels never leaves a line of background at an edge. */
const OVERSCAN = 1.003;

const insideBox = (a: Box, b: Box) => a[0] >= b[0] - 1e-9 && a[1] >= b[1] - 1e-9 && a[2] <= b[2] + 1e-9 && a[3] <= b[3] + 1e-9;

/** The maximal parts of the canvas that no cover touches, as canvas fractions. Falls back to the whole canvas if none is wide enough. */
function freeAreas(covers: readonly Box[]): Box[] {
  let areas: Box[] = [WHOLE];
  for (const c of covers) {
    const next: Box[] = [];
    for (const b of areas) {
      if (area(meet(b, c)) < 1e-9) { next.push(b); continue; }
      const splits: Box[] = [
        [b[0], b[1], c[0], b[3]],
        [c[2], b[1], b[2], b[3]],
        [b[0], b[1], b[2], c[1]],
        [b[0], c[3], b[2], b[3]],
      ];
      for (const s of splits) if (w(s) > 0.05 && h(s) > 0.05) next.push(s);
    }
    areas = next.filter((a, i) => !next.some((b, j) => i !== j && insideBox(a, b) && (j < i || !insideBox(b, a))));
    if (!areas.length) return [WHOLE];
  }
  return areas;
}

/** Where on one axis the frame starts: the shown area centred in the free span, inside `within` when both can hold, inside the picture always. */
function origin(size: number, show: [number, number], free: [number, number], within: [number, number]) {
  // The frame starts between these to keep the shown area inside the free span.
  let lo = show[1] - free[1] * size, hi = show[0] - free[0] * size;
  if (lo > hi) lo = hi = (lo + hi) / 2;
  const centred = (show[0] + show[1]) / 2 - (free[0] + free[1]) / 2 * size;
  const inside = size <= within[1] - within[0]
    ? clamp(clamp(centred, lo, hi), within[0], within[1] - size)
    : (within[0] + within[1]) / 2 - size / 2;
  return clamp(clamp(inside, lo, hi), 0, 1 - size);
}

/** Horizontal lane a side-aligned subject sits in (`left` opens the right half; `right` opens the left half). */
const SIDE_LANE: Record<Exclude<Alignment, "center">, Box> = {
  left: [0.02, 0, 0.54, 1],
  right: [0.46, 0, 0.98, 1],
};
const ACROSS: Record<Alignment, Alignment> = { left: "right", center: "center", right: "left" };

/**
 * The tightest frame of the canvas's shape that shows `show` clear of the covers, or `show` itself when it already has
 * that shape. It stays inside `within` wherever all of `show` can, with the least of it under a cover.
 * Where two frames show `show` as well, the one that keeps the rest of its column (`lines`) clear wins over the tighter:
 * a passage alone above the inset ran the lines below it under the inset, in 24 of 106 page shots of one edit's own
 * framings, and in 4 with its column kept clear (2026-12-16). `wider` says when it did. `shape` is the source's aspect
 * over the canvas's: a frame `width` of the source wide is `width * shape` of it tall. When `align` is `"left"` or
 * `"right"`, places `show` in that half (zooming in just enough to keep the full picture edge-to-edge with no empty
 * border, anchored near the top of `show` so headroom stays intact).
 */
export function placeFrame(show: Box, within: Box | undefined, covers: readonly Box[], shape: number, align: Alignment = "center",
  lines: readonly TextLine[] = []): PlacedFrame {
  const bounds = within ?? WHOLE;
  const widest = Math.min(1, 1 / shape);
  const lane = align === "center" ? undefined : SIDE_LANE[align];
  // An area of the frame's own shape is the crop asked for: pulled back until its margins cleared the cover too, it
  // would show more of the page, smaller.
  const asGiven = !lane && Math.abs(w(show) * shape - h(show)) <= 0.015 * h(show);
  type Candidate = PlacedFrame & { width: number; runsUnder: number };
  // The rest of the column `show` is part of: the lines above and below it that keep to its width.
  const column = covers.length ? lines.filter(({ box }) => Math.min(box[2]!, show[2]) - Math.max(box[0]!, show[0]) >= 0.9 * (box[2]! - box[0]!)) : [];
  const placedAt = (left: number, top: number, width: number, height: number): Candidate => {
    const frame: Box = [left, top, left + width, top + height], seen = meet(show, frame);
    const covered = covers.reduce((sum, [l, t, r, b]) =>
      sum + area(meet(seen, [left + l * width, top + t * height, left + r * width, top + b * height])), 0);
    const past = { left: (bounds[0] - left) / width, right: (left + width - bounds[2]) / width,
      top: (bounds[1] - top) / height, bottom: (top + height - bounds[3]) / height };
    const beyond = Object.fromEntries(Object.entries(past).filter(([, share]) => share > 0.005).map(([side, share]) => [side, r4(share)]));
    return { frame: frame.map(r4) as Box, hidden: r4(area(show) > 0 ? clamp(1 - (area(seen) - covered) / area(show), 0, 1) : 0), width,
      runsUnder: column.filter(line => coverOnText(frame, covers, [line])).length,
      ...(Object.keys(beyond).length && { beyondWithin: beyond }) };
  };
  const better = (a: Candidate, b: Candidate | undefined) => !b || a.hidden < b.hidden - 1e-6 || (Math.abs(a.hidden - b.hidden) <= 1e-6 &&
    (a.runsUnder < b.runsUnder || (a.runsUnder === b.runsUnder && a.width < b.width - 1e-9)));
  let clearest: Candidate | undefined, kept: Candidate | undefined;
  const clears: Candidate[] = [], helds: Candidate[] = [];
  for (const freeArea of asGiven ? [WHOLE] : freeAreas(covers)) {
    const narrowed = lane ? meet(freeArea, lane) : freeArea;
    const free = lane && w(narrowed) >= Math.max(0.15, w(show)) && h(narrowed) > 0.15 ? narrowed : freeArea;
    const desired = Math.max(w(show) / w(free), h(show) / (h(free) * shape));
    let targetW = desired;
    if (lane && free === narrowed) {
      // Max frame width that keeps `show` inside the side lane without leaving the [0, 1] source bounds.
      const sideMax = align === "left"
        ? (1 - show[2]) / Math.max(0.01, 1 - free[2])
        : show[0] / Math.max(0.01, free[0]);
      if (sideMax < desired) {
        targetW = Math.max(sideMax, w(show) / w(free), 0.25);
      }
    }
    const width = clamp(targetW, 0.01, widest), height = width * shape;
    const left = origin(width, [show[0], show[2]], [free[0], free[2]], [bounds[0], bounds[2]]);
    // When side-shifting zooms in tighter than `show`'s full height, keep the top of `show` (headroom) intact.
    const top = lane && height < h(show) - 1e-6
      ? clamp(clamp(show[1], bounds[1], Math.max(bounds[1], bounds[3] - height)), 0, 1 - height)
      : origin(height, [show[1], show[3]], [free[1], free[3]], [bounds[1], bounds[3]]);
    const clear = placedAt(left, top, width, height);
    clears.push(clear);
    if (better(clear, clearest)) clearest = clear;
    if (lane) continue;
    // Where clearing the cover takes the frame past `within`, the same frame held inside it, still around all of `show`.
    const held = !clear.beyondWithin ? clear : width > w(bounds) + 1e-9 || height > h(bounds) + 1e-9 ? undefined
      : placedAt(clamp(left, bounds[0], bounds[2] - width), clamp(top, bounds[1], bounds[3] - height), width, height);
    if (held && insideBox(show, [held.frame[0] - 1e-3, held.frame[1] - 1e-3, held.frame[2] + 1e-3, held.frame[3] + 1e-3])) {
      helds.push(held);
      if (better(held, kept)) kept = held;
    }
  }
  // Where no clear frame fits inside, the largest one there, with `show` in whichever corner of it hides the least.
  const most = Math.min(w(bounds), h(bounds) / shape, widest);
  if (!kept && !lane && w(show) <= most + 1e-9 && h(show) <= most * shape + 1e-9 && insideBox(show, bounds)) {
    for (const left of [Math.max(bounds[0], show[2] - most), Math.min(bounds[2] - most, show[0])])
      for (const top of [Math.max(bounds[1], show[3] - most * shape), Math.min(bounds[3] - most * shape, show[1])]) {
        const held = placedAt(left, top, most, most * shape);
        if (better(held, kept)) kept = held;
      }
  }
  // A frame past `within` shows what viewers may not see, and a save refuses it: 4 of one edit's first 6 page saves
  // were refused for a reach this placing had made itself (2026-12-16).
  const best = kept ?? clearest;
  const { width: taken, runsUnder: _runsUnder, ...placed } = best!;
  const tightest = Math.min(taken, ...(kept ? helds : clears).filter(c => Math.abs(c.hidden - placed.hidden) <= 1e-6).map(c => c.width));
  if (taken > tightest * 1.01) placed.wider = r4(taken / tightest - 1);
  if (!placed.beyondWithin) return placed;
  // What staying inside would cost, so the choice between the two needs no second call.
  const width = Math.min(w(bounds), h(bounds) / shape, widest), height = width * shape;
  const left = clamp((show[0] + show[2]) / 2 - width / 2, bounds[0], bounds[2] - width), top = clamp((show[1] + show[3]) / 2 - height / 2, bounds[1], bounds[3] - height);
  const inside: Box = [left, top, left + width, top + height];
  const seen = meet(show, inside);
  const covered = covers.reduce((sum, [l, t, r, b]) => sum + area(meet(seen, [left + l * width, top + t * height, left + r * width, top + b * height])), 0);
  return { ...placed, insideWithin: { frame: inside.map(r4) as Box, hidden: r4(clamp(1 - (area(seen) - covered) / area(show), 0, 1)) } };
}

interface Size { width: number; height: number; fps?: number }

/**
 * A clip's transform with its defaults filled in, read once per transform: brief pictures read every clip at each edge
 * near it, and parsing the same transform again for each was most of their time on a long edit. Timelines are copied,
 * never changed in place, so a transform read once reads the same after.
 */
const parsedTransforms = new WeakMap<object, Transform>();
let noTransform: Transform | undefined;
function baseTransform(transform: MediaClip["transform"]): Transform {
  if (!transform) return noTransform ??= Transform.parse({});
  let parsed = parsedTransforms.get(transform);
  if (!parsed) parsedTransforms.set(transform, parsed = Transform.parse(transform));
  return parsed;
}

/** Interpolated transform at clip-local timeline seconds, including keys retained across a trim. */
export function motionAt(clip: Pick<MediaClip, "transform" | "keyframes">, local: number) {
  const base = baseTransform(clip.transform);
  const keys = (clip.keyframes ?? []).filter(k => !k.mask || Object.keys(k.transform ?? {}).length > 0).sort((a, b) => a.time - b.time);
  const value = (prop: "x" | "y" | "scale" | "rotation") => {
    if (!keys.length) return base[prop];
    const points = keys.map(k => ({ time: k.time, value: k.transform[prop] ?? base[prop], ease: k.ease ?? "linear" }));
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i]!, b = points[i + 1]!;
      if (local >= b.time) continue;
      const dt = b.time - a.time;
      if (dt <= 0 || a.ease === "hold") return a.value;
      return a.value + (b.value - a.value) * eased(a.ease, clamp((local - a.time) / dt, 0, 1));
    }
    return points.at(-1)!.value;
  };
  return { base, x: value("x"), y: value("y"), scale: value("scale"), rotation: value("rotation") };
}

/** Where a clip's picture sits on the canvas at `local` seconds from its start, as canvas fractions. It can reach past the canvas. */
export function pictureBox(clip: Pick<MediaClip, "transform" | "keyframes">, local: number, source: Size, canvas: Size): Box {
  const { base, x, y, scale } = motionAt(clip, local);
  const cw = Math.max(0.01, 1 - base.cropLeft - base.cropRight) * source.width, ch = Math.max(0.01, 1 - base.cropTop - base.cropBottom) * source.height;
  const fit = Math.min(canvas.width / cw, canvas.height / ch) * scale;
  const lw = cw * fit / canvas.width, lh = ch * fit / canvas.height;
  return [0.5 + x - lw / 2, 0.5 + y - lh / 2, 0.5 + x + lw / 2, 0.5 + y + lh / 2];
}

/** The area of the canvas visible through an uninverted rectangular mask on `clip` at `local` seconds, or null. */
export function maskRectAt(clip: Pick<MediaClip, "mask" | "keyframes">, local: number): Box | null {
  const maskKfs = (clip.keyframes ?? []).filter(k => k.mask !== undefined).sort((a, b) => a.time - b.time);
  if (!clip.mask && !maskKfs.length) return null;
  if ((clip.mask?.shape ?? "linear") !== "rect" || clip.mask?.invert) return null;
  const base = {
    x: clip.mask?.x ?? 0.5,
    y: clip.mask?.y ?? 0.5,
    width: clip.mask?.width ?? 1,
    height: clip.mask?.height ?? 1,
  };
  const value = (prop: keyof typeof base) => {
    if (!maskKfs.length) return base[prop];
    const points = maskKfs.map(k => ({ time: k.time, value: k.mask![prop] ?? base[prop], ease: k.ease ?? "linear" }));
    for (let i = 0; i < points.length - 1; i++) {
      const a = points[i]!, b = points[i + 1]!;
      if (local >= b.time) continue;
      const dt = b.time - a.time;
      if (dt <= 0 || a.ease === "hold") return a.value;
      return a.value + (b.value - a.value) * eased(a.ease, clamp((local - a.time) / dt, 0, 1));
    }
    return points.at(-1)!.value;
  };
  const x = value("x"), y = value("y"), mw = value("width"), mh = value("height");
  const rect: Box = [clamp(x - mw / 2, 0, 1), clamp(y - mh / 2, 0, 1), clamp(x + mw / 2, 0, 1), clamp(y + mh / 2, 0, 1)];
  return w(rect) > 1e-4 && h(rect) > 1e-4 ? rect : null;
}

type Layer = Pick<MediaClip, "transform" | "mask" | "keyframes" | "opacity" | "blendMode">;

/** The area of the canvas a clip's picture is seen in at `local` seconds, inside its rectangular mask. Null when it is turned, masked any other way, or off the canvas. */
export function visibleCanvasBox(clip: Omit<Layer, "opacity" | "blendMode">, local: number, source: Size, canvas: Size, box = pictureBox(clip, local, source, canvas)): Box | null {
  if (clip.transform?.rotation) return null;
  const seen = meet(box, WHOLE);
  if (seen[2] <= seen[0] || seen[3] <= seen[1]) return null;
  if (!clip.mask && !(clip.keyframes ?? []).some(k => k.mask !== undefined)) return seen;
  const rect = maskRectAt(clip, local);
  if (!rect) return null;
  const masked = meet(seen, rect);
  return masked[2] > masked[0] && masked[3] > masked[1] ? masked : null;
}

/** The area of the canvas in which an opaque clip hides whatever is beneath it at `local` seconds, or null when it shows through. */
export function hiddenCanvasBox(clip: Layer, local: number, source: Size, canvas: Size, box?: Box): Box | null {
  if (clip.opacity < 1 || (clip.blendMode ?? "normal") !== "normal") return null;
  return visibleCanvasBox(clip, local, source, canvas, box);
}

/** Whether these areas leave nothing of the canvas in view between them, but for a line too thin to see. */
export function coverCanvas(boxes: readonly Box[]): boolean {
  const slack = 0.004;
  const covers = ([l, t, r, b]: Box, x: number, y: number) => l - slack <= x && x <= r + slack && t - slack <= y && y <= b + slack;
  if (boxes.some(b => covers(b, 0, 0) && covers(b, 1, 1))) return true;
  if (boxes.length < 2) return false;
  // Between two edges next to each other, every point is under the same areas.
  const middles = (edges: number[]) => [0, 1, ...edges.flatMap(v => [v - slack, v + slack])].filter(v => v >= 0 && v <= 1)
    .sort((a, b) => a - b).flatMap((v, i, all) => all[i + 1]! - v > 1e-9 ? [(v + all[i + 1]!) / 2] : []);
  const ys = middles(boxes.flatMap(b => [b[1], b[3]]));
  return middles(boxes.flatMap(b => [b[0], b[2]])).every(x => ys.every(y => boxes.some(b => covers(b, x, y))));
}

/** Whether an opaque clip hides everything beneath it at `local` seconds. */
export function fillsCanvas(clip: Layer, local: number, source: Size, canvas: Size): boolean {
  const box = hiddenCanvasBox(clip, local, source, canvas);
  return !!box && coverCanvas([box]);
}

/** The area of its source a clip fills its canvas region (the whole canvas when unmasked, or its rect mask) with at `local` seconds, or null. */
export function frameInRegionShown(clip: Pick<MediaClip, "transform" | "mask" | "keyframes">, local: number, source: Size, canvas: Size): { frame: Box; region: Box } | null {
  const region = clip.mask ? maskRectAt(clip, local) : WHOLE;
  if (!region) return null;
  const { base, rotation } = motionAt(clip, local);
  if (rotation) return null;
  const [l, t, r, b] = pictureBox(clip, local, source, canvas);
  const slack = 0.004;
  if (l > region[0] + slack || t > region[1] + slack || r < region[2] - slack || b < region[3] - slack) return null;
  const crop = mirrored([base.cropLeft, base.cropTop, 1 - base.cropRight, 1 - base.cropBottom], base);
  const across = (at: number) => crop[0] + (at - l) / (r - l) * w(crop), down = (at: number) => crop[1] + (at - t) / (b - t) * h(crop);
  return {
    frame: mirrored([clamp(across(region[0]), 0, 1), clamp(down(region[1]), 0, 1), clamp(across(region[2]), 0, 1), clamp(down(region[3]), 0, 1)], base),
    region,
  };
}

/** The area of its source a clip fills the canvas with at `local` seconds, or null when it is turned, masked, or leaves background showing. */
export function frameShown(clip: Pick<MediaClip, "transform" | "mask" | "keyframes">, local: number, source: Size, canvas: Size): Box | null {
  if (clip.mask) return null;
  return frameInRegionShown(clip, local, source, canvas)?.frame ?? null;
}

function moveDuration(f: Framing) {
  if (f.over !== undefined) return f.over;
  if (f.at !== 0) return 1;
  return f.align === "left" || f.align === "right" ? 0.75 : 0;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Snap interior mask edges onto whole canvas pixels so adjacent split-screen panels meet with zero anti-aliased seam gap. */
function rectMaskPatch(region: Box, canvas: Size) {
  const sx = (v: number) => v <= 0 ? 0 : v >= 1 ? 1 : Math.round(v * canvas.width) / canvas.width;
  const sy = (v: number) => v <= 0 ? 0 : v >= 1 ? 1 : Math.round(v * canvas.height) / canvas.height;
  const l = sx(region[0]), t = sy(region[1]), r = sx(region[2]), b = sy(region[3]);
  const right = r > l ? r : region[2], bottom = b > t ? b : region[3];
  const left = r > l ? l : region[0], top = b > t ? t : region[1];
  return { x: r6((left + right) / 2), y: r6((top + bottom) / 2), width: r6(right - left), height: r6(bottom - top) };
}

function rectMask(region: Box, canvas: Size): ClipMask {
  return { shape: "rect", ...rectMaskPatch(region, canvas), feather: 0, invert: false };
}

/** The scale and offsets that fill `region` on the canvas with `frame` of a source cropped to `crop`, which holds the frame. */
function motionFor(frame: Box, crop: Box, source: Size, canvas: Size, region: Box = WHOLE) {
  const cw = w(crop) * source.width, ch = h(crop) * source.height;
  const fit = Math.min(canvas.width / cw, canvas.height / ch);
  const scale = (w(region) * canvas.width) / (w(frame) * source.width * fit) * OVERSCAN;
  const lw = cw * fit * scale / canvas.width, lh = ch * fit * scale / canvas.height;
  return {
    scale: r4(scale),
    x: r4((region[0] + region[2]) / 2 - 0.5 - ((frame[0] + frame[2]) / 2 - (crop[0] + crop[2]) / 2) / w(crop) * lw),
    y: r4((region[1] + region[3]) / 2 - 0.5 - ((frame[1] + frame[3]) / 2 - (crop[1] + crop[3]) / 2) / h(crop) * lh),
  };
}

interface PathPoint { time: number; frame: Box; region: Box; ease: TransformKeyframe["ease"] }

const sameFrame = (a: Box, b: Box) => a.every((n, i) => Math.abs(n - b[i]!) < 1e-4);
/** Floor a hold-cut keyframe time to 4 decimals so rounding up by 0.00004 s never puts `lt(T, t)` past the target frame. */
const floor4 = (n: number) => Math.floor(n * 1e4 + 1e-9) / 1e4;
/**
 * When point `i` of a path plays in a clip from `start`, as a key's time. A hold rounds down with the key it cuts to: a
 * move can end at the very moment of the next cut, and rounded apart the two swap places, so the held frame plays last.
 */
const keyTime = (points: ReadonlyArray<{ time: number; ease: TransformKeyframe["ease"] }>, i: number, start: number) =>
  (points[i]!.ease === "hold" || points[i - 1]?.ease === "hold" ? floor4 : r4)(points[i]!.time - start);

/** The points of a path a clip from `start` to `end` plays: those inside it, with the one before and the one after, which carry a move across its edges. */
function pointsOver<P extends { time: number; ease: TransformKeyframe["ease"] }>(
  path: readonly P[], start: number, end: number, same: (a: P, b: P) => boolean, subFrame = 0,
): P[] {
  let first = 0, last = path.length - 1;
  for (let i = 0; i < path.length; i++) {
    if (path[i]!.time <= start + 1e-6) first = i;
    if (path[i]!.time >= end - 1e-6) { last = i; break; }
  }
  // Before a cut, the point ahead holds: nothing of what comes next shows on this side of it.
  const points = path.slice(first, last + 1).filter((p, i, all) => !(i === all.length - 1 && i > 0 && all[i - 1]!.ease === "hold" && p.time >= end - 1e-6));
  // A hold step within a frame of a clip edge would flash the previous framing on frame 0 (or the next framing on the last frame).
  while (points.length > 1 && points[0]!.ease === "hold" && points[1]!.time <= start + subFrame + 1e-6) points.shift();
  while (points.length > 1 && points.at(-2)!.ease === "hold" && points.at(-1)!.time >= end - subFrame - 1e-6) points.pop();
  // A point that only repeats the one beside it at an end says nothing the renderer doesn't already hold.
  while (points.length > 1 && same(points[0]!, points[1]!)) points.shift();
  while (points.length > 1 && same(points.at(-1)!, points.at(-2)!)) points.pop();
  return points;
}

/**
 * The transform, mask and keyframes that play `path`, in timeline seconds, on a clip from `start` to `end`. The clip keeps
 * its mirror and rounded corners, not its border and shadow: those lie outside the picture, which fills its part of the
 * video here, so a border would show only as a thin line at the edges.
 */
function clipMotion(path: readonly PathPoint[], start: number, end: number, source: Size, canvas: Size, own: Pick<Transform, "cornerRadius" | "flipX" | "flipY">, subFrame = 0) {
  const points = pointsOver(path, start, end, (a, b) => sameFrame(a.frame, b.frame) && sameFrame(a.region, b.region), subFrame);
  const frames = points.map(p => p.frame);
  const crop: Box = [Math.min(...frames.map(f => f[0])), Math.min(...frames.map(f => f[1])), Math.max(...frames.map(f => f[2])), Math.max(...frames.map(f => f[3]))];
  const cropped = { cropLeft: r4(crop[0]), cropTop: r4(crop[1]), cropRight: r4(Math.max(0, 1 - crop[2])), cropBottom: r4(Math.max(0, 1 - crop[3])) };
  // The crop as saved, so the motion is worked out on the picture the renderer will have.
  const saved: Box = [cropped.cropLeft, cropped.cropTop, 1 - cropped.cropRight, 1 - cropped.cropBottom];
  const look = { ...(own.cornerRadius && { cornerRadius: own.cornerRadius }), ...(own.flipX && { flipX: true }), ...(own.flipY && { flipY: true }) };
  const motion = (p: PathPoint) => motionFor(mirrored(p.frame, look), mirrored(saved, look), source, canvas, p.region);
  const allWhole = points.every(p => sameFrame(p.region, WHOLE));
  const sameRegion = points.every(p => sameFrame(p.region, points[0]!.region));
  const staticMask = !allWhole ? rectMask(points[0]!.region, canvas) : undefined;
  if (frames.every(f => sameFrame(f, frames[0]!)) && sameRegion) {
    return {
      transform: Transform.parse({ ...motion(points[0]!), rotation: 0, ...cropped, ...look }),
      keyframes: [] as TransformKeyframe[],
      mask: staticMask,
    };
  }
  const keyframes: TransformKeyframe[] = points.map((p, i) => ({
    time: keyTime(points, i, start),
    transform: motion(p),
    ...(!sameRegion && { mask: rectMaskPatch(p.region, canvas) }),
    ease: p.ease,
  }));
  return {
    transform: Transform.parse({ ...keyframes[0]!.transform, rotation: 0, ...cropped, ...look }),
    keyframes,
    mask: staticMask,
  };
}

export interface SnappedEdge {
  /** Which framing index snapped, or `"to"` for the stretch's end. */
  what: number | "to";
  asked: number;
  snappedTo: number;
  /** `"clip"` when snapped onto the recording's own clip cut, `"cover"` when onto a covering layer's cut (such as the camera inset). */
  edge: "clip" | "cover";
}

export interface FramingResult {
  ops: TimelineOp[];
  /** Exact bounds for saving and reviewing. The displayed frame times are rounded. */
  range: { start: number; end: number };
  /** One per framing, in order. */
  frames: Array<PlacedFrame & {
    at: number;
    /** Canvas region this frame fills, as fractions [left, top, right, bottom], when smaller than the whole canvas. */
    region?: Box;
    /** When the frame has settled, in timeline seconds. */
    settles: number;
    /** Seconds the frame holds once settled, until the next move or the end. */
    holds: number;
    /** "move" from the frame before it, or "cut". */
    arrives: "move" | "cut";
    /** How many times larger the picture plays than at full frame. */
    zoom: number;
    /** Source pixels per pixel of the video at this frame. Under 1, the picture is enlarged past its own detail. */
    sourcePixels: number;
    /** The clip that plays at `settles`, and the second of its source there. */
    clipId: string; sourceTime: number;
    /** Other pictures over the canvas while the frame holds, as canvas fractions. */
    covers: Box[];
    /** Another picture covers the whole canvas when the frame settles: the recording isn't seen there. */
    notOnPicture?: true;
    /** The shot plays mirrored: the left of the frame is on the right of the video. */
    flipX?: true;
  }>;
  clips: number;
  /** Clips of the picture laid over the recording that the framings moved to another corner. */
  insetClips: number;
  /** Rounded framing times or `to` that snapped onto a nearby clip or cover cut. */
  snappedEdges: SnappedEdge[];
}

interface VideoLayer { clip: MediaClip; track: number }

function videoLayers(timeline: Timeline): VideoLayer[] {
  return timeline.tracks.flatMap((track, index) => track.kind !== "video" || track.hidden ? []
    : track.clips.flatMap(clip => clip.kind === "media" && clip.enabled !== false && clip.opacity > 0 ? [{ clip, track: index }] : []));
}

/**
 * The edit that makes a recording's clips follow `framings` from the first one's time to `to`. A clip the first
 * framing or `to` falls inside is split there, so footage outside the stretch keeps the framing it had.
 */
export function framingOps(timeline: Timeline, media: readonly MediaAsset[], canvas: Size, framings: readonly Framing[],
  opts: { mediaId: string; trackId?: string; to?: number; snapToCuts?: boolean }): FramingResult {
  const asset = media.find(m => m.id === opts.mediaId);
  if (!asset || (asset.kind !== "video" && asset.kind !== "image" && asset.kind !== "graphic"))
    throw new Error(`Media ${opts.mediaId} is not a picture in this project. project_get lists media ids.`);
  const source = { width: asset.width || canvas.width, height: asset.height || canvas.height };
  const shape = (source.width / source.height) / (canvas.width / canvas.height);
  const sizes = new Map(media.map(m => [m.id, { width: m.width || canvas.width, height: m.height || canvas.height }]));
  if (!framings.length) throw new Error("Give at least one framing.");
  const problems: string[] = [];
  framings.forEach((f, i) => {
    if (i && f.at <= framings[i - 1]!.at) problems.push(`framings[${i}].at ${f.at} s is not after framings[${i - 1}].at ${framings[i - 1]!.at} s`);
    for (const [name, box] of [["show", f.show], ["within", f.within], ["region", f.region]] as const) {
      if (box && !(box[2] > box[0] && box[3] > box[1])) problems.push(`framings[${i}].${name} needs right greater than left and bottom greater than top`);
    }
    if (f.region && (f.region[0] < 0 || f.region[1] < 0 || f.region[2] > 1 || f.region[3] > 1)) {
      problems.push(`framings[${i}].region must stay within [0, 0, 1, 1]`);
    }
  });
  const mine = (layer: VideoLayer, on: Timeline) => layer.clip.mediaId === opts.mediaId && (!opts.trackId || on.tracks[layer.track]!.id === opts.trackId);
  const playing = (on: Timeline, time: number) => videoLayers(on).find(l => mine(l, on) && l.clip.timelineIn <= time + 1e-6 && time < clipEnd(l.clip) - 1e-6);
  const fps = canvas.fps && canvas.fps > 0 ? canvas.fps : 30;
  const frameSec = 1 / fps;
  // The same tolerance must govern splits and hold keys. Otherwise an intentional one-frame
  // offset would be silently lost even with snapping off.
  const tolerance = opts.snapToCuts ? frameSec : 0;
  const edgeSnap = Math.max(frameSec * 1.5, 0.05);
  // A transparent canvas is not a rectangular obstruction. Compare the rendered overlay's
  // solid pixels and the underlying picture separately from the rectangular inset calculation.
  const seeThrough = new Set(media.filter(m => m.kind === "graphic" || m.hasAlpha).map(m => m.id));
  const allVideo = videoLayers(timeline);
  const ownEdges = opts.snapToCuts ? [...new Set(allVideo.filter(l => mine(l, timeline)).flatMap(l => [l.clip.timelineIn, clipEnd(l.clip)]))] : [];
  const coverEdges = opts.snapToCuts ? [...new Set(allVideo.filter(l => !seeThrough.has(l.clip.mediaId) && !mine(l, timeline)).flatMap(l => [l.clip.timelineIn, clipEnd(l.clip)]))] : [];
  const snapTo = (t: number, allow: (e: number) => boolean): { at: number; edge?: "clip" | "cover" } => {
    const pick = (edges: readonly number[]) => {
      let best: number | undefined, bestDist = edgeSnap + 1e-9;
      for (const e of edges) {
        const d = Math.abs(e - t);
        if (d <= bestDist && allow(e)) { best = e; bestDist = d; }
      }
      return best;
    };
    const own = pick(ownEdges);
    if (own !== undefined) return { at: own, edge: "clip" };
    const cov = pick(coverEdges);
    if (cov !== undefined) return { at: cov, edge: "cover" };
    return { at: t };
  };
  const snapped: Framing[] = [];
  const snappedEdges: SnappedEdge[] = [];
  for (let i = 0; i < framings.length; i++) {
    const f = framings[i]!;
    const prevAt = i ? snapped[i - 1]!.at : -Infinity;
    const nextRaw = i + 1 < framings.length ? framings[i + 1]!.at : Infinity;
    const hit = snapTo(f.at, e => Boolean(playing(timeline, e)) && e > prevAt + 1e-6 && e < nextRaw - 1e-6);
    if (hit.edge && Math.abs(hit.at - f.at) > 1e-6) {
      snappedEdges.push({ what: i, asked: r4(f.at), snappedTo: r4(hit.at), edge: hit.edge });
    }
    snapped.push({ ...f, at: hit.at });
  }
  const from = snapped[0]!.at;
  const lastClipEnd = Math.max(0, ...allVideo.filter(l => mine(l, timeline)).map(l => clipEnd(l.clip)));
  if (opts.to !== undefined && opts.to <= framings.at(-1)!.at) problems.push(`to ${opts.to} s is not after the last framing's at ${framings.at(-1)!.at} s`);
  const rawTo = Math.min(opts.to ?? Infinity, lastClipEnd);
  let to = lastClipEnd;
  if (opts.to !== undefined) {
    const hit = snapTo(rawTo, e => e > snapped.at(-1)!.at + 1e-6 && e <= lastClipEnd + 1e-6);
    if (hit.edge && Math.abs(hit.at - rawTo) > 1e-6) {
      snappedEdges.push({ what: "to", asked: r4(rawTo), snappedTo: r4(hit.at), edge: hit.edge });
    }
    to = hit.at;
  }
  snapped.forEach((f, i) => {
    if (!playing(timeline, f.at)) problems.push(`framings[${i}].at ${framings[i]!.at} s: ${opts.mediaId} doesn't play there${opts.trackId ? ` on ${opts.trackId}` : ""}`);
  });
  if (problems.length) throw new Error(`${problems.join("; ")}. Nothing was saved. timeline_at maps a time to the clips under it.`);

  // Use the shot already in view. A continuous split keeps the outgoing pose, while
  // a side shift on a new shot starts from that shot's own framing.
  const startsIn = playing(timeline, from)!;
  const startsInside = from > startsIn.clip.timelineIn + tolerance + 1e-6;
  const continuousPrev = !startsInside
    ? allVideo.find(l => {
      if (l.track !== startsIn.track || l.clip.id === startsIn.clip.id || l.clip.mediaId !== startsIn.clip.mediaId) return false;
      if ((l.clip.speed ?? 1) !== (startsIn.clip.speed ?? 1)) return false;
      if (Boolean(l.clip.reverse) !== Boolean(startsIn.clip.reverse) || Boolean(l.clip.freezeFrame) !== Boolean(startsIn.clip.freezeFrame)) return false;
      if (Math.abs(clipEnd(l.clip) - startsIn.clip.timelineIn) > frameSec + 1e-6) return false;
      const srcGap = startsIn.clip.freezeFrame
        ? Math.abs(l.clip.sourceIn - startsIn.clip.sourceIn)
        : Math.abs(startsIn.clip.reverse ? l.clip.sourceIn - startsIn.clip.sourceOut : l.clip.sourceOut - startsIn.clip.sourceIn);
      return srcGap <= 0.05;
    })
    : undefined;
  const first = snapped[0]!;
  // A sideways slide can use matching source and canvas strips to retain the
  // shot's full height. Start an explicit glide on the incoming shot here too.
  const strip = first.region, shown = mirrored(first.show, baseTransform(startsIn.clip.transform));
  const slide = strip && (first.over ?? 0) > 0 && strip[1] === 0 && strip[3] === 1 &&
    shown[1] === 0 && shown[3] === 1 && Math.abs(w(strip) - w(shown)) < 1e-6 &&
    ((strip[0] === 0 && strip[2] < 1 && shown[2] === 1) ||
     (strip[2] === 1 && strip[0] > 0 && shown[0] === 0));
  const sideShift = first.align === "left" || first.align === "right" || slide;
  const fromFirstFrame = from === 0 || (sideShift && !startsInside && !continuousPrev);
  const before = startsInside || fromFirstFrame
    ? frameInRegionShown(startsIn.clip, from - startsIn.clip.timelineIn, source, canvas)
    : continuousPrev
      ? frameInRegionShown(continuousPrev.clip, Math.max(0, clipEnd(continuousPrev.clip) - continuousPrev.clip.timelineIn - 1e-4), source, canvas)
      : null;
  if (fromFirstFrame && before && moveDuration(snapped[0]!) > 0) {
    // We read the opening pose back from the very frame we replace. Undo the overscan
    // motionFor will add, within the source edges, so each revision doesn't zoom in again.
    const [l, t, r, b] = before.frame;
    const dx = r - l, dy = b - t;
    const pad = Math.min((OVERSCAN - 1) / 2, l / dx, (1 - r) / dx, t / dy, (1 - b) / dy);
    before.frame = [l - pad * dx, t - pad * dy, r + pad * dx, b + pad * dy];
  }

  const baseTrack = Math.min(...allVideo.filter(l => mine(l, timeline)).map(l => l.track));
  const boxOf = (clip: MediaClip, local = 0) => {
    const box = pictureBox(clip, local, sizes.get(clip.mediaId) ?? canvas, canvas);
    const rect = maskRectAt(clip, local);
    return rect ? meet(box, rect) : box;
  };
  /** A picture laid over part of the recording: an inset. */
  const isInset = (l: VideoLayer) => l.track > baseTrack && !seeThrough.has(l.clip.mediaId) && area(meet(boxOf(l.clip), WHOLE)) < COVERS_ALL && area(meet(boxOf(l.clip), WHOLE)) > 0.001;
  // A previous corner move leaves position keys on every clip it crossed. A later
  // corner request replaces those keys, but must not erase an animated crop or mask.
  const movableInset = (l: VideoLayer) => {
    if (!isInset(l)) return false;
    const base = baseTransform(l.clip.transform);
    return !l.clip.keyframes?.some(k => k.mask || Object.entries(k.transform).some(([key, value]) =>
      key !== "x" && key !== "y" && value !== base[key as keyof Transform]));
  };
  const insetFrom = snapped.find(f => f.inset)?.at;
  const insetStart = (clip: MediaClip) => clip.keyframes?.length ? insetFrom ?? from : from;
  const insetHome = (clip: MediaClip) => boxOf({ ...clip, keyframes: undefined });

  const splits: TimelineOp[] = [];
  let made = timeline;
  for (const at of new Set([from, to, insetFrom])) {
    if (at === undefined) continue;
    // Leave the old path intact before the first explicit corner request, even
    // when the screen framing itself starts earlier in the same clip.
    const under = [at === from || at === to ? playing(made, at) : undefined,
      ...(insetFrom !== undefined ? videoLayers(made).filter(l => movableInset(l) &&
        (at === insetStart(l.clip) || at === to) && l.clip.timelineIn <= at && at < clipEnd(l.clip)) : [])];
    for (const layer of under) {
      if (!layer || at <= layer.clip.timelineIn + tolerance + 1e-6 || at >= clipEnd(layer.clip) - tolerance - 1e-6) continue;
      const op: TimelineOp = { op: "splitClip", clipId: layer.clip.id, at, newClipId: newId("clip") };
      splits.push(op);
      made = applyOps(made, [op]);
    }
  }

  const inRange = videoLayers(made).filter(l => mine(l, made) && l.clip.timelineIn >= from - tolerance - 1e-6 && clipEnd(l.clip) <= to + tolerance + 1e-6 && clipEnd(l.clip) > from + 1e-3 && l.clip.timelineIn < to - 1e-3)
    .sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);
  const layers = videoLayers(made).filter(l => !seeThrough.has(l.clip.mediaId));
  const coversOver = (track: number, start: number, end: number, corner?: Corner) => layers
    .filter(l => l.track > track && l.clip.timelineIn < end - 1e-6 && clipEnd(l.clip) > start + 1e-6)
    .map(l => {
      const placed = boxOf(l.clip, Math.max(0, start - l.clip.timelineIn));
      return { box: meet(corner && movableInset(l) ? boxInCorner(insetHome(l.clip), corner) : placed, WHOLE), atStart: l.clip.timelineIn <= start + 1e-6 };
    })
    .filter(c => area(c.box) > 0.001)
    // An inset cut into clips with the footage under it is one cover, not one per clip.
    .filter((c, i, all) => all.findIndex(o => sameFrame(o.box, c.box) && (o.atStart || !c.atStart)) === i);

  const frames: FramingResult["frames"] = [];
  const path: PathPoint[] = [];
  // Where the inset sits over time: null is where each of its clips already is.
  const insetPath: Array<{ time: number; corner: Corner | null; ease: TransformKeyframe["ease"] }> = [{ time: from, corner: null, ease: "linear" }];
  let corner: Corner | undefined;
  snapped.forEach((f, i) => {
    const next = snapped[i + 1]?.at ?? to;
    const region = f.region ?? WHOLE;
    const isWhole = sameFrame(region, WHOLE);
    const previous = i ? { frame: frames[i - 1]!.frame, region: frames[i - 1]!.region ?? WHOLE } : before;
    const duration = moveDuration(f);
    const over = previous ? Math.min(Math.max(0, duration), Math.max(0, next - f.at)) : 0;
    const settles = f.at + over;
    const under = playing(made, Math.min(settles, to - 1e-3)) ?? playing(made, f.at)!;
    if (f.inset && f.inset !== corner) {
      // The inset goes with the frame: over the same move, or on the same cut.
      if (over > 0) insetPath.push({ time: f.at, corner: corner ?? null, ease: f.ease ?? "easeInOut" }, { time: settles, corner: f.inset, ease: "linear" });
      else { insetPath.at(-1)!.ease = "hold"; insetPath.push({ time: f.at, corner: f.inset, ease: "linear" }); }
      corner = f.inset;
    }
    const over_ = coversOver(under.track, settles, Math.max(settles + 1e-3, next), corner);
    const regionArea = Math.max(1e-9, area(region));
    const whole = over_.some(c => c.atStart && area(meet(c.box, region)) / regionArea >= COVERS_ALL);
    const covers = over_
      .map(c => meet(c.box, region))
      .filter(box => area(box) > 0.001 && area(box) / regionArea < COVERS_ALL);
    const regionCovers: Box[] = isWhole
      ? covers
      : covers.map(([l, t, r, b]): Box => [(l - region[0]) / w(region), (t - region[1]) / h(region), (r - region[0]) / w(region), (b - region[1]) / h(region)]);
    const regionShape = shape * h(region) / w(region);
    // Covers and the side asked for are where the viewer sees them, and a mirrored shot plays the other way round.
    const look = baseTransform(under.clip.transform);
    const placed = placeFrame(f.show, f.within, regionCovers.map(c => mirrored(c, look)), regionShape, look.flipX && f.align ? ACROSS[f.align] : f.align, f.lines);
    if (over > 0 && previous) {
      path.push(
        { time: f.at, frame: previous.frame, region: previous.region, ease: f.ease ?? "easeInOut" },
        { time: settles, frame: placed.frame, region, ease: "linear" },
      );
    } else {
      if (path.length) path[path.length - 1]!.ease = "hold";
      path.push({ time: f.at, frame: placed.frame, region, ease: "linear" });
    }
    frames.push({
      ...placed, at: r4(f.at), ...(!isWhole && { region: region.map(r4) as Box }), settles: r4(settles), holds: r4(Math.max(0, next - settles)), arrives: over > 0 && previous ? "move" : "cut",
      zoom: r4(w(region) / w(placed.frame)), sourcePixels: r4(w(placed.frame) * source.width / (w(region) * canvas.width)),
      clipId: under.clip.id, sourceTime: r4(sourceAt(under.clip, clamp(settles, under.clip.timelineIn, clipEnd(under.clip)))),
      covers: covers.map(c => c.map(r4) as Box), ...(whole && { notOnPicture: true as const }), ...(look.flipX && { flipX: true as const }),
    });
  });

  const updates: TimelineOp[] = inRange.map(({ clip }) => {
    // A frame is an upright box of the recording, and no check of what a clip shows of it can read a turned one.
    if (clip.transform?.rotation || clip.keyframes?.some(k => k.transform?.rotation)) {
      throw new Error(`Clip ${clip.id} is turned. Reframing this passage would set it upright. Nothing was saved. updateClip in timeline_propose can zoom it and keep the turn.`);
    }
    const motion = clipMotion(path, clip.timelineIn, clipEnd(clip), source, canvas, Transform.parse(clip.transform ?? {}), tolerance);
    const mask = clip.mask;
    const maskKeys = clip.keyframes?.flatMap(k => k.mask ? [k.mask] : []) ?? [];
    const creativeMask = mask?.shape !== "rect" ? !!mask || maskKeys.length > 0
      : mask.invert || mask.feather > 0 || !!mask.cornerRadius || maskKeys.some(k => !!k.feather || !!k.cornerRadius);
    if (creativeMask && (motion.mask || maskKeys.length)) {
      throw new Error(`Clip ${clip.id} already has a ${mask?.shape ?? "keyframed"} mask. Reframing this passage would replace its mask. Nothing was saved.`);
    }
    return {
      op: "updateClip",
      clipId: clip.id,
      patch: {
        transform: motion.transform,
        keyframes: motion.keyframes,
        ...(motion.mask ? { mask: motion.mask } : mask && !creativeMask ? { mask: null } : {}),
      },
    };
  });
  // The inset's clips through the stretch follow it from corner to corner, each from where it already sits.
  const insets = insetFrom === undefined ? [] : videoLayers(made).filter(l => movableInset(l) &&
    l.clip.timelineIn >= insetStart(l.clip) - tolerance - 1e-6 && clipEnd(l.clip) <= to + tolerance + 1e-6 &&
    clipEnd(l.clip) > insetFrom + 1e-3 && l.clip.timelineIn < to - 1e-3)
    .sort((a, b) => a.clip.timelineIn - b.clip.timelineIn);
  const starts = new Map<string, { x: number; y: number }>();
  const moved: TimelineOp[] = insets.flatMap(({ clip, track }) => {
    const points = pointsOver(insetPath, clip.timelineIn, clipEnd(clip), (a, b) => a.corner === b.corner, tolerance);
    if (points.every(p => p.corner === null)) return [];
    const own = Transform.parse(clip.transform ?? {}), placed = insetHome(clip);
    // A glide spanning several cuts has one starting position. The clip under
    // its middle might itself be halfway through an earlier move.
    const at = (c: Corner | null) => {
      if (!c) {
        const key = `${track}:${clip.mediaId}`;
        if (!starts.has(key)) {
          const { x, y } = motionAt(clip, Math.max(0, insetFrom! - clip.timelineIn));
          starts.set(key, { x, y });
        }
        return starts.get(key)!;
      }
      const box = boxInCorner(placed, c);
      return { x: r4((box[0] + box[2]) / 2 - 0.5), y: r4((box[1] + box[3]) / 2 - 0.5) };
    };
    const keyframes = points.length > 1
      ? points.map((p, i) => ({ time: keyTime(points, i, clip.timelineIn), transform: at(p.corner), ease: p.ease }))
      : [];
    // Every position key supplies both coordinates. Keep the corner margins
    // in the base transform even when the glide starts between corners.
    const transform = keyframes.length ? own : { ...own, ...at(points[0]!.corner) };
    return [{ op: "updateClip" as const, clipId: clip.id, patch: { transform, keyframes } }];
  });
  return { ops: [...splits, ...holdCropsAcrossCuts(inRange, updates, source, canvas), ...moved], range: { start: from, end: to }, frames, clips: inRange.length, insetClips: moved.length, snappedEdges };
}

/**
 * The updates of a framing, with one crop for clips that meet on a cut holding the same frame.
 *
 * Each clip is cropped to the frames it plays (`clipMotion`), so a clip that glides into a frame and the clip after the
 * cut, which only holds it, carried that one frame under two crops and zooms. The renderer crops to whole pixels and
 * fits the cropped picture to even sizes, so it drew them a few pixels apart and the picture jumped on the cut where the
 * model had asked for one frame held across it. A tweet in an export moved 2.5 px of 1080 at a jump cut that way, and
 * the editor reviewing it read it as the post moving for no reason; that export had four such cuts, all beside a glide
 * (2026-12-01). Clips in a run held across cuts get the crop that holds every frame of the run, with each pose worked
 * out again on it, so every clip shows exactly what it did and a frame held across a cut is written the same either
 * side. A still clip is still drawn on whole pixels and a moving one between them, about half a pixel of 1080 apart. A
 * clip whose picture leaves the canvas uncovered at a pose, is masked or turned, or eases on a curve of its own keeps
 * its crop: a larger crop would show more of the recording there.
 */
function holdCropsAcrossCuts(placed: ReadonlyArray<{ clip: MediaClip; track: number }>, updates: readonly TimelineOp[], source: Size, canvas: Size): TimelineOp[] {
  type Update = Extract<TimelineOp, { op: "updateClip" }>;
  const framed = placed.map(({ clip, track }, i) => {
    const update = updates[i] as Update | undefined;
    const patch = (update?.op === "updateClip" && update.clipId === clip.id ? update.patch : undefined) as Partial<MediaClip> | undefined;
    if (!patch?.transform) return undefined;
    const after = { ...clip, transform: patch.transform, keyframes: patch.keyframes ?? [], ...("mask" in patch && { mask: patch.mask ?? undefined }) } as MediaClip;
    const base = Transform.parse(after.transform);
    const end = clipEnd(clip) - clip.timelineIn;
    const times = [0, ...(after.keyframes ?? []).map(k => k.time).filter(t => t > 0 && t < end), Math.max(0, end - 1e-3)];
    const fills = !after.mask && !base.rotation && !(after.keyframes ?? []).some(k => Array.isArray(k.ease) || k.transform.rotation)
      && times.every(t => frameShown(after, t, source, canvas));
    return fills ? { index: i, track, clip: after, base, crop: [base.cropLeft, base.cropTop, 1 - base.cropRight, 1 - base.cropBottom] as Box } : undefined;
  });
  // Runs of clips that meet on a cut with the same frame either side.
  const runs: Array<NonNullable<typeof framed[number]>[]> = [];
  framed.forEach((f, i) => {
    const prev = i ? framed[i - 1] : undefined;
    const held = !!f && !!prev && prev.track === f.track && Math.abs(f.clip.timelineIn - clipEnd(prev.clip)) <= 1e-3 && (() => {
      const a = frameShown(prev.clip, Math.max(0, clipEnd(prev.clip) - prev.clip.timelineIn - 1e-3), source, canvas), b = frameShown(f.clip, 0, source, canvas);
      return !!a && !!b && a.every((n, k) => Math.abs(n - b[k]!) < 1e-3);
    })();
    if (held) runs.at(-1)!.push(f!);
    else if (f) runs.push([f]);
  });
  const out = [...updates];
  for (const run of runs) {
    if (run.every(f => sameFrame(f.crop, run[0]!.crop))) continue;
    const crop: Box = [Math.min(...run.map(f => f.crop[0])), Math.min(...run.map(f => f.crop[1])), Math.max(...run.map(f => f.crop[2])), Math.max(...run.map(f => f.crop[3]))];
    for (const f of run) {
      if (sameFrame(f.crop, crop)) continue;
      const had = mirrored(f.crop, f.base), has = mirrored(crop, f.base);
      // The pose that puts the same picture on the canvas from the larger crop.
      const onto = (pose: { x: number; y: number; scale: number }) => {
        const [l, t, r, b] = pictureBox({ transform: { ...f.base, ...pose } }, 0, source, canvas);
        const across = (u: number) => l + (u - had[0]) / w(had) * (r - l), down = (v: number) => t + (v - had[1]) / h(had) * (b - t);
        const wide = across(has[2]) - across(has[0]);
        const fit = Math.min(canvas.width / (w(has) * source.width), canvas.height / (h(has) * source.height));
        return { x: r4((across(has[0]) + across(has[2])) / 2 - 0.5), y: r4((down(has[1]) + down(has[3])) / 2 - 0.5), scale: r4(wide * canvas.width / (w(has) * source.width * fit)) };
      };
      const cropped = { cropLeft: r4(crop[0]), cropTop: r4(crop[1]), cropRight: r4(Math.max(0, 1 - crop[2])), cropBottom: r4(Math.max(0, 1 - crop[3])) };
      const keyframes = (f.clip.keyframes ?? []).map(k => ({ ...k, transform: { ...k.transform, ...onto({ x: k.transform.x ?? f.base.x, y: k.transform.y ?? f.base.y, scale: k.transform.scale ?? f.base.scale }) } }));
      const update = out[f.index] as Update;
      out[f.index] = { ...update, patch: { ...update.patch, transform: Transform.parse({ ...f.base, ...onto(f.base), ...cropped }), keyframes } };
    }
  }
  return out;
}
