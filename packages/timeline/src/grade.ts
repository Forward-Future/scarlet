import { z } from "zod/v3";

// Numeric arrays rather than positional tuples so the same schema also works in tool catalogs.
const unit = z.number().finite().min(0).max(1);
const signed = z.number().finite().min(-1).max(1);
const multiplier = z.number().finite().min(0).max(3);
const hue = z.number().finite().min(0).max(360);
const width = z.number().finite().min(0.1).max(180);
const rgbOffset = z.array(signed).length(3);
const rgbScale = z.array(z.number().finite().min(0.1).max(4)).length(3);
const range = z.array(unit).length(2).refine(v => v[0]! < v[1]!, "Give the lower bound first and a larger upper bound.");
const curve = z.array(z.array(unit).length(2)).min(1).max(32)
  .refine(points => points.every((p, i) => !i || p[0]! > points[i - 1]![0]!), "Curve inputs must be strictly increasing.");
const box = z.array(unit).length(4).refine(b => b[2]! - b[0]! >= 0.0001 && b[3]! - b[1]! >= 0.0001,
  "Give [left, top, right, bottom] as fractions of the picture with positive width and height.");
const maskKeys = z.array(z.object({ time: z.number().finite().nonnegative(), box }).strict()).min(1).max(256)
  .refine(keys => keys.every((k, i) => !i || k.time - keys[i - 1]!.time >= 0.000001), "Mask times must increase in source seconds.");
const gradeMask = z.object({
  box: box.optional(), keyframes: maskKeys.optional(), shape: z.enum(["ellipse", "rect"]).optional(),
  feather: unit.optional(), invert: z.boolean().optional(),
}).strict().refine(m => !!m.box || !!m.keyframes?.length, "Supply a box or keyframes for the mask.");
const qualifier = z.object({
  hue: hue.optional(), width: width.optional(), saturation: range.optional(), luma: range.optional(),
  softness: unit.optional(), invert: z.boolean().optional(),
}).strict().refine(q => (q.hue === undefined) === (q.width === undefined)
  && (q.hue !== undefined || !!q.saturation || !!q.luma), "Select a hue with its half-width, a saturation range or a luma range.");

/** One reversible correction, in display-referred Rec.709 after the camera conversion. */
export const Grade = z.object({
  exposure: z.number().finite().min(-3).max(3).optional(), warmth: signed.optional(), tint: signed.optional(),
  contrast: multiplier.optional(), saturation: multiplier.optional(),
  shadowRolloff: unit.optional().describe("0–1. Fade primary and curve adjustments toward the original near black, reaching full correction at middle gray. 1 fully protects black. Hue and saturation follow."),
  lift: rgbOffset.optional(), gamma: rgbScale.optional(), gain: rgbScale.optional(), offset: rgbOffset.optional(),
  shadows: rgbOffset.optional(), midtones: rgbOffset.optional(), highlights: rgbOffset.optional(),
  curves: z.object({ rgb: curve.optional(), red: curve.optional(), green: curve.optional(), blue: curve.optional() }).strict().optional(),
  hues: z.array(z.object({
    hue, width, shift: z.number().finite().min(-180).max(180).optional(), saturation: multiplier.optional(),
    luminance: signed.optional(), softness: unit.optional(),
  }).strict()).max(24).optional(),
  mix: unit.optional(), mask: gradeMask.optional(), qualifier: qualifier.optional(), matte: z.boolean().optional(),
}).strict();
export type Grade = z.infer<typeof Grade>;
export type GradeMask = NonNullable<Grade["mask"]>;
type RGB = [number, number, number];

const clamp = (n: number) => Math.max(0, Math.min(1, n));
const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const smooth = (u: number) => u * u * (3 - 2 * u);
function edge(distance: number, fade: number) {
  return fade > 0 ? smooth(clamp((1 - distance) / fade)) : Number(distance <= 1);
}

/** Source-relative boxes stay on the same content across cuts, trims, speed changes and timeline moves. */
export function gradeMaskBox(mask: GradeMask, time: number): number[] {
  const keys = mask.keyframes;
  if (!keys?.length) return mask.box!;
  const next = keys.findIndex(k => k.time >= time);
  if (next < 0) return keys[keys.length - 1]!.box;
  if (!next) return keys[0]!.box;
  const a = keys[next - 1]!, b = keys[next]!;
  const t = (time - a.time) / (b.time - a.time);
  return a.box.map((v, i) => v + (b.box[i]! - v) * t);
}

/** Coverage at a pixel center in source fractions. Feather is the fraction of each radius softened inwards. */
export function gradeMaskWeight(mask: Grade["mask"], x: number, y: number, time: number): number {
  if (!mask) return 1;
  const b = gradeMaskBox(mask, time);
  const dx = (2 * x - b[0]! - b[2]!) / (b[2]! - b[0]!);
  const dy = (2 * y - b[1]! - b[3]!) / (b[3]! - b[1]!);
  const weight = edge(mask.shape === "rect" ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.hypot(dx, dy), mask.feather ?? 0.2);
  return mask.invert ? 1 - weight : weight;
}

function hsv(rgb: readonly number[]): RGB {
  const r = rgb[0]!, g = rgb[1]!, b = rgb[2]!;
  const v = Math.max(r, g, b), d = v - Math.min(r, g, b);
  if (!d) return [0, 0, v];
  const h = (v === r ? (g - b) / d : v === g ? 2 + (b - r) / d : 4 + (r - g) / d);
  return [(h * 60 + 360) % 360, d / v, v];
}

function hueWeight(h: number, center: number, radius: number, softness: number) {
  const distance = Math.abs(h - center);
  return edge(Math.min(distance, 360 - distance) / radius, softness);
}

export function gradeQualifierWeight(q: Grade["qualifier"], rgb: readonly number[]): number {
  if (!q) return 1;
  const [h, s] = hsv(rgb);
  const fade = q.softness ?? 0.2;
  let weight = q.hue === undefined ? 1 : s === 0 ? 0 : hueWeight(h, q.hue, q.width!, fade);
  const inRange = (value: number, limits: number[]) => {
    const lo = limits[0]!, hi = limits[1]!;
    // Leave endpoints at black, white or full saturation selected if the range reaches them.
    if ((lo === 0 && value <= (lo + hi) / 2) || (hi === 1 && value >= (lo + hi) / 2)) return 1;
    return edge(Math.abs((2 * value - lo - hi) / (hi - lo)), fade);
  };
  if (q.saturation) weight *= inRange(s, q.saturation);
  if (q.luma) weight *= inRange(luma(rgb[0]!, rgb[1]!, rgb[2]!), q.luma);
  return q.invert ? 1 - weight : weight;
}

/** Piecewise linear with implicit black and white, unless an endpoint is explicitly set. */
function curveAt(points: number[][] | undefined, x: number) {
  if (!points) return x;
  let px = 0, py = 0;
  for (const point of points) {
    const tx = point[0]!, ty = point[1]!;
    if (x === tx) return ty;
    if (x < tx) return py + (ty - py) * (x - px) / (tx - px);
    px = tx;
    py = ty;
  }
  return px === 1 ? py : py + (1 - py) * (x - px) / (1 - px);
}

function hueAdjust(hues: NonNullable<Grade["hues"]>, color: RGB): RGB {
  const [h, s, v] = hsv(color);
  if (!s) return color;
  let shift = 0, scale = 1, lift = 0;
  for (const band of hues) {
    const w = hueWeight(h, band.hue, band.width, band.softness ?? 0.2);
    shift += w * (band.shift ?? 0);
    scale *= 1 + w * ((band.saturation ?? 1) - 1);
    lift += w * (band.luminance ?? 0);
  }
  const angle = ((h + shift) % 360 + 360) % 360 / 60;
  const channel = (n: number) => {
    const k = (n + angle) % 6;
    return v * (1 - s * clamp(Math.min(k, 4 - k)));
  };
  const r = channel(5), g = channel(3), b = channel(1);
  const y = luma(r, g, b);
  // Colorless pixels have no hue. Taper the luminance move into gray to avoid a discontinuity there.
  const brightness = luma(...color) + lift * s;
  return [clamp(brightness + (r - y) * scale), clamp(brightness + (g - y) * scale), clamp(brightness + (b - y) * scale)];
}

/**
 * One normalized signal RGB through a grade, shared by the reference fitter and the renderer's 3D LUT.
 * The spatial part is applied separately to the result, so all frames of a tracked correction share one LUT.
 */
export function gradePixel(grade: Grade, input: readonly number[]): RGB {
  const weight = gradeQualifierWeight(grade.qualifier, input);
  if (grade.matte) return [weight, weight, weight];
  const mix = weight * (grade.mix ?? 1);
  if (!mix) return [input[0]!, input[1]!, input[2]!];
  // BT.1886 light gains can be applied directly to the signal by taking their 2.4th root.
  const warmth = grade.warmth ?? 0, tint = grade.tint ?? 0;
  const exposure = 2 ** ((grade.exposure ?? 0) / 2.4);
  const balances = [warmth * 0.5 + tint * 0.25, -tint * 0.5, -warmth * 0.5 + tint * 0.25];
  const y = luma(input[0]!, input[1]!, input[2]!);
  // Normalized weights sum to 1. The three controls peak at black, middle signal gray and white.
  const dark = smooth(Math.max(0, 1 - 2 * y)), bright = smooth(Math.max(0, 2 * y - 1));
  const mid = 1 - dark - bright;
  const channels = [grade.curves?.red, grade.curves?.green, grade.curves?.blue];
  const value = (i: number) => {
    const raw = input[i]! * exposure * 2 ** balances[i]!;
    const level = raw * (grade.gain?.[i] ?? 1) + (1 - raw) * (grade.lift?.[i] ?? 0) + (grade.offset?.[i] ?? 0);
    const corrected = Math.max(0, level) ** (1 / (grade.gamma?.[i] ?? 1));
    const toned = (corrected - 0.5) * (grade.contrast ?? 1) + 0.5
      + dark * (grade.shadows?.[i] ?? 0) + mid * (grade.midtones?.[i] ?? 0) + bright * (grade.highlights?.[i] ?? 0);
    const adjusted = curveAt(channels[i], curveAt(grade.curves?.rgb, clamp(toned)));
    // Use the input luma for all three channels so different channel casts cannot move the pivot.
    return adjusted + (input[i]! - adjusted) * dark * (grade.shadowRolloff ?? 0);
  };
  let rgb: RGB = [value(0), value(1), value(2)];
  if (grade.hues?.length) rgb = hueAdjust(grade.hues, rgb);
  const gray = luma(...rgb);
  const output = (i: number) => input[i]! + mix * (clamp(gray + (rgb[i]! - gray) * (grade.saturation ?? 1)) - input[i]!);
  return [output(0), output(1), output(2)];
}
