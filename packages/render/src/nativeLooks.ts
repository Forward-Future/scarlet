/**
 * Colour changes the GPU helper makes itself, by looking each pixel up in a table (`look.ts`): a clip's adjustments, a
 * camera's Log curve, a phone's HDR, or just samples that aren't an ordinary video's.
 */
import { statSync } from "node:fs";
import type { Effect, MediaAsset } from "@scarlet/timeline";
import { effectKind, isBlur, isTonal, logConversionFilters, resolveLutFile } from "./effects.js";
import { toneMapFilters } from "./hdr.js";
import { clipLogConversion } from "./logConversion.js";
import { lookFile, lookFilters, type SampleColor } from "./look.js";
import { drawableLut } from "./lutFile.js";

/** Whether the helper here has tables, and blurs, mixes and fades layers: everywhere but on a Mac with an Intel chip, where nobody has tried it. */
export const nativeLooks = () => process.platform !== "darwin" || process.arch === "arm64";

export const changesPicture = (effect: Effect) => effect.enabled !== false && effectKind(effect.type) !== "audio";

interface LutPlaces { mediaRoot: string; lutRoots?: readonly string[] }

/** Whether the helper may colour a clip from a table, blur it or mirror it for an effect. The sections it does that in have cache keys of their own. */
export function usesLook(effects: readonly Effect[], asset: MediaAsset | undefined) {
  if (!nativeLooks()) return false;
  const shown = effects.filter(changesPicture), others = shown.filter(({ type }) => !isBlur(type) && type !== "flip");
  if (shown.length && !others.length && !asset?.color) return true;
  return asset?.kind === "video" &&
    others.every(({ type, params }) => (isTonal(type) && !params.mask && !params.qualifier) || type === "fromLog") &&
    (others.length > 0 || (!!asset.color && asset.color.hdr !== "pq"));
}

/**
 * A recording's colour adjustments as the filters of one table, its camera's Log curve first, as the graph has them.
 * Undefined where FFmpeg has to draw them.
 */
export function clipFilters(asset: MediaAsset, effects: readonly Effect[], places: LutPlaces): string[] | undefined {
  const own = effects.find(effect => effect.type === "fromLog"), hdr = asset.color?.hdr;
  const log = hdr ? undefined : clipLogConversion(asset.color, effects);
  let warned = !!own && own.enabled !== false && !log && !hdr;
  try {
    const filters = lookFilters(effects.filter(effect => effect.type !== "fromLog"), { ...places, warn: () => { warned = true; } });
    // The graph says what it leaves out, and why a LUT can't be used.
    return warned || !filters ? undefined : [...logConversionFilters(log), ...filters];
  } catch { return undefined; }
}

/**
 * A LUT's file and what it holds now. Undefined when there is none, or it holds no LUT: a clip plays without either.
 * One now drawn from a plain copy (`drawableLut`) was drawn in wrong colours before, so only the pictures with it are set apart.
 */
export function lutStamp(name: string, { mediaRoot, lutRoots }: LutPlaces) {
  const file = resolveLutFile(name, mediaRoot, lutRoots), drawn = file && drawableLut(file);
  const info = drawn && statSync(file, { throwIfNoEntry: false });
  return info ? [file, info.size, info.mtimeMs, info.ctimeMs, ...(drawn !== file ? ["plain"] : [])] : undefined;
}

/** The file with the table for a clip's filters, over the samples its recording holds. */
export async function clipLook(filters: readonly string[], samples: SampleColor, { asset, effects, ffmpegPath, ...places }:
  LutPlaces & { asset: MediaAsset; effects: readonly Effect[]; ffmpegPath?: string }) {
  const luts = effects.filter(effect => effect.enabled !== false && effect.type === "lut")
    .map(({ params }) => lutStamp(String(typeof params.file === "string" ? params.file : params.path), places));
  const color = samples.transfer === "arib-std-b67"
    ? { ...samples, toneMap: await toneMapFilters("hlg", ffmpegPath, asset.color?.sdrLook) } : samples;
  return lookFile(filters, color, { ffmpegPath, stamp: luts.length ? JSON.stringify(luts) : undefined });
}
