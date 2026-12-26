/**
 * Effect registry: maps `Effect.type` in the cut list to ffmpeg filter
 * strings. Unknown
 * types are skipped with a warning so an agent typo never breaks a render.
 */
import { roundedCornersFilter } from "./alpha.js";
import { escapeFilterPath } from "./filterPath.js";
export { escapeFilterPath } from "./filterPath.js";
import { fileInDirectory, missingInDirectory } from "./assetPath.js";
import { Grade, type Effect } from "@scarlet/timeline";
import { fnum } from "./exec.js";
import { colorBalanceFilter } from "./colorBalance.js";
import { gradeFilter, type GradeClock } from "./grade.js";
import { takesSteps } from "./gradeSelection.js";
import { voiceModelFile } from "./voiceModel.js";
import { logConversionFromParams, logLutFile, type LogConversion } from "./logConversion.js";
import { drawableLut } from "./lutFile.js";

export type EffectKind = "video" | "audio";

export interface EffectContext {
  /** Absolute directory relative media/LUT paths resolve against. */
  mediaRoot: string;
  /** Private scratch space owned and removed by this graph. */
  tempDir?: string;
  /** Playback clock for masks placed on the original recording. */
  gradeClock?: GradeClock;
  /** Preserve the camera's original YUV samples outside a local grade, including superwhites. The layout they are stored in, if known. */
  sourceYuv?: boolean | string;
  /** About how many pixels the picture has here, where only one is drawn and never a video. */
  singlePixels?: number;
  /** How many pixels the recording has (`takesSteps`). */
  sourcePixels?: number;
  /** Optional extra trusted directories (such as library-wide style guides) where `.cube`/`.3dl` LUTs may live. */
  lutRoots?: readonly string[];
  /** Optional allocator for unique FFmpeg pad prefixes when an effect builds an internal split/overlay branch. */
  nextLabel?: (prefix: string) => string;
  /** The rate the sound is mixed at, where an effect has to return to it (a measured loudness's true-peak limit). */
  sampleRate?: number;
  /** Successive pictures have the same alpha, so a region can reuse its rounded edge. */
  constantAlpha?: boolean;
  /** A photo: it takes the video's colours after its effects. */
  still?: boolean;
  /** An HDR picture that stays HDR, in ten bits, with no transparency of its own: on that, FFmpeg can lay a region right only in eight. */
  tenBit?: boolean;
  warn: (message: string) => void;
}

/** Returns one or more filter strings (without labels), or undefined to skip. */
export type EffectBuilder = (params: Record<string, unknown>, ctx: EffectContext) => string | string[] | undefined;

interface Registered {
  kind: EffectKind;
  build: EffectBuilder;
  staticOnStill?: boolean;
  /** Seconds the filter plays its sound late by. */
  delay?: number;
}

const registry = new Map<string, Registered>();

export function registerEffect(type: string, kind: EffectKind, build: EffectBuilder, delay?: number): void {
  registry.set(type, { kind, build, delay });
}

/** Opt in only when identical input frames always produce the same picture. */
function registerStaticVideo(type: string, build: EffectBuilder): void {
  registry.set(type, { kind: "video", build, staticOnStill: true });
}

export function staticOnStill(effects: readonly Effect[]): boolean {
  return effects.every(effect => {
    const registered = registry.get(effect.type);
    return effect.enabled === false || registered?.kind !== "video" || registered.staticOnStill;
  });
}

/**
 * Seconds a clip's enabled audio effects play its sound late by, together. The graph reads that much more footage and
 * drops it from the front, so the sound stays where the picture has it.
 */
export function audioEffectDelay(effects: Effect[] | undefined): number {
  let delay = 0;
  for (const e of effects ?? []) {
    const reg = e.enabled === false ? undefined : registry.get(e.type);
    if (reg?.kind === "audio") delay += reg.delay ?? 0;
  }
  return delay;
}

export function effectKind(type: string): EffectKind | undefined {
  return registry.get(type)?.kind;
}

/**
 * Whether any enabled effect is one whose sound was wrong in sections cached before it was fixed: a limiter held its
 * sound back by its attack, a pan left the right side of a one-channel sound silent, standalone highpass/lowpass
 * filters were ignored, and a compressor ignored `attackMs`/`releaseMs`. Cache keys say so, which sets those sections
 * apart from the ones cached then.
 */
export function hasRevisedSound(effects: readonly Effect[] | undefined): boolean {
  return (effects ?? []).some(e => e.enabled !== false && (
    e.type === "limiter" || e.type === "pan" || e.type === "highpass" || e.type === "lowpass" ||
    ((e.type === "compressor" || e.type === "expander") && (e.params?.attackMs !== undefined || e.params?.releaseMs !== undefined))
  ));
}

/**
 * Whether any enabled effect shifts colours and keeps their lightness: warmth, tint or a colour balance. In sections
 * cached before `colorBalanceFilter`, FFmpeg's own filter had turned deep and bright colours grey. Cache keys say so,
 * which sets those sections apart.
 */
export function hasColorBalance(effects: readonly Effect[] | undefined): boolean {
  return (effects ?? []).some(({ enabled, type, params }) => enabled !== false && (
    type === "colorBalance" ? params?.preserveLightness !== false && params?.pl !== false :
      (type === "whiteBalance" || type === "color") && [params?.warmth, params?.temperature, params?.tint].some(v => num(v, 0) !== 0)));
}

/** Whether any enabled grade is limited to a range whose weight comes from whole-plane steps (`qualifierPlane`). */
export function hasSteppedSelection(effects: readonly Effect[] | undefined, sourcePixels?: number): boolean {
  return (effects ?? []).some(({ enabled, type, params }) => {
    if (enabled === false || type !== "grade" || !params?.qualifier) return false;
    const grade = Grade.safeParse(params);
    return grade.success && !!grade.data.qualifier && takesSteps(grade.data.qualifier, sourcePixels);
  });
}

/** Picture effects measured in the pixels of the picture they are given: a blur's reach, a block's size, a grain's dot. */
const PIXEL_SIZED = new Set(["blur", "spotBlur", "pixelate", "sharpen", "grain", "videoDenoise"]);

/**
 * Whether any enabled effect works in pixels. Effects are drawn on the source picture before it is fitted to the
 * frame, so on a smaller copy of the source such an effect comes out as many times stronger as the copy is smaller.
 */
export function hasPixelSizedEffect(effects: readonly Effect[] | undefined): boolean {
  return (effects ?? []).some(e => e.enabled !== false && PIXEL_SIZED.has(e.type));
}

/**
 * Picture effects that set colour and tone by the values they are given: the grades and a look's LUT. They are made
 * for, and seen on, BT.709 SDR pictures, which is what every preview and standard export gives them. A blur, grain,
 * sharpening, a vignette or a flip works the same on an HDR picture.
 */
const SDR_GRADES = new Set(["brightness", "contrast", "saturation", "exposure", "whiteBalance", "shadowsHighlights", "colorBalance", "color", "grade", "lut"]);

/** Whether an effect changes a pixel by its own colour alone, unless a grade is limited to a part of the picture. */
export function isTonal(type: string): boolean {
  return SDR_GRADES.has(type);
}

/** Whether a clip's picture effects only ever change a pixel by its own colour, wherever it is and whatever is around it. */
export function onlyColors(effects: readonly Effect[]): boolean {
  return effects.every(({ type, params, enabled }) => enabled === false || effectKind(type) === "audio" || (isTonal(type) && !params.mask && !params.qualifier));
}

/** Whether any enabled effect is a grade or a look made for SDR pictures (`SDR_GRADES`). */
export function hasSdrGrade(effects: readonly Effect[] | undefined): boolean {
  return (effects ?? []).some(e => e.enabled !== false && SDR_GRADES.has(e.type));
}

/**
 * Whether any enabled video effect can change a layer's alpha over time.
 * Audio and disabled effects never enter the video graph, and every registered video effect
 * preserves opacity when the source carries no alpha channel (running before any alpha plane is
 * added). When the input already has an alpha plane (such as a `ColorClip`), `grain` adds
 * temporal noise to all planes including alpha.
 */
export function hasAlphaVaryingEffect(effects: readonly Effect[] | undefined, inputHasAlpha: boolean): boolean {
  for (const e of effects ?? []) {
    if (e.enabled === false) continue;
    const reg = registry.get(e.type);
    if (!reg || reg.kind !== "video") continue;
    if (inputHasAlpha && e.type === "grain") return true;
  }
  return false;
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

function pick(params: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const k of keys) if (params[k] !== undefined) return num(params[k], fallback);
  return fallback;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const dbToLinear = (db: number) => Math.pow(10, db / 20);

/** The limit a measured loudness ends on: its lookahead and release, in ms. */
const PEAK_LIMIT = { attack: 5, release: 100 };

/**
 * Seconds of the sound before a moment that still shape what each sound effect plays then (`memory`): the reach of a
 * compressor's, a gate's or a limiter's envelope (FFmpeg's settle to a millionth in three times their attack or
 * release), an echo's longest delay, a cleaner's adapting; the speech model's runs for many seconds. And seconds of
 * the sound after it that they look ahead to (`ahead`): a limiter's attack, a declicker's window, the speech model's
 * frame. A section of playback mixed from that far before it to that far after it plays as the whole video does
 * there (`renderSectionSound`).
 */
const AUDIO_REACH: Record<string, { memory: (p: Record<string, unknown>) => number; ahead?: (p: Record<string, unknown>) => number }> = {
  compressor: { memory: p => 3 * Math.max(clamp(pick(p, ["attack", "attackMs"], 20), 0.01, 2000), clamp(pick(p, ["release", "releaseMs"], 250), 0.01, 9000)) / 1000 },
  expander: { memory: p => 3 * Math.max(clamp(pick(p, ["attack", "attackMs"], 5), 0.01, 9000), clamp(pick(p, ["release", "releaseMs"], 150), 0.01, 9000)) / 1000 },
  limiter: {
    memory: p => (clamp(pick(p, ["attack", "attackMs"], 5), 0.1, 80) + 3 * clamp(pick(p, ["release", "releaseMs"], 50), 1, 8000)) / 1000,
    ahead: p => clamp(pick(p, ["attack", "attackMs"], 5), 0.1, 80) / 1000,
  },
  // Measured, its gain holds still and only its limit, oversampled, remembers. (FFmpeg's single pass, unmeasured,
  // hears seconds back and nothing matches it.)
  loudnorm: { memory: () => (PEAK_LIMIT.attack + 3 * PEAK_LIMIT.release) / 1000, ahead: () => (PEAK_LIMIT.attack + 2) / 1000 },
  reverb: { memory: p => Math.min(1000, Math.round(clamp(pick(p, ["delay", "delayMs"], 60), 15, 500) * 1.8)) / 1000 },
  deesser: { memory: () => 0.05 },
  declick: { memory: p => 2 * clamp(pick(p, ["window", "w"], 55), 10, 100) / 1000, ahead: p => clamp(pick(p, ["window", "w"], 55), 10, 100) / 1000 },
  denoise: { memory: () => 1 },
  voiceCleanup: { memory: () => Infinity, ahead: () => 480 / 48000 },
  eq: { memory: () => 0.05 },
  highpass: { memory: () => 0.05 },
  lowpass: { memory: () => 0.05 },
};

/** Seconds of earlier sound, and of later sound, a chain of enabled audio effects hears, together (`AUDIO_REACH`). */
export function audioEffectReach(effects: readonly Effect[] | undefined): { memory: number; ahead: number } {
  let memory = 0, ahead = 0;
  for (const e of effects ?? []) {
    const reach = e.enabled === false || registry.get(e.type)?.kind !== "audio" ? undefined : AUDIO_REACH[e.type];
    if (!reach) continue;
    memory += reach.memory(e.params ?? {});
    ahead += reach.ahead?.(e.params ?? {}) ?? 0;
  }
  return { memory, ahead };
}

/**
 * Filters for a clip's effects of the given kind, in order. Effects registered
 * for the other kind are silently skipped (a clip lists both audio and video
 * effects); unknown types warn once.
 */
export function effectFilters(effects: Effect[] | undefined, kind: EffectKind, ctx: EffectContext): string[] {
  let localN = 0;
  const scopedCtx: EffectContext = ctx.nextLabel ? ctx : { ...ctx, nextLabel: (prefix) => `${prefix}${localN++}` };
  const out: string[] = [];
  for (const e of effects ?? []) {
    if (e.enabled === false) continue;
    const reg = registry.get(e.type);
    if (!reg) {
      scopedCtx.warn(`unknown effect type "${e.type}" ignored`);
      continue;
    }
    if (reg.kind !== kind) continue;
    // Only the first video filter can assume the original source format. A previous effect
    // may already have switched to RGB, even when the recording itself is YUV.
    const f = reg.build(e.params ?? {}, out.length && scopedCtx.sourceYuv ? { ...scopedCtx, sourceYuv: false } : scopedCtx);
    if (!f) continue;
    out.push(...(Array.isArray(f) ? f : [f]));
  }
  return out;
}

interface NormalizedBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Parse a region box from `{ left, top, right, bottom }`, `{ x, y, width, height }`, or `{ box: [l, t, r, b] }`.
 * Accepts 0..1 fractions (preferred) and automatically scales 0..100 percent values when any coordinate is over
 * `fractionsTo`, what two fractions can add up to (`x + width`): a region that ends a little past the picture's edge
 * ends at the edge.
 */
function parseRegionBox(p: Record<string, unknown>, fractionsTo = 2): NormalizedBox | undefined {
  let left: number | undefined;
  let top: number | undefined;
  let right: number | undefined;
  let bottom: number | undefined;
  if (Array.isArray(p.box) && p.box.length === 4) {
    const vals = p.box.map(v => num(v, NaN));
    if (vals.every(Number.isFinite)) [left, top, right, bottom] = vals as [number, number, number, number];
  } else if (p.left !== undefined || p.right !== undefined || p.top !== undefined || p.bottom !== undefined) {
    left = num(p.left, 0);
    top = num(p.top, 0);
    right = num(p.right, 1);
    bottom = num(p.bottom, 1);
  } else if (p.x !== undefined || p.y !== undefined || p.width !== undefined || p.height !== undefined) {
    const x = num(p.x, 0);
    const y = num(p.y, 0);
    const w = num(p.width ?? p.w, 0);
    const h = num(p.height ?? p.h, 0);
    left = x;
    top = y;
    right = x + w;
    bottom = y + h;
  }
  if (left === undefined || top === undefined || right === undefined || bottom === undefined) return undefined;
  const maxVal = Math.max(Math.abs(left), Math.abs(top), Math.abs(right), Math.abs(bottom));
  const scale = maxVal > fractionsTo && maxVal <= fractionsTo * 100 ? 1 / 100 : 1;
  const l = clamp(left * scale, 0, 0.99);
  const t = clamp(top * scale, 0, 0.99);
  const r = clamp(right * scale, 0, 1);
  const b = clamp(bottom * scale, 0, 1);
  if (r - l < 0.005 || b - t < 0.005) return undefined;
  return { left: l, top: t, right: r, bottom: b };
}

/**
 * Whether any enabled effect has a region that was drawn wrong in sections cached before it was fixed: one that ends
 * past the picture's edge was read at a hundredth of its size, or as the last corner. Cache keys say so, which sets
 * those sections apart from the ones cached then.
 */
export function hasRevisedRegion(effects: readonly Effect[] | undefined): boolean {
  return (effects ?? []).some(e => e.enabled !== false && (e.type === "spotBlur" || e.type === "pixelate") &&
    JSON.stringify(parseRegionBox(e.params ?? {})) !== JSON.stringify(parseRegionBox(e.params ?? {}, 1)));
}

/**
 * Cut a picture into blocks: made small enough for a pixel to stand for each of them and then as large as it was, across and after that
 * down. How large that was is in the shape of its pixels (`sar`), which one step across or down changes by as much as the picture.
 * `scale2ref` reads it from a copy of the picture, and what then becomes of the copy (`nullsink`) is to FFmpeg 7 an output of its own.
 * It could wait for that one for ever, crash, or end after a few pictures as if all went well.
 */
const inBlocks = (size: number) => "setsar=1," +
  `scale=w='max(2,trunc(iw/${size}))':h=ih:flags=area,scale=w='round(iw*sar)':h=ih:flags=neighbor,setsar=1,` +
  `scale=w=iw:h='max(2,trunc(ih/${size}))':flags=area,scale=w=iw:h='round(ih/sar)':flags=neighbor,setsar=1`;

function buildRegionCensor(
  box: NormalizedBox,
  mode: "blur" | "pixelate",
  p: Record<string, unknown>,
  ctx: EffectContext,
): string {
  const tag = ctx.nextLabel!("sb");
  const bxCrop = `trunc(iw*${fnum(box.left)}/2)*2`;
  const byCrop = `trunc(ih*${fnum(box.top)}/2)*2`;
  // Where it ends is rounded as where it starts is. Rounding its size as well left the last two columns or rows of the
  // picture sharp under a region that ends at the picture's edge.
  // There, an odd one takes the last of them too, which `exact` keeps.
  const bwCrop = box.right === 1 ? `iw-${bxCrop}` : `max(2,trunc(iw*${fnum(box.right)}/2)*2-${bxCrop})`;
  const bhCrop = box.bottom === 1 ? `ih-${byCrop}` : `max(2,trunc(ih*${fnum(box.bottom)}/2)*2-${byCrop})`;
  const ox = `trunc(W*${fnum(box.left)}/2)*2`;
  const oy = `trunc(H*${fnum(box.top)}/2)*2`;
  const cr = clamp(pick(p, ["cornerRadius", "radius"], 0), 0, 0.5);
  const round = cr > 0 ? `,format=yuva420p${ctx.tenBit ? "10le" : ""},${roundedCornersFilter(cr, ctx.constantAlpha ? tag + "round" : undefined, ctx.tenBit)}` : "";
  // Left to itself, FFmpeg lays the region back in 8-bit 4:2:0. That takes the finer steps of the whole HDR picture, and
  // halves a photo's colours before they are converted, which roughens its coloured edges. Only the region is drawn that way.
  const photo = ctx.still && !ctx.tenBit;
  const start = photo ? ",scale=iw:ih,format=yuva420p" : "";
  const layout = ctx.tenBit ? ":format=yuv420p10" : photo ? ":format=yuv444" : "";
  if (mode === "pixelate") {
    const block = Math.round(clamp(pick(p, ["blockSize", "size", "amount", "strength"], 16), 2, 128));
    return [
      `split[${tag}a][${tag}b]`,
      `[${tag}b]crop=w='${bwCrop}':h='${bhCrop}':x='${bxCrop}':y='${byCrop}':exact=1${start},${inBlocks(block)}${round}[${tag}c]`,
      `[${tag}a][${tag}c]overlay=x='${ox}':y='${oy}'${layout}`,
    ].join(";");
  }
  const sigma = clamp(pick(p, ["sigma", "strength", "amount"], 20), 0.5, 256);
  return [
    `split[${tag}a][${tag}b]`,
    `[${tag}b]crop=w='${bwCrop}':h='${bhCrop}':x='${bxCrop}':y='${byCrop}':exact=1${start},gblur=sigma=${fnum(sigma)}:steps=2${round}[${tag}c]`,
    `[${tag}a][${tag}c]overlay=x='${ox}':y='${oy}'${layout}`,
  ].join(";");
}

/** Part of a picture to blur or cut into blocks: its place and size in whole pixels, how far it is blurred across and down, how much further its
 * colours are, how often, how much of the result to use, the part's corner radius, and the size of the blocks instead of a blur. */
export type BlurredPart = [x: number, y: number, w: number, h: number, across: number, down: number, spread: number, passes: number,
  amount: number, corner: number, block: number];

/** Whether an effect is one of those `blurredParts` knows. */
export const isBlur = (type: string) => type === "blur" || type === "spotBlur" || type === "pixelate";

/** What the blur effects below do to an upright picture of this size, in order, for the GPU helper. Undefined when one has no valid region. */
export function blurredParts(effects: readonly Effect[], width: number, height: number): BlurredPart[] | undefined {
  const parts: BlurredPart[] = [], fraction = (n: number) => Number(fnum(n));
  for (const { type, params } of effects) {
    const p = params ?? {}, box = type === "blur" ? undefined : parseRegionBox(p);
    if (type === "spotBlur" && !box) return;
    // As `buildRegionCensor` crops it. Without a region it is the whole picture.
    const across = (at: number, side: number) => Math.trunc(side * fraction(at) / 2) * 2;
    const reach = (from: number, to: number, side: number) => Math.min(side - from, to === 1 ? side : Math.max(2, across(to, side) - from));
    const [x, y] = box ? [across(box.left, width), across(box.top, height)] : [0, 0];
    const [w, h] = box ? [reach(x, box.right, width), reach(y, box.bottom, height)] : [width, height];
    const corner = box ? clamp(pick(p, ["cornerRadius", "radius"], 0), 0, .5) * Math.min(w!, h!) : 0;
    if (type === "pixelate" || p.mode === "pixelate" || p.mode === "mosaic") {
      parts.push([x!, y!, w!, h!, 0, 0, 1, 0, 1, corner, Math.round(clamp(pick(p, ["blockSize", "size", "amount", "strength"], 16), 2, 128))]);
    } else {
      const sigma = box ? clamp(pick(p, ["sigma", "strength", "amount"], 20), .5, 256) : clamp(pick(p, ["sigma", "amount", "radius"], 5), .1, 1024);
      // FFmpeg blurs a recording's colours as far in their own pixels, of which there are half as many.
      parts.push([x!, y!, w!, h!, sigma, sigma, 2, box ? 2 : 1, 1, corner, 0]);
    }
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Video
// ---------------------------------------------------------------------------

/** blur { sigma | amount | radius } (pixels, default 5) */
registerStaticVideo("blur", (p) => `gblur=sigma=${fnum(clamp(pick(p, ["sigma", "amount", "radius"], 5), 0.1, 1024))}`);

/**
 * spotBlur { left, top, right, bottom | x, y, width, height | box: [l,t,r,b], sigma (default 20), mode?: "blur"|"pixelate", blockSize?, cornerRadius? }
 * Blurs or pixelates a normalized region of the source picture while leaving the rest sharp.
 */
registerStaticVideo("spotBlur", (p, ctx) => {
  const box = parseRegionBox(p);
  if (!box) {
    ctx.warn("spotBlur effect without a valid region box ignored");
    return undefined;
  }
  const mode = p.mode === "pixelate" || p.mode === "mosaic" ? "pixelate" : "blur";
  return buildRegionCensor(box, mode, p, ctx);
});

/**
 * pixelate { blockSize | size | amount (default 16), left/top/right/bottom | x/y/width/height | box? (optional region), cornerRadius? }
 * Pixelates a specific region when box coordinates are given, or the entire frame when omitted.
 */
registerStaticVideo("pixelate", (p, ctx) => {
  const box = parseRegionBox(p);
  if (box) return buildRegionCensor(box, "pixelate", p, ctx);
  return inBlocks(Math.round(clamp(pick(p, ["blockSize", "size", "amount", "strength"], 16), 2, 128)));
});

/** flip { horizontal?: boolean, vertical?: boolean } — mirrors horizontally by default when neither axis is named. */
function flipAxes(p: Record<string, unknown>): [horizontal: boolean, vertical: boolean] {
  const hasH = p.horizontal !== undefined || p.x !== undefined;
  const hasV = p.vertical !== undefined || p.y !== undefined;
  return [hasH ? Boolean(p.horizontal ?? p.x) : !hasV, hasV ? Boolean(p.vertical ?? p.y) : false];
}

/** Whether a clip's flips, all taken together, leave its picture mirrored sideways and upside down. */
export const flippedBy = (effects: readonly Effect[]) => effects.filter(({ type, enabled }) => type === "flip" && enabled !== false)
  .map(({ params }) => flipAxes(params ?? {})).reduce(([x, y], [h, v]) => [x !== h, y !== v] as const, [false, false] as const);

registerStaticVideo("flip", (p) => {
  const [h, v] = flipAxes(p);
  const out: string[] = [];
  if (h) out.push("hflip");
  if (v) out.push("vflip");
  return out.length ? out : undefined;
});

/** vignette { amount | strength (0..1, default 0.5) } */
registerEffect("vignette", "video", (p) => {
  const amount = clamp(pick(p, ["amount", "strength", "value"], 0.5), 0.01, 1);
  return `vignette=angle=${fnum(0.15 + amount * 1.15)}`;
});

/** grain { amount | strength (0..1, default 0.15) } — subtle temporal film grain */
registerEffect("grain", "video", (p) => {
  const amount = clamp(pick(p, ["amount", "strength", "value"], 0.15), 0.01, 1);
  return `noise=alls=${fnum(amount * 40)}:allf=t+u`;
});

/** videoDenoise { amount | strength (0..1, default 0.3) } — spatial/temporal video denoising via hqdn3d */
registerEffect("videoDenoise", "video", (p) => {
  const amount = clamp(pick(p, ["amount", "strength", "value"], 0.3), 0.01, 1);
  const luma = amount * 8;
  const chroma = amount * 6;
  const lumaTmp = amount * 10;
  const chromaTmp = amount * 7.5;
  return `hqdn3d=${fnum(luma)}:${fnum(chroma)}:${fnum(lumaTmp)}:${fnum(chromaTmp)}`;
});

/** brightness { value | amount } -1..1 (0 = unchanged) */
registerStaticVideo("brightness", (p) => `eq=brightness=${fnum(clamp(pick(p, ["value", "amount"], 0), -1, 1))}`);

/** contrast { value | amount } -1000..1000 (1 = unchanged) */
registerStaticVideo("contrast", (p) => `eq=contrast=${fnum(clamp(pick(p, ["value", "amount"], 1), -1000, 1000))}`);

/** saturation { value | amount } 0..3 (1 = unchanged) */
registerStaticVideo("saturation", (p) => `eq=saturation=${fnum(clamp(pick(p, ["value", "amount"], 1), 0, 3))}`);

const LUT_EXTENSION = /\.(?:cube|3dl)$/i;

/**
 * Safely resolve a LUT file path inside the project's `mediaRoot` or an extra trusted LUT root
 * (such as the library-wide style guides folder). Extra roots only permit `.cube`/`.3dl` files,
 * and `fileInDirectory` enforces realpath containment so symlinks and `..` cannot escape.
 */
export function resolveLutFile(file: string, mediaRoot: string, lutRoots?: readonly string[]): string | undefined {
  const inMedia = fileInDirectory(mediaRoot, file);
  if (inMedia) return inMedia;
  for (const root of lutRoots ?? []) {
    const inRoot = fileInDirectory(root, file);
    if (inRoot && LUT_EXTENSION.test(inRoot)) return inRoot;
  }
  return undefined;
}

/** The file a `lut` effect names. */
export function lutName(params: Record<string, unknown>): string | undefined {
  return typeof params.file === "string" ? params.file : typeof params.path === "string" ? params.path : undefined;
}

/**
 * The file FFmpeg draws a `lut` effect from. Null, with a warning, for one that was deleted or holds no LUT: its clip
 * plays without it. Undefined for a name that leaves the trusted folders, which is refused.
 */
function lutToDraw(name: string, { mediaRoot, lutRoots = [], warn }: EffectContext): string | null | undefined {
  const file = resolveLutFile(name, mediaRoot, lutRoots);
  if (file) {
    const drawn = drawableLut(file);
    if (!drawn) warn("lut effect whose file holds no LUT ignored");
    return drawn ?? null;
  }
  const missing = [mediaRoot, ...lutRoots].map(root => missingInDirectory(root, name));
  if (!missing.includes(true) || missing.includes(false)) return undefined;
  warn("lut effect whose file was deleted ignored");
  return null;
}

/**
 * A clip's effects without the LUTs it plays without (`lutToDraw`), so nothing else about its picture counts on them:
 * Log footage whose camera LUT was deleted is converted as footage without one is.
 */
export function playedEffects(effects: Effect[], ctx: EffectContext): Effect[] {
  return effects.filter(e => {
    const name = e.type === "lut" && e.enabled !== false ? lutName(e.params) : undefined;
    return !name || lutToDraw(name, ctx) !== null;
  });
}

function exposureFilter(exposure: number, black = 0): string | undefined {
  const e = clamp(exposure, -3, 3);
  const b = clamp(black, -1, 1);
  if (Math.abs(e) < 1e-4 && Math.abs(b) < 1e-4) return undefined;
  return `exposure=exposure=${fnum(e)}${Math.abs(b) >= 1e-4 ? `:black=${fnum(b)}` : ""}`;
}

function whiteBalanceFilters(warmth: number, tint: number, kelvin: number | undefined, ctx: EffectContext): string[] {
  const out: string[] = [];
  if (kelvin !== undefined && Number.isFinite(kelvin)) {
    const k = clamp(kelvin, 1000, 40000);
    if (Math.abs(k - 6500) >= 1) out.push(`colortemperature=temperature=${fnum(k)}:pl=1`);
  }
  const w = clamp(warmth, -1, 1);
  const t = clamp(tint, -1, 1);
  if (Math.abs(w) >= 1e-4 || Math.abs(t) >= 1e-4) {
    // Positive warmth shifts toward amber (+R, -B); positive tint shifts toward magenta (+R, -G, +B).
    const r = clamp(w * 0.28 + t * 0.14, -1, 1);
    const g = clamp(-t * 0.28, -1, 1);
    const b = clamp(-w * 0.28 + t * 0.14, -1, 1);
    const edge = 0.75;
    const ends = [r * edge, g * edge, b * edge] as const;
    out.push(colorBalanceFilter({ shadows: ends, midtones: [r, g, b], highlights: ends }, ctx));
  }
  return out;
}

function shadowsHighlightsFilter(shadows: number, highlights: number, blacks = 0, whites = 0): string | undefined {
  const s = clamp(shadows, -1, 1);
  const h = clamp(highlights, -1, 1);
  const bl = clamp(blacks, -1, 1);
  const wh = clamp(whites, -1, 1);
  if (Math.abs(s) < 1e-4 && Math.abs(h) < 1e-4 && Math.abs(bl) < 1e-4 && Math.abs(wh) < 1e-4) return undefined;
  const x0 = bl < 0 ? clamp(-bl * 0.08, 0, 0.12) : 0;
  const y0 = bl > 0 ? clamp(bl * 0.08, 0, 0.12) : 0;
  const x1 = wh > 0 ? clamp(1 - wh * 0.08, 0.88, 1) : 1;
  const y1 = wh < 0 ? clamp(1 + wh * 0.08, 0.88, 1) : 1;
  const y25 = clamp(0.25 + s * 0.14 + bl * 0.04, Math.max(0.03, y0 + 0.02), 0.46);
  const y75 = clamp(0.75 + h * 0.14 + wh * 0.04, 0.54, Math.min(0.97, y1 - 0.02));
  const pts: string[] = [];
  if (x0 > 0) pts.push("0/0");
  pts.push(`${fnum(x0)}/${fnum(y0)}`, `0.25/${fnum(y25)}`, "0.5/0.5", `0.75/${fnum(y75)}`, `${fnum(x1)}/${fnum(y1)}`);
  if (x1 < 1) pts.push("1/1");
  return `curves=m='${pts.join(" ")}':interp=pchip`;
}

function rgbTriple(v: unknown): [number, number, number] | undefined {
  if (!Array.isArray(v) || v.length < 3) return undefined;
  return [clamp(num(v[0], 0), -1, 1), clamp(num(v[1], 0), -1, 1), clamp(num(v[2], 0), -1, 1)];
}

registerStaticVideo("grade", gradeFilter);

/** exposure { exposure | value | amount (-3..3 stops), black (-1..1) } */
registerStaticVideo("exposure", (p) => exposureFilter(pick(p, ["exposure", "value", "amount"], 0), pick(p, ["black"], 0)));

/** whiteBalance { warmth | temperature (-1..1), tint (-1..1), kelvin (1000..40000, 6500 neutral) } */
registerStaticVideo("whiteBalance", (p, ctx) => {
  const filters = whiteBalanceFilters(
    pick(p, ["warmth", "temperature"], 0),
    pick(p, ["tint"], 0),
    p.kelvin !== undefined ? num(p.kelvin, 6500) : undefined,
    ctx,
  );
  return filters.length ? filters : undefined;
});

/** shadowsHighlights { shadows (-1..1), highlights (-1..1), blacks (-1..1), whites (-1..1) } */
registerStaticVideo("shadowsHighlights", (p) =>
  shadowsHighlightsFilter(
    pick(p, ["shadows"], 0),
    pick(p, ["highlights"], 0),
    pick(p, ["blacks"], 0),
    pick(p, ["whites"], 0),
  ),
);

/** colorBalance { rs, gs, bs, rm, gm, bm, rh, gh, bh (-1..1) | shadows/midtones/highlights [r,g,b], preserveLightness } */
registerStaticVideo("colorBalance", (p, ctx) => {
  const s = rgbTriple(p.shadows);
  const m = rgbTriple(p.midtones);
  const h = rgbTriple(p.highlights);
  const rs = clamp(s ? s[0] : pick(p, ["rs"], 0), -1, 1);
  const gs = clamp(s ? s[1] : pick(p, ["gs"], 0), -1, 1);
  const bs = clamp(s ? s[2] : pick(p, ["bs"], 0), -1, 1);
  const rm = clamp(m ? m[0] : pick(p, ["rm"], 0), -1, 1);
  const gm = clamp(m ? m[1] : pick(p, ["gm"], 0), -1, 1);
  const bm = clamp(m ? m[2] : pick(p, ["bm"], 0), -1, 1);
  const rh = clamp(h ? h[0] : pick(p, ["rh"], 0), -1, 1);
  const gh = clamp(h ? h[1] : pick(p, ["gh"], 0), -1, 1);
  const bh = clamp(h ? h[2] : pick(p, ["bh"], 0), -1, 1);
  if ([rs, gs, bs, rm, gm, bm, rh, gh, bh].every(v => Math.abs(v) < 1e-4)) return undefined;
  if (p.preserveLightness !== false && p.pl !== false) {
    return colorBalanceFilter({ shadows: [rs, gs, bs], midtones: [rm, gm, bm], highlights: [rh, gh, bh] }, ctx);
  }
  return `colorbalance=rs=${fnum(rs)}:gs=${fnum(gs)}:bs=${fnum(bs)}:rm=${fnum(rm)}:gm=${fnum(gm)}:bm=${fnum(bm)}:rh=${fnum(rh)}:gh=${fnum(gh)}:bh=${fnum(bh)}`;
});

/**
 * color { brightness, contrast, saturation, gamma, exposure, black, warmth/temperature, kelvin, tint, shadows, highlights, blacks, whites }
 * Keeps the single `eq=...` pass when only eq parameters are given, and composes exposure, curves, eq, and white balance cleanly when extended grading params are present.
 */
registerStaticVideo("color", (p, ctx) => {
  const hasExtended = ["exposure", "black", "warmth", "temperature", "kelvin", "tint", "shadows", "highlights", "blacks", "whites"]
    .some(k => p[k] !== undefined);
  const brightness = clamp(pick(p, ["brightness"], 0), -1, 1);
  const contrast = clamp(pick(p, ["contrast"], 1), -1000, 1000);
  const saturation = clamp(pick(p, ["saturation"], 1), 0, 3);
  const gamma = clamp(pick(p, ["gamma"], 1), 0.1, 10);
  const eq = `eq=brightness=${fnum(brightness)}:contrast=${fnum(contrast)}:saturation=${fnum(saturation)}:gamma=${fnum(gamma)}`;
  if (!hasExtended) return eq;

  const filters: string[] = [];
  const exp = exposureFilter(pick(p, ["exposure"], 0), pick(p, ["black"], 0));
  if (exp) filters.push(exp);
  const curve = shadowsHighlightsFilter(
    pick(p, ["shadows"], 0),
    pick(p, ["highlights"], 0),
    pick(p, ["blacks"], 0),
    pick(p, ["whites"], 0),
  );
  if (curve) filters.push(curve);
  const eqActive = Math.abs(brightness) >= 1e-4 || Math.abs(contrast - 1) >= 1e-4 || Math.abs(saturation - 1) >= 1e-4 || Math.abs(gamma - 1) >= 1e-4;
  if (eqActive) filters.push(eq);
  filters.push(...whiteBalanceFilters(
    pick(p, ["warmth", "temperature"], 0),
    pick(p, ["tint"], 0),
    p.kelvin !== undefined ? num(p.kelvin, 6500) : undefined,
    ctx,
  ));
  return filters.length ? filters : eq;
});

/** sharpen { amount } 0..5 via unsharp */
registerStaticVideo("sharpen", (p) => `unsharp=la=${fnum(clamp(pick(p, ["amount", "value"], 1), -2, 5))}`);

const lutInterpolations = new Set(["nearest", "trilinear", "tetrahedral", "pyramid", "prism", "0", "1", "2", "3", "4"]);

/** lut { file } (.cube/.3dl, relative to mediaRoot or a trusted style guide root), { interp } optional */
registerStaticVideo("lut", (p, ctx) => {
  const file = lutName(p);
  if (!file) {
    ctx.warn('lut effect without a "file" parameter ignored');
    return undefined;
  }
  const mode = typeof p.interp === "number" ? String(p.interp) : p.interp;
  if (mode !== undefined && !(typeof mode === "string" && lutInterpolations.has(mode))) {
    throw new Error("Invalid LUT interpolation");
  }
  const abs = lutToDraw(file, ctx);
  if (abs === null) return undefined;
  if (!abs) throw new Error("LUT file must be a file inside the project media or style guides directory");
  const interp = mode === undefined ? "" : `:interp=${mode}`;
  return `lut3d=file=${escapeFilterPath(abs)}${interp}`;
});

/**
 * What converts a Log picture to ordinary BT.709 colour (`logConversion.ts`). The table is applied in RGB. From there
 * FFmpeg would go back to the camera's own matrix, often the wider BT.2020, in a video that says it is BT.709.
 */
export function logConversionFilters(conversion: LogConversion | undefined): string[] {
  return conversion ? [`lut3d=file=${escapeFilterPath(logLutFile(conversion))}:interp=tetrahedral`, "setparams=colorspace=bt709"] : [];
}

/**
 * fromLog { curve, gamut }: a camera Log picture converted to ordinary colour with its maker's published curve. The
 * graph puts a clip's conversion first, before its other effects, and a file that names its curve is converted without
 * one (`clipLogConversion`); here, outside a clip, the curve must be given.
 */
registerStaticVideo("fromLog", (p, ctx) => {
  const conversion = logConversionFromParams(p);
  if (!conversion) {
    ctx.warn(`fromLog effect with a curve or gamut Scarlet doesn't know (${JSON.stringify(p.curve ?? null)}, ${JSON.stringify(p.gamut ?? null)}) ignored`);
    return undefined;
  }
  return logConversionFilters(conversion);
});

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

/** denoise { amount (dB reduction, default 12), noiseFloor (dBFS, default -25) } */
registerEffect("denoise", "audio", (p) => {
  const nr = clamp(pick(p, ["amount", "nr"], 12), 0.01, 97);
  const nf = clamp(pick(p, ["noiseFloor", "nf"], -25), -80, -20);
  return `afftdn=nr=${fnum(nr)}:nf=${fnum(nf)}`;
});

/**
 * voiceCleanup { mix (0–1, default 1) }: the voice separated from the noise and the room by a speech model (FFmpeg's
 * arnndn with a bundled RNNoise model). mix is how much of the cleaned sound plays, the rest the sound as recorded.
 * The model hears in 480-sample frames at 48 kHz and plays each one a frame late: 10 ms.
 */
registerEffect("voiceCleanup", "audio", (p) => {
  const mix = clamp(pick(p, ["mix", "amount"], 1), 0, 1);
  return `arnndn=m=${escapeFilterPath(voiceModelFile())}${mix < 1 ? `:mix=${fnum(mix)}` : ""}`;
}, 480 / 48000);

/** Downward expansion below threshold. rangeDb caps attenuation to retain room tone. */
registerEffect("expander", "audio", (p) => {
  const threshold = dbToLinear(clamp(pick(p, ["thresholdDb", "threshold"], -45), -96, 0));
  const range = dbToLinear(clamp(pick(p, ["rangeDb"], -12), -96, 0));
  return [
    "agate=mode=downward",
    `threshold=${fnum(threshold)}`,
    `range=${fnum(range)}`,
    `ratio=${fnum(clamp(pick(p, ["ratio"], 2), 1, 20))}`,
    `attack=${fnum(clamp(pick(p, ["attack", "attackMs"], 5), 0.01, 9000))}`,
    `release=${fnum(clamp(pick(p, ["release", "releaseMs"], 150), 0.01, 9000))}`,
  ].join(":");
});

/**
 * eq { highpass?: Hz, lowpass?: Hz, bands?: [{ frequency, gain (dB), width (Q, default 1) }] }
 * A single { frequency, gain } is accepted as a one-band shorthand.
 */
registerEffect("eq", "audio", (p, ctx) => {
  const out: string[] = [];
  if (p.highpass !== undefined) out.push(`highpass=f=${fnum(clamp(num(p.highpass, 80), 1, 20000))}`);
  if (p.lowpass !== undefined) out.push(`lowpass=f=${fnum(clamp(num(p.lowpass, 12000), 1, 20000))}`);
  const bands = Array.isArray(p.bands) ? p.bands : p.frequency !== undefined ? [p] : [];
  for (const b of bands as Array<Record<string, unknown>>) {
    const f = num(b.frequency ?? b.f, 0);
    if (!f) {
      ctx.warn("eq band without frequency ignored");
      continue;
    }
    out.push(`equalizer=f=${fnum(clamp(f, 1, 20000))}:t=q:w=${fnum(clamp(num(b.width ?? b.q, 1), 0.1, 100))}:g=${fnum(clamp(num(b.gain, 0), -40, 40))}`);
  }
  return out;
});

/**
 * highpass { frequency | freq | f (Hz, default 80), poles | p (1 or 2, default 2), width | q (Q, optional) }
 */
registerEffect("highpass", "audio", (p) => {
  const f = clamp(pick(p, ["frequency", "freq", "f"], 80), 1, 20000);
  const poles = pick(p, ["poles", "p"], 2) === 1 ? 1 : 2;
  const w = p.width !== undefined || p.q !== undefined ? `:t=q:w=${fnum(clamp(pick(p, ["width", "q"], 0.707), 0.1, 100))}` : "";
  return `highpass=f=${fnum(f)}:p=${poles}${w}`;
});

/**
 * lowpass { frequency | freq | f (Hz, default 12000), poles | p (1 or 2, default 2), width | q (Q, optional) }
 */
registerEffect("lowpass", "audio", (p) => {
  const f = clamp(pick(p, ["frequency", "freq", "f"], 12000), 1, 20000);
  const poles = pick(p, ["poles", "p"], 2) === 1 ? 1 : 2;
  const w = p.width !== undefined || p.q !== undefined ? `:t=q:w=${fnum(clamp(pick(p, ["width", "q"], 0.707), 0.1, 100))}` : "";
  return `lowpass=f=${fnum(f)}:p=${poles}${w}`;
});

/**
 * compressor { thresholdDb (default -18) | threshold (linear), ratio (default 3),
 *              attack | attackMs (default 20), release | releaseMs (default 250), makeupDb (default 0), knee (default 2.8) }
 */
registerEffect("compressor", "audio", (p) => {
  const threshold =
    p.threshold !== undefined ? clamp(num(p.threshold, 0.125), 0.001, 1) : clamp(dbToLinear(pick(p, ["thresholdDb"], -18)), 0.001, 1);
  const makeup = p.makeup !== undefined ? clamp(num(p.makeup, 1), 1, 64) : clamp(dbToLinear(pick(p, ["makeupDb"], 0)), 1, 64);
  return [
    `acompressor=threshold=${fnum(threshold)}`,
    `ratio=${fnum(clamp(pick(p, ["ratio"], 3), 1, 20))}`,
    `attack=${fnum(clamp(pick(p, ["attack", "attackMs"], 20), 0.01, 2000))}`,
    `release=${fnum(clamp(pick(p, ["release", "releaseMs"], 250), 0.01, 9000))}`,
    `makeup=${fnum(makeup)}`,
    `knee=${fnum(clamp(pick(p, ["knee"], 2.8), 1, 8))}`,
  ].join(":");
});

const limiterLimit = (p: Record<string, unknown>) =>
  p.limit !== undefined ? clamp(num(p.limit, 0.89), 0.0625, 1) : clamp(dbToLinear(pick(p, ["limitDb"], -1)), 0.0625, 1);

/**
 * limiter { limitDb (default -1) | limit (linear), attack ms, release ms }
 * The limiter looks ahead by its attack and plays the sound that much late: `latency` has it drop that lead and play
 * out its end, so a clip or a section starts on its sound and keeps its last milliseconds. With an attack longer than
 * a frame of the sound, it stamps the end it plays out with times that run backwards; the samples are in order, so
 * they are timed again by their count for the fades and levels that follow.
 */
registerEffect("limiter", "audio", (p) => {
  const limit = limiterLimit(p);
  return [
    `alimiter=limit=${fnum(limit)}:attack=${fnum(clamp(pick(p, ["attack", "attackMs"], 5), 0.1, 80))}:release=${fnum(clamp(pick(p, ["release", "releaseMs"], 50), 1, 8000))}:level=false:latency=true`,
    "asetpts=STARTPTS+N/SR/TB",
  ];
});

const loudnormTarget = (p: Record<string, unknown>) => ({
  i: clamp(pick(p, ["i", "I", "target"], -16), -70, -5), tp: clamp(pick(p, ["tp", "TP", "truePeak"], -1.5), -9, 0),
});

/**
 * loudnorm { i (LUFS, default -16), tp (dBTP, default -1.5), lra (LU, default 11), measured (LUFS) }
 * The whole video's loudness: `measured` is the integrated loudness of the sound that reaches it, measured over the
 * whole video once (`resolveLoudness`), and it plays as one gain that brings that to `i`, then a true-peak limit at
 * `tp` (the sound four times oversampled). One gain is the same in every section of playback and in the export,
 * which FFmpeg's single-pass loudnorm, rising and falling with the last few seconds, never is. LRA is accepted and
 * left alone: one gain doesn't change a loudness range. Without a measurement it is FFmpeg's single pass, as it was.
 */
registerEffect("loudnorm", "audio", (p, ctx) => {
  const { i, tp } = loudnormTarget(p);
  const lra = clamp(pick(p, ["lra", "LRA"], 11), 1, 50);
  if (typeof p.measured !== "number" || !Number.isFinite(p.measured)) return `loudnorm=I=${fnum(i)}:TP=${fnum(tp)}:LRA=${fnum(lra)}`;
  // Silence (BS.1770 gates out everything under -70 LUFS) is left at its level.
  const gain = p.measured > -70 ? i - p.measured : 0;
  const sr = ctx.sampleRate;
  return [
    ...(Math.abs(gain) >= 1e-4 ? [`volume=${fnum(gain, 3)}dB`] : []),
    ...(sr ? [`aresample=${sr * 4}`] : []),
    `alimiter=limit=${fnum(dbToLinear(tp))}:attack=${PEAK_LIMIT.attack}:release=${PEAK_LIMIT.release}:level=false:latency=true`,
    "asetpts=STARTPTS+N/SR/TB",
    ...(sr ? [`aresample=${sr}`] : []),
  ];
});

/** The loudness and peak the effects on a whole mix aim for. A normalizer sets both; a limiter only ever lowers the peak. */
export function soundTargets(effects: readonly Effect[]): { integratedLufs?: number; truePeakDbtp?: number } {
  const targets: { integratedLufs?: number; truePeakDbtp?: number } = {};
  for (const { type, params } of effects) {
    if (type === "limiter") {
      targets.truePeakDbtp = Math.min(targets.truePeakDbtp ?? 0, Math.round(200 * Math.log10(limiterLimit(params))) / 10);
    }
    if (type === "loudnorm") {
      const { i, tp } = loudnormTarget(params);
      Object.assign(targets, { integratedLufs: i, truePeakDbtp: tp });
    }
  }
  return targets;
}

/** deesser { intensity | amount (0..1, default 0.5), max (0..1, default 0.5), frequency (0..1, default 0.5) } */
registerEffect("deesser", "audio", (p) => {
  const intensity = clamp(pick(p, ["intensity", "amount", "strength"], 0.5), 0, 1);
  const max = clamp(pick(p, ["max", "maxReduction"], 0.5), 0, 1);
  const freq = clamp(pick(p, ["frequency", "freq"], 0.5), 0, 1);
  return `deesser=i=${fnum(intensity)}:m=${fnum(max)}:f=${fnum(freq)}:s=o`;
});

/** declick { window (10..100 ms, default 55), overlap (50..95 %, default 75), threshold (1..100, default 2) } */
registerEffect("declick", "audio", (p) => {
  const w = clamp(pick(p, ["window", "w"], 55), 10, 100);
  const o = clamp(pick(p, ["overlap", "o"], 75), 50, 95);
  const t = clamp(pick(p, ["threshold", "t", "strength"], 2), 1, 100);
  return `adeclick=w=${fnum(w)}:o=${fnum(o)}:t=${fnum(t)}`;
});

/**
 * pan { value | pan (-1 left .. 0 center .. 1 right) } — smooth stereo balance.
 * The sound is made stereo first: the balance reads a left and a right, and a mono microphone has only the one
 * channel, so its right side would be silence.
 */
registerEffect("pan", "audio", (p) => {
  const v = clamp(pick(p, ["value", "pan", "balance"], 0), -1, 1);
  if (Math.abs(v) < 1e-4) return undefined;
  const left = v <= 0 ? 1 : Math.cos((v * Math.PI) / 2);
  const right = v >= 0 ? 1 : Math.cos((-v * Math.PI) / 2);
  return ["aformat=channel_layouts=stereo", `pan=stereo|c0=${fnum(left, 4)}*c0|c1=${fnum(right, 4)}*c1`];
});

/** reverb { mix | amount (0..1, default 0.3), decay (0.1..0.9, default 0.4), delay (20..500 ms, default 60) } */
registerEffect("reverb", "audio", (p) => {
  const mix = clamp(pick(p, ["mix", "amount", "wet"], 0.3), 0.01, 1);
  const decay = clamp(pick(p, ["decay"], 0.4), 0.05, 0.9);
  const delay = clamp(pick(p, ["delay", "delayMs"], 60), 15, 500);
  const d2 = Math.min(1000, Math.round(delay * 1.8));
  const k1 = clamp(decay * mix, 0.05, 0.9);
  const k2 = clamp(decay * 0.6 * mix, 0.02, 0.8);
  return `aecho=0.8:0.88:${fnum(delay)}|${fnum(d2)}:${fnum(k1)}|${fnum(k2)}`;
});
