/**
 * Keyframe easing curves shared by timeline evaluation, audio level curves, framing, and the FFmpeg renderer.
 * Supports built-in named presets plus CSS-style cubic-bezier `[x1, y1, x2, y2]` control points.
 */
import { z } from "zod/v3";

export const LEGACY_EASE_PRESETS = ["linear", "easeIn", "easeOut", "easeInOut", "hold"] as const;
export const EXTENDED_EASE_PRESETS = ["expoIn", "expoOut", "expoInOut", "cubicIn", "cubicOut", "cubicInOut"] as const;
export const EASE_PRESETS = [...LEGACY_EASE_PRESETS, ...EXTENDED_EASE_PRESETS] as const;

export type EasePreset = (typeof EASE_PRESETS)[number];

/** CSS-style cubic-bezier control points `[x1, y1, x2, y2]` where x stays in [0, 1] and y may overshoot for snappy curves. */
export const CubicBezier = z.tuple([
  z.number().finite().min(0).max(1),
  z.number().finite().min(-2).max(3),
  z.number().finite().min(0).max(1),
  z.number().finite().min(-2).max(3),
]);
export type CubicBezier = z.infer<typeof CubicBezier>;

export const KeyframeEase = z.union([z.enum(EASE_PRESETS), CubicBezier]);
export type KeyframeEase = z.infer<typeof KeyframeEase>;

const LEGACY_SET: ReadonlySet<string> = new Set(LEGACY_EASE_PRESETS);

/** True when `ease` uses one of the newer presets (`expo*`, `cubic*`) or a custom cubic-bezier tuple. */
export function isExtendedEase(ease: KeyframeEase | undefined): boolean {
  if (!ease) return false;
  return Array.isArray(ease) || !LEGACY_SET.has(ease);
}

/** Sample cubic polynomial `((a*u + b)*u + c)*u` for a 1D cubic Bézier from 0 to 1 with control coords (p1, p2). */
function bezierSample(p1: number, p2: number, u: number): number {
  const c = 3 * p1;
  const b = 3 * (p2 - p1) - c;
  const a = 1 - c - b;
  return ((a * u + b) * u + c) * u;
}

function bezierSlope(p1: number, p2: number, u: number): number {
  const c = 3 * p1;
  const b = 3 * (p2 - p1) - c;
  const a = 1 - c - b;
  return (3 * a * u + 2 * b) * u + c;
}

/**
 * Evaluate CSS-style `cubic-bezier(x1, y1, x2, y2)` at normalized time `p` in [0, 1].
 * Solves `Bx(u) = p` via Newton-Raphson with guaranteed bracketed bisection fallback, then returns `By(u)`.
 */
export function cubicBezierAt(x1: number, y1: number, x2: number, y2: number, p: number): number {
  if (p <= 0) return 0;
  if (p >= 1) return 1;
  if (x1 === y1 && x2 === y2) return p;

  let lo = 0;
  let hi = 1;
  let u = p;
  for (let i = 0; i < 8; i++) {
    const err = bezierSample(x1, x2, u) - p;
    if (Math.abs(err) < 1e-9) return bezierSample(y1, y2, u);
    if (err < 0) lo = u;
    else hi = u;
    const slope = bezierSlope(x1, x2, u);
    if (slope > 1e-6) {
      const next = u - err / slope;
      if (next > lo && next < hi) {
        u = next;
        continue;
      }
    }
    u = 0.5 * (lo + hi);
  }
  for (let i = 0; i < 24 && hi - lo > 1e-9; i++) {
    const mid = 0.5 * (lo + hi);
    const err = bezierSample(x1, x2, mid) - p;
    if (Math.abs(err) < 1e-9) {
      u = mid;
      break;
    }
    if (err < 0) lo = mid;
    else hi = mid;
    u = mid;
  }
  return bezierSample(y1, y2, u);
}

/** Where an eased move is (usually 0..1; custom cubic-beziers may overshoot) at fraction `p` through the segment. */
export function eased(ease: KeyframeEase | undefined, p: number): number {
  const x = Math.min(1, Math.max(0, p));
  if (Array.isArray(ease)) return cubicBezierAt(ease[0], ease[1], ease[2], ease[3], x);
  switch (ease) {
    case "easeIn": return x * x;
    case "easeOut": return 1 - (1 - x) * (1 - x);
    case "easeInOut": return x * x * (3 - 2 * x);
    case "cubicIn": return x * x * x;
    case "cubicOut": return 1 - (1 - x) ** 3;
    case "cubicInOut": return x < 0.5 ? 4 * x * x * x : 1 - 4 * (1 - x) ** 3;
    case "expoIn": return (Math.pow(2, 10 * x) - 1) / 1023;
    case "expoOut": return 1 - (Math.pow(2, 10 * (1 - x)) - 1) / 1023;
    case "expoInOut":
      return x < 0.5
        ? 0.5 * (Math.pow(2, 20 * x) - 1) / 1023
        : 1 - 0.5 * (Math.pow(2, 20 * (1 - x)) - 1) / 1023;
    case "hold": return 0;
    default: return x;
  }
}

/** Human-readable name for an easing curve in tooltips and cards. */
export function easeLabel(ease: KeyframeEase | undefined): string {
  if (!ease || ease === "linear") return "linear";
  if (Array.isArray(ease)) return `cubic-bezier(${ease.map(n => +n.toFixed(2)).join(", ")})`;
  return ease;
}
