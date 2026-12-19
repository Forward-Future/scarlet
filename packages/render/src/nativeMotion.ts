/**
 * What a transition does to the layers of the clips around it, as `transitions.ts` has FFmpeg do it: where they go, how
 * they fade, grow, turn and blur, and the glow that passes over a join.
 */
import { deflateSync } from "node:zlib";
import type { TransitionMotion } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import { colorToRgba } from "./graphTransform.js";
import type { NativeLayer } from "./nativePlan.js";
import { PNG_SIGNATURE, pngChunk } from "./png.js";

/** All that FFmpeg draws a clip into: the box around it, its border and its shadow, or the whole canvas for a clip that moves. */
export interface LayerFrame { x: number; y: number; w: number; h: number }
/** The size of a file's picture as it is stored. Colors come in blocks of two by two pixels in a recording. */
export interface StoredPicture { width: number; height: number; paired: boolean; seeThrough: boolean }

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const cubic = (p: number) => p * p * (3 - 2 * p);
const quintic = (p: number) => p * p * p * (p * (6 * p - 15) + 10);
const within = (p: number, a: number, b: number) => cubic(clamp((p - a) / (b - a)));
/** How far a transition is, on the clock of the section. FFmpeg reads both numbers with six decimals, which decides where a picture halfway lands. */
const progress = (m: TransitionMotion, time: number) => clamp((time - Number(fnum(m.start))) / Number(fnum(Math.max(1e-6, m.end - m.start))));

/** The cosine and sine of a clockwise turn. Quarter turns are exact. */
export function turn(degrees: number): [number, number] {
  const quarters = (degrees % 360 + 360) % 360 / 90, a = degrees * Math.PI / 180;
  return ([[1, 0], [0, 1], [-1, 0], [0, -1]] as [number, number][])[quarters] ?? [Math.cos(a), Math.sin(a)];
}

/** How far a push, a whip or a slide has carried a clip across the canvas. */
export function carried(moves: readonly TransitionMotion[], time: number, W: number, H: number) {
  let x = 0, y = 0;
  for (const m of moves) {
    // A slide moves only the picture arriving; the one leaving stays put under it.
    if (m.type !== "push" && m.type !== "whip" && (m.type !== "slide" || m.role === "out")) continue;
    const way = (m.type === "whip" ? quintic : cubic)(progress(m, time)), left = (m.role === "in" ? 1 : 0) - way;
    const sign = m.direction === "left" || m.direction === "up" ? 1 : -1;
    if (m.direction === "left" || m.direction === "right") x += sign * W * left;
    else y += sign * H * left;
  }
  return { x, y };
}

/** The code for brightness at zero, below video's black. FFmpeg fades a picture with transparency to it. */
const NO_LIGHT = [-16 / 219, -16 / 219, -16 / 219] as const;

/** Fade a finished layer the rest of the way to a color, once so much of its brightness and of its color is left. */
function fadeTo(layer: NativeLayer, luma: number, color: number, to: readonly [number, number, number]) {
  const [l, c, ...from] = layer.fade ?? [1, 1, ...to];
  if (layer.fade && (l !== c || luma !== color)) return false;
  const left = l * luma;
  layer.fade = [left, c * color, ...to.map((v, i) => layer.fade && left < 1 ? (from[i]! * (1 - l) * luma + v * (1 - luma)) / (1 - left) : v) as [number, number, number]];
  return true;
}

/** The corners of a layer's frame as the layer lies before its turn: from its own corner, and in its own size. */
function corners({ x, y, w, h, rotation = 0 }: NativeLayer, frame: LayerFrame) {
  const [c, s] = turn(rotation);
  return [[0, 0], [1, 0], [0, 1], [1, 1]].map(([i, j]) => {
    const dx = frame.x + i! * frame.w - x - w / 2, dy = frame.y + j! * frame.h - y - h / 2;
    return [(dx * c + dy * s) / w + .5, (dy * c - dx * s) / h + .5] as const;
  });
}

/** Whether a layer is nothing but a picture that fills its frame. FFmpeg blurs any edge in there too, which the helper can't. */
const fills = (layer: NativeLayer, frame: LayerFrame) => !layer.border && !layer.shadow && !layer.radius && !layer.mask &&
  corners(layer, frame).every(([u, v]) => Math.min(u, 1 - u) * layer.w > -1 && Math.min(v, 1 - v) * layer.h > -1);

/** Blur what the layer's frame shows of its source, by as much as FFmpeg blurs the finished picture. */
function soften(layer: NativeLayer, frame: LayerFrame, across: number, down: number, amount: number, { width, height, paired }: StoredPicture) {
  const { w, h, sx, sy, sw, sh, rotation = 0 } = layer;
  if (across !== down && rotation % 90) return false;
  if (rotation % 180) [across, down] = [down, across];
  const seen = corners(layer, frame), step = paired ? 2 : 1;
  const span = (along: number[], flipped: boolean | undefined, start: number, size: number, pixels: number) => {
    let from = clamp(Math.min(...along)), to = clamp(Math.max(...along));
    if (flipped) [from, to] = [1 - to, 1 - from];
    if (to <= from) [from, to] = [0, 1];
    const first = Math.min(Math.floor(pixels / step) - 1, Math.floor((start + from * size) * pixels / step + 1e-4));
    return [first * step, (Math.max(first + 1, Math.min(Math.floor(pixels / step), Math.ceil((start + to * size) * pixels / step - 1e-4))) - first) * step] as const;
  };
  const [left, wide] = span(seen.map(p => p[0]), layer.flipX, sx, sw, width), [top, high] = span(seen.map(p => p[1]), layer.flipY, sy, sh, height);
  layer.blur = [...layer.blur ?? [], [left, top, wide, high, across * sw * width / w, down * sh * height / h, 1, 2, amount, 0, 0]];
  return true;
}

/** Grow a layer about a point and turn it there, with its border, its shadow and its mask. */
function grow(layer: NativeLayer, atX: number, atY: number, growX: number, growY: number, degrees = 0) {
  const [c, s] = turn(degrees), size = Math.sqrt(growX * growY), aside = (layer.rotation ?? 0) % 180;
  const moved = (x: number, y: number) => {
    const dx = (x - atX) * growX, dy = (y - atY) * growY;
    return [atX + dx * c - dy * s, atY + dx * s + dy * c] as const;
  };
  const [middleX, middleY] = moved(layer.x + layer.w / 2, layer.y + layer.h / 2);
  layer.w *= !aside ? growX : aside % 90 ? size : growY;
  layer.h *= !aside ? growY : aside % 90 ? size : growX;
  layer.x = middleX - layer.w / 2;
  layer.y = middleY - layer.h / 2;
  if (degrees) layer.rotation = (layer.rotation ?? 0) + degrees;
  layer.radius *= size;
  if (layer.border) layer.border *= size;
  if (layer.shadowStyle) {
    const [x, y, sigma, ...tint] = layer.shadowStyle;
    layer.shadowStyle = [(x * c - y * s) * size, (x * s + y * c) * size, sigma * size, ...tint];
  }
  if (layer.mask) {
    const [x, y, w, h, corner, angle, feather, outside] = layer.mask;
    layer.mask = [...moved(x, y), w * size, h * size, corner * size, angle + degrees, feather * size, outside];
  }
}

/** Show a layer only inside a box. */
const window = (left: number, top: number, right: number, bottom: number): NativeLayer["mask"] =>
  [(left + right) / 2, (top + bottom) / 2, (right - left) / 2, (bottom - top) / 2, 0, 0, .001, 0];

/** Cut a layer off at its frame, where it is larger and the canvas doesn't end first. */
function cut(layer: NativeLayer, { x, y, w, h }: LayerFrame, W: number, H: number) {
  if (x <= 0 && y <= 0 && x + w >= W && y + h >= H) return true;
  const [c, s] = turn(layer.rotation ?? 0).map(Math.abs), spare = 1 - (layer.border ?? 0), [dx, dy, sigma] = layer.shadowStyle ?? [0, 0, 0];
  const beyond = (middle: number, half: number, shift: number, size: number) => Math.abs(middle - size / 2) + half + 3 * sigma + Math.abs(shift) > size / 2 + spare;
  if (!beyond(layer.x + layer.w / 2 - x, (layer.w * c! + layer.h * s!) / 2, dx, w) && !beyond(layer.y + layer.h / 2 - y, (layer.w * s! + layer.h * c!) / 2, dy, h)) return true;
  if (layer.mask) return false;
  layer.mask = window(x, y, x + w, y + h);
  return true;
}

/** A layer that shrinks to `size` inside its frame, with its own mirror image around it. */
function mirrored(layer: NativeLayer, frame: LayerFrame, size: number) {
  // FFmpeg counts whole pixels: it shrinks about the one right of the middle, and mirrors the first and the last without repeating them.
  const axes = ([["x", "flipX", 0], ["y", "flipY", 1]] as const).map(([side, flip, i]) => {
    const start = frame[side], length = i ? frame.h : frame.w, middle = start + length / 2 + .5;
    const first = middle + (start + .5 - middle) * size, last = middle + (start + length - .5 - middle) * size;
    return { side, flip, i, start, end: start + length, first, last };
  });
  const whole = { ...layer };
  grow(whole, frame.x + frame.w / 2 + .5, frame.y + frame.h / 2 + .5, size, size);
  let copies = [{ layer: whole, box: [0, 0, 0, 0] }];
  for (const { side, flip, i, start, end, first, last } of axes) {
    copies = copies.flatMap(({ layer, box }) => [[start, first], [first, last], [last, end]].flatMap(([from, to], part) => {
      if (to! <= from!) return [];
      const copy = { ...layer }, place = [...box];
      if (part !== 1) {
        copy[side] = 2 * (part ? last : first) - copy[side] - (i ? copy.h : copy.w);
        if (copy.rotation) copy.rotation = -copy.rotation;
        if (copy[flip]) delete copy[flip]; else copy[flip] = true;
        if (copy.shadowStyle) copy.shadowStyle = copy.shadowStyle.map((v, k) => k === i ? -v : v) as NativeLayer["shadowStyle"];
      }
      place[i] = from!;
      place[i + 2] = to!;
      return { layer: copy, box: place };
    }));
  }
  return copies.map(({ layer, box }) => ({ ...layer, mask: window(box[0]!, box[1]!, box[2]!, box[3]!) }));
}

/** The far side of a wipe's soft edge, as a mask: a rectangle whose other sides are far away. */
function wiped(direction: TransitionMotion["direction"], p: number, frame: LayerFrame): NativeLayer["mask"] {
  // How far the wipe still has to go at a pixel is a slope over the frame. FFmpeg measures it from the frame's first pixel.
  const [along, aside] = direction === "right" ? [1, .14] : direction === "up" ? [.14, -1] : direction === "down" ? [.14, 1] : [-1, .14];
  const x = along! / frame.w, y = aside! / frame.h, slope = Math.hypot(x, y), ahead = direction === "right" || direction === "down" ? -.07 : .93;
  const edge = (cubic(p) * 1.28 - .14 - ahead - x * (frame.w - 1) / 2 - y * (frame.h - 1) / 2) / slope, far = 4 * (frame.w + frame.h);
  return [frame.x + frame.w / 2 + x / slope * (edge - far), frame.y + frame.h / 2 + y / slope * (edge - far), far, far,
    0, Math.atan2(y, x) * 180 / Math.PI, .07 / slope, 0];
}

/**
 * A clip's layer as its transitions leave it: one layer, or up to nine while a picture that shrinks is mirrored around itself.
 * Undefined where only FFmpeg can draw it. A plain color has no `stored` picture, and nothing to blur.
 */
export function inTransition(layer: NativeLayer, frame: LayerFrame, moves: readonly TransitionMotion[], time: number,
  W: number, H: number, stored?: StoredPicture): NativeLayer[] | undefined {
  const even = !stored?.seeThrough && fills(layer, frame);
  // A canvas that is carried takes along what was cut off at its edges.
  if (!cut(layer, frame, W, H)) return;
  let layers = [layer];
  for (const m of moves) {
    const p = progress(m, time), arriving = m.role === "in", bell = Math.sin(Math.PI * p);
    if (p === (arriving ? 1 : 0)) continue; // Nothing yet, or nothing any more.
    const appear = (share: number) => { if (arriving) for (const layer of layers) layer.opacity *= share; };
    const blurred = (across: number, down: number, amount: number) => amount < 1 / 512 ||
      (even && (!stored || layers.every(layer => soften(layer, frame, across, down, amount, stored))));
    /** Grown by a multiple of four pixels, so half of it is a whole chroma sample. */
    const grown = (by: number, degrees = 0) => {
      const [x, y] = [frame.w, frame.h].map(side => 1 + Math.trunc(side * (by - 1) / 4) * 4 / side);
      return layers.every(layer => {
        grow(layer, frame.x + frame.w / 2, frame.y + frame.h / 2, x!, y!, degrees);
        return cut(layer, frame, W, H);
      });
    };
    if (m.type === "dissolve") appear(cubic(p));
    else if (m.type === "dip") {
      const { r, g, b } = colorToRgba(m.color, [-1, -1, -1]), left = arriving ? p : 1 - p;
      if (r < 0 || !layers.every(layer => fadeTo(layer, left, left, r || g || b ? [r / 255, g / 255, b / 255] : NO_LIGHT))) return;
    } else if (m.type === "slide") {
      // The picture that stays gets darker: its codes for brightness, all the way down to zero, and not its color.
      if (!arriving && !layers.every(layer => fadeTo(layer, 1 - .18 * cubic(p), 1, NO_LIGHT))) return;
    } else if (m.type === "whip") {
      const upright = m.direction === "up" || m.direction === "down", sigma = Math.max(3, Math.round((upright ? H : W) / 26));
      if (!blurred(upright ? .5 : sigma, upright ? sigma : .5, bell * bell)) return;
    } else if (m.type === "blur") {
      const sigma = Math.max(4, Math.round(Math.min(W, H) / 28));
      if (!blurred(sigma, sigma, bell)) return;
      appear(cubic(p));
    } else if (m.type === "zoom") {
      const sigma = Math.max(3, Math.round(Math.min(W, H) / 36));
      if (!arriving && m.direction === "out") {
        // Every copy shows parts of the same blurred picture, which was blurred as large as it was before.
        const size = 1 - .3 * p * p;
        if (layers.some(layer => layer.mask) || !blurred(sigma / size, sigma / size, bell * bell)) return;
        layers = layers.flatMap(layer => mirrored(layer, frame, size));
      } else if (!grown(arriving ? 1 + .42 * (1 - p) ** 2.2 : 1 + .48 * p ** 2.2) || !blurred(sigma, sigma, bell * bell)) return;
      appear(within(p, .34, .66));
    } else if (m.type === "spin") {
      const sigma = Math.max(3, Math.round(Math.min(W, H) / 34)), turned = .38 * (arriving ? quintic(p) - 1 : quintic(p));
      if (!grown(1 + .38 * bell, (m.direction === "right" ? 1 : -1) * turned * 180 / Math.PI) || !blurred(sigma, sigma, bell * bell)) return;
      // FFmpeg fills the corners the turn uncovers with black.
      for (const layer of layers) if (!layer.border) Object.assign(layer, { border: Math.hypot(frame.w, frame.h), borderRGBA: [0, 0, 0, 1] });
      appear(within(p, .36, .64));
    } else if (m.type === "wipe") {
      if (!arriving) continue;
      if (layers.some(layer => layer.mask)) return;
      for (const layer of layers) layer.mask = wiped(m.direction, p, frame);
    } else if (m.type === "light" || m.type === "burn") {
      // With no footage under it the arriving picture has nothing to fade over: only the glow plays.
      if (!m.hardCut) appear(m.type === "light" ? cubic(p) : within(p, .34, .66));
    } else if (m.type !== "push") return;
  }
  return layers;
}

/** A small picture as an address, which a worker reads like a file. */
function address(width: number, height: number, color: (x: number, y: number) => readonly number[]) {
  const header = Buffer.alloc(13), stride = width * 3 + 1, rows = Buffer.alloc(stride * height), last = new Uint8Array(stride);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // Eight bits a channel,
  header[9] = 2; // red, green and blue.
  for (let y = 0; y < height; y++) {
    rows[y * stride] = 2; // Each row as the difference from the one above, which packs a gradient well.
    for (let x = 0; x < width; x++) for (const [i, v] of color(x, y).entries()) {
      const at = 1 + x * 3 + i, value = Math.max(0, Math.min(255, Math.trunc(v)));
      rows[y * stride + at] = value - last[at]!;
      last[at] = value;
    }
  }
  return "data:image/png;base64," + Buffer.concat([PNG_SIGNATURE, pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0))]).toString("base64");
}

/** One color as a picture, for a clip or a background that is nothing else. */
export const plainPicture = (r: number, g: number, b: number) => address(2, 2, () => [r, g, b]);

/** The glow of a light leak or a film burn over everything under its track. Undefined before and after it. */
export function glow(m: TransitionMotion, time: number, W: number, H: number): NativeLayer | undefined {
  const p = progress(m, time), bell = Math.sin(Math.PI * p);
  if (!(bell > 1e-6)) return;
  // Smooth enough to be drawn small. One pixel more on every side, beyond the canvas, so its edges are right too.
  const [columns, rows] = m.type === "light" ? [96, 54] : [128, 36], e = cubic(p);
  const path = address(columns! + 2, rows! + 2, (column, row) => {
    const x = (column - .5) / columns! - .5 / W, y = (row - .5) / rows! - .5 / H;
    if (m.type === "light") {
      const far = (x - .18 - .64 * e) ** 2 + (y - .44) ** 2;
      return [255 * bell * Math.exp(-3.6 * far), 204 * bell * Math.exp(-4.6 * far), 118 * bell * Math.exp(-6.8 * far)];
    }
    const u = x + .22 * (y - .5) + .15 - 1.3 * e, core = Math.exp(-26 * u * u), halo = Math.exp(-7 * u * u);
    return [.92 * halo + .35 * core, .42 * halo + .58 * core, .1 * halo + .42 * core].map(v => 255 * bell * v);
  });
  return { path, time: 0, x: -W / columns!, y: -H / rows!, w: W + 2 * W / columns!, h: H + 2 * H / rows!, sx: 0, sy: 0, sw: 1, sh: 1,
    opacity: 1, radius: 0, shadow: false, blend: "screen" };
}
