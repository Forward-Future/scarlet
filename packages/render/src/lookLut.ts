/**
 * A colour look as a LUT, from the plain settings an editor's words come down to: "warm and soft" is warmth up and
 * contrast down; "teal and orange" is a cool tint in the shadows and a warm one in the highlights; "faded film" lifts
 * the blacks. The model picks the settings from what the editor said in chat, and the LUT goes on clips like any other.
 *
 * The look works on an ordinary BT.709 picture: exposure and white balance in linear light, then contrast as an S-curve
 * about mid grey, shadows and highlights, saturation, split toning and fade on the signal. 0 and 1 stay where they are
 * unless exposure or fade moves them. With `fromLog`, the camera's conversion comes first, so one LUT both converts
 * and grades, as a camera LUT with a look baked in does.
 */
import { convertLogPixel, type LogConversion } from "./logConversion.js";

export interface LookTint { /** Hue in degrees: 0 red, 30 orange, 60 yellow, 120 green, 180 cyan/teal, 240 blue, 300 magenta. */ hue: number; /** 0–1. */ amount: number }

export interface Look {
  /** Stops brighter (+) or darker (−), −2 to 2. */
  exposure?: number;
  /** −1 (flat, soft) to 1 (punchy). */
  contrast?: number;
  /** 0 (black and white) to 2; 1 as it is. */
  saturation?: number;
  /** −1 (cool, blue) to 1 (warm, amber). */
  warmth?: number;
  /** −1 (green) to 1 (magenta). */
  tint?: number;
  /** −1 to 1: darker or lighter dark tones, leaving black. */
  shadows?: number;
  /** −1 to 1: darker or lighter bright tones, leaving white. */
  highlights?: number;
  /** 0 to 0.3: blacks lifted to a matte grey, as faded film. */
  fade?: number;
  /** A colour laid into the dark tones. */
  shadowTint?: LookTint;
  /** A colour laid into the bright tones. */
  highlightTint?: LookTint;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : 0));

/** A look with every setting inside its range, and those that change nothing left out. */
export function normalizeLook(look: Look): Look {
  const tint = (t: LookTint | undefined) => t && t.amount > 0 ? { hue: ((t.hue % 360) + 360) % 360, amount: clamp(t.amount, 0, 1) } : undefined;
  const out: Look = {
    exposure: clamp(look.exposure ?? 0, -2, 2), contrast: clamp(look.contrast ?? 0, -1, 1), saturation: clamp(look.saturation ?? 1, 0, 2),
    warmth: clamp(look.warmth ?? 0, -1, 1), tint: clamp(look.tint ?? 0, -1, 1), shadows: clamp(look.shadows ?? 0, -1, 1),
    highlights: clamp(look.highlights ?? 0, -1, 1), fade: clamp(look.fade ?? 0, 0, 0.3),
    shadowTint: tint(look.shadowTint), highlightTint: tint(look.highlightTint),
  };
  const neutral: Record<string, unknown> = { exposure: 0, contrast: 0, saturation: 1, warmth: 0, tint: 0, shadows: 0, highlights: 0, fade: 0 };
  for (const key of Object.keys(out) as Array<keyof Look>) if (out[key] === undefined || out[key] === neutral[key]) delete out[key];
  return out;
}

const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** The fully saturated colour of a hue, less its own grey, so it tints without brightening. */
function hueOffset(hue: number): [number, number, number] {
  const k = (n: number) => (n + hue / 60) % 6;
  const channel = (n: number) => 1 - Math.max(0, Math.min(k(n), 4 - k(n), 1));
  const rgb: [number, number, number] = [channel(5), channel(3), channel(1)];
  const grey = luma(...rgb);
  return [rgb[0] - grey, rgb[1] - grey, rgb[2] - grey];
}

/** One RGB of picture signal (0–1) through a look. */
export function lookPixel(look: Look, input: readonly [number, number, number], fromLog?: LogConversion): [number, number, number] {
  let [r, g, b] = fromLog ? convertLogPixel(fromLog, input) : input;
  // Light: exposure and white balance, keeping brightness as it was through the balance.
  let lin = [r, g, b].map(v => Math.max(0, v) ** 2.4) as [number, number, number];
  const gain = 2 ** (look.exposure ?? 0);
  const w = look.warmth ?? 0, t = look.tint ?? 0;
  const balanced: [number, number, number] = [lin[0] * gain * (1 + 0.18 * w + 0.06 * t), lin[1] * gain * (1 - 0.1 * t), lin[2] * gain * (1 - 0.18 * w + 0.06 * t)];
  const before = luma(...lin) * gain, after = luma(...balanced);
  lin = after > 0 ? balanced.map(v => v * before / after) as [number, number, number] : balanced;
  [r, g, b] = lin.map(v => Math.min(1, v) ** (1 / 2.4)) as [number, number, number];

  // Signal: contrast about mid grey, then shadows and highlights.
  const pivot = 0.45, p = 2 ** (look.contrast ?? 0), s = look.shadows ?? 0, h = look.highlights ?? 0;
  const tone = (v: number) => {
    let x = v <= pivot ? pivot * (v / pivot) ** p : 1 - (1 - pivot) * ((1 - v) / (1 - pivot)) ** p;
    x += s * 0.6 * x * (1 - x) ** 2 + h * 0.6 * x * x * (1 - x);
    return x;
  };
  [r, g, b] = [tone(r), tone(g), tone(b)];

  const sat = look.saturation ?? 1, y = luma(r, g, b);
  [r, g, b] = [y + (r - y) * sat, y + (g - y) * sat, y + (b - y) * sat];

  for (const [tint, weight] of [[look.shadowTint, (1 - y) ** 2], [look.highlightTint, y ** 2]] as const) {
    if (!tint) continue;
    const [dr, dg, db] = hueOffset(tint.hue), k = 0.25 * tint.amount * weight;
    [r, g, b] = [r + dr * k, g + dg * k, b + db * k];
  }

  const fade = look.fade ?? 0;
  return [r, g, b].map(v => clamp(fade + clamp(v, 0, 1) * (1 - fade), 0, 1)) as [number, number, number];
}

/** A look as a `.cube` LUT's text, red changing fastest. */
export function lookLutText(look: Look, name: string, fromLog?: LogConversion, size = 33): string {
  const lines = [`TITLE "${name.replace(/"/g, "'")}"`, "# Made by Scarlet from a look: " + JSON.stringify({ ...normalizeLook(look), ...fromLog && { fromLog } }),
    `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  const n = normalizeLook(look);
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    lines.push(lookPixel(n, [r / (size - 1), g / (size - 1), b / (size - 1)], fromLog).map(v => v.toFixed(6)).join(" "));
  }
  return lines.join("\n") + "\n";
}

