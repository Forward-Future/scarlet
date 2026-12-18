import type { EffectContext } from "./effects.js";
import { escapeFilterPath } from "./filterPath.js";
import { cubeFile } from "./grade.js";

type RGB = readonly [red: number, green: number, blue: number];

/** How far red, green and blue move in the shadows, midtones and highlights, each -1 to 1. */
export interface ColorBalance { shadows: RGB; midtones: RGB; highlights: RGB }

const unit = (x: number) => Math.min(1, Math.max(0, x));

/**
 * One pixel, 0 to 1, as FFmpeg's `colorbalance` moves it while keeping its lightness. FFmpeg itself takes all colour
 * from a pixel that ends with a channel at 0 or full, so a touch of warmth turned a deep red grey.
 */
export function balancePixel({ shadows, midtones, highlights }: ColorBalance, rgb: readonly number[]): number[] {
  const light = Math.max(...rgb) + Math.min(...rgb);
  const above = (x: number) => unit(4 * x + 0.5);
  const low = above(0.333 - light), middle = above(light - 0.333) * above(0.667 - light), high = above(light - 0.667);
  const moved = rgb.map((x, i) => unit(x + 0.7 * (shadows[i]! * low + midtones[i]! * middle + highlights[i]! * high)));
  const back = (light - Math.max(...moved) - Math.min(...moved)) / 2;
  return moved.map(x => unit(x + back));
}

/** `colorbalance` with its lightness kept, as a table FFmpeg can apply. */
export function colorBalanceFilter(balance: ColorBalance, ctx: EffectContext): string {
  return `lut3d=file=${escapeFilterPath(cubeFile("balance", balance, rgb => balancePixel(balance, rgb), ctx))}:interp=tetrahedral`;
}
