import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HdrTransfer } from "./hdr.js";
import { escapeFilterPath } from "./filterPath.js";

type Transfer = HdrTransfer | "sdr";
type RGB = [number, number, number];

export function transferTag(transfer: Transfer) {
  return transfer === "hlg" ? "arib-std-b67" : transfer === "pq" ? "smpte2084" : "bt709";
}

// ITU-R BT.2100. Work in display light (cd/m²), with a 1000-nit HLG display and 203-nit SDR graphics white.
const a = 0.17883277, b = 1 - 4 * a, c = 0.5 - a * Math.log(4 * a);
const m1 = 2610 / 16384, m2 = 2523 / 32, c1 = 3424 / 4096, c2 = 2413 / 128, c3 = 2392 / 128;
const luma = ([r, g, b]: RGB) => 0.2627 * r + 0.678 * g + 0.0593 * b;

/** A phone whose own screen shows its HLG video unlike BT.2408's SDR, and whose look Scarlet matches for its recordings. */
export type SdrLook = "samsung" | "iphone";

/**
 * How an HLG picture becomes SDR: the nits SDR white stands for, the peak in units of that white, and the roll-off.
 * By default as BT.2408 pairs them: HLG's reference white (75%, 203 nits on its 1000-nit reference display) becomes SDR
 * white, and a Möbius roll-off from half of it reaches white at the 1000-nit peak. Read with SDR white at 100 nits
 * instead, phone HLG came out about a stop bright, with blown highlights and pink skin.
 * A Samsung phone shows its own HLG darker, with headroom above that white: SDR white at 400 nits and Hable's curve to
 * the peak. On a Samsung clip of a face against a bright window, that brought skin within a few code values of the
 * phone's own rendering of the moment, where BT.2408's left it about 70 values bright and the window blown. Footage made
 * to BT.2408 comes out about 30% darker that way, with its white grey, so only Samsung's own recordings get it.
 */
export function hlgToSdr(look?: SdrLook): { white: number; peak: number; knee?: number } {
  return look === "samsung" ? { white: 400, peak: 1000 / 400 } : { white: 203, peak: 1000 / 203, knee: 0.5 };
}

/** Hable's filmic curve, scaled as FFmpeg's `tonemap=hable` scales it, so `peak` reaches SDR white. */
function hable(x: number, peak: number) {
  const curve = (v: number) => (v * (v * 0.15 + 0.05) + 0.004) / (v * (v * 0.15 + 0.5) + 0.06) - 0.02 / 0.3;
  return curve(x) / curve(peak);
}

/** Unchanged up to the knee, then a unit-slope join that reaches SDR white at `peak`. */
function mobius(x: number, knee: number, peak: number) {
  const delta = x - knee;
  return delta <= 0 ? x : knee + delta / (1 + delta * (1 / (1 - knee) - 1 / (peak - knee)));
}

function decode(x: number, source: Transfer) {
  if (source === "sdr") return 203 * x ** 2.4;
  if (source === "hlg") return x <= 0.5 ? x * x / 3 : (Math.exp((x - c) / a) + b) / 12;
  const y = x ** (1 / m2);
  return 10000 * (Math.max(y - c1, 0) / (c2 - c3 * y)) ** (1 / m1);
}

function to709([r, g, blue]: RGB): RGB {
  return [
    1.660491 * r - 0.587641 * g - 0.07285 * blue,
    -0.12455 * r + 1.1329 * g - 0.00835 * blue,
    -0.018151 * r - 0.100579 * g + 1.11873 * blue,
  ];
}

// Encode iPhone HLG-to-SDR movie values for Apple's HDTV profile (gamma 1/1.96 with a linear toe).
const IPHONE_TOE = 0.003;
const IPHONE_SLOPE = 17.2;
const IPHONE_GAMMA = 1.96;
const IPHONE_TOE_CODE = Number((IPHONE_TOE * IPHONE_SLOPE).toFixed(6));

// Invert Apple's HDTV movie curve back to linear light, then encode with the sRGB transfer.
// Unnamed PNG and JPEG stills are decoded as sRGB by browsers, image viewers and colour readers.
const IPHONE_TO_SRGB = `st(0,if(lt(val/maxval,${IPHONE_TOE_CODE}),val/(maxval*${IPHONE_SLOPE}),pow(val/maxval,${IPHONE_GAMMA})));` +
  "maxval*if(lte(ld(0),0.0031308),ld(0)*12.92,1.055*pow(ld(0),1/2.4)-0.055)";

/** RGB-plane filter that moves iPhone SDR movie codes (gamma 1/1.96) to sRGB for still images. */
export const IPHONE_STILL_RGB_FILTER = `lutrgb=r='${IPHONE_TO_SRGB}':g='${IPHONE_TO_SRGB}':b='${IPHONE_TO_SRGB}'`;

/**
 * Convert an iPhone HLG clip's SDR movie codes (encoded for Apple's 1/1.96 HDTV video profile) to sRGB for still
 * images (PNG/JPEG frames, thumbnails and inspection sheets), which viewers and colour readers decode as sRGB.
 * `when` names the pictures to convert among those that pass, for a sheet with other footage on it too.
 */
export function stillLookFilters(look?: SdrLook, when?: string): string[] {
  if (look !== "iphone") return [];
  return [
    "scale=in_color_matrix=bt709:out_range=pc",
    "format=gbrp16le|gbrap16le",
    when ? `${IPHONE_STILL_RGB_FILTER}:enable='${when}'` : IPHONE_STILL_RGB_FILTER,
    "scale=out_color_matrix=bt709:out_range=tv",
    "format=yuv420p|yuva420p",
    "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
  ];
}

function convert(rgb: RGB, source: Transfer, target: Transfer, look?: SdrLook) {
  let [r, g, blue] = rgb;
  if (source === "hlg" && target === "sdr") {
    if (look === "iphone") {
      // Approximate AVFoundation forceSDR on a BT.2020 HLG colour grid. Neutral values follow
      // scene light ^ 0.35. Share the gain between channels before changing primaries to keep hues.
      const level = (Math.max(...rgb) + luma(rgb)) / 2;
      const gain = level > 0 ? level ** (0.35 * 2.4 - 1) : 0;
      // Encode for a tagged Rec.709 movie. Approximate Apple’s HDTV profile (gamma 1.96 with a linear toe).
      return to709(rgb).map(v => {
        const light = Math.min(1, Math.max(0, v * gain));
        return light < IPHONE_TOE ? light * IPHONE_SLOPE : light ** (1 / IPHONE_GAMMA);
      });
    }
    // Match FFmpeg zscale's approximate-gamma path, which applies the display exponent per channel.
    r = 1000 * r ** 1.2;
    g = 1000 * g ** 1.2;
    blue = 1000 * blue ** 1.2;
  } else if (source === "hlg") {
    const gain = 1000 * luma(rgb) ** 0.2;
    r *= gain;
    g *= gain;
    blue *= gain;
  } else if (source === "sdr") {
    // Linear BT.709 to BT.2020.
    r = 0.627404 * rgb[0] + 0.329283 * rgb[1] + 0.043313 * rgb[2];
    g = 0.069097 * rgb[0] + 0.91954 * rgb[1] + 0.011363 * rgb[2];
    blue = 0.016391 * rgb[0] + 0.088013 * rgb[1] + 0.895596 * rgb[2];
  }
  if (target === "sdr") {
    // Linear BT.2020 to BT.709, then the same roll-off as the zscale path, with one gain to preserve hue.
    // PQ: SDR white at 100 nits, and Möbius from 0.3 to white at 10 (1000 nits).
    const { white, peak: top, knee } = source === "hlg" ? hlgToSdr(look) : { white: 100, peak: 10, knee: 0.3 };
    const light = to709([r, g, blue]).map(v => Math.max(0, v / white));
    const peak = Math.max(...light);
    const gain = !peak ? 1 : (knee === undefined ? hable(peak, top) : mobius(peak, knee, top)) / peak;
    return light.map(v => Math.min(1, v * gain) ** (1 / 2.4));
  }
  if (target === "pq") return [r, g, blue].map(v => {
    const y = (v / 10000) ** m1;
    return ((c1 + c2 * y) / (1 + c3 * y)) ** m2;
  });
  const gain = Math.max(1e-12, luma([r, g, blue]) / 1000) ** (-1 / 6) / 1000;
  return [r, g, blue].map(v => {
    const y = Math.min(1, v * gain);
    return y <= 1 / 12 ? Math.sqrt(3 * y) : a * Math.log(12 * y - b) + c;
  });
}

let directory: string | undefined;
function conversionFile(source: Transfer, target: Transfer, look?: SdrLook) {
  // One private directory per engine. Synchronous publication keeps two simultaneous requests from reading a partial LUT.
  if (!directory || !existsSync(directory)) {
    const created = mkdtempSync(join(tmpdir(), `scarlet-hdr-${process.pid}-`));
    directory = created;
    process.once("exit", () => {
      try { rmSync(created, { recursive: true, force: true }); } catch { /* The OS can clear a busy temporary file. */ }
    });
  }
  const file = join(directory, [source, look, target].filter(Boolean).join("-") + ".cube");
  if (existsSync(file)) return file;
  const size = 33;
  const values = Array.from({ length: size }, (_, i) => decode(i / (size - 1), source));
  const lines = ["LUT_3D_SIZE " + size];
  for (const blue of values) for (const green of values) for (const red of values) {
    lines.push(convert([red, green, blue], source, target, look).map(x => x.toFixed(7)).join(" "));
  }
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

/**
 * Convert only differing transfers. Keep alpha for overlays, and specify the YUV matrix on both sides of RGB. `look`
 * says how an HLG picture becomes SDR (`hlgToSdr`).
 */
export function convertTransfer(source: Transfer, target: Transfer, alpha = false, look?: SdrLook): string[] {
  if (source === target) return [];
  const matrix = target === "sdr" ? "bt709" : "bt2020nc";
  const primaries = target === "sdr" ? "bt709" : "bt2020";
  return [
    source === "sdr" ? "scale=out_range=pc" : "scale=in_color_matrix=bt2020:out_range=pc",
    alpha ? "format=gbrap16le" : "format=gbrp16le",
    "lut3d=file=" + escapeFilterPath(conversionFile(source, target, source === "hlg" && target === "sdr" ? look : undefined)) + ":interp=tetrahedral",
    "setparams=color_primaries=" + primaries + ":color_trc=" + transferTag(target),
    "scale=out_color_matrix=" + (target === "sdr" ? "bt709" : "bt2020") + ":out_range=tv",
    target === "sdr" ? "format=yuv420p" : alpha ? "format=yuva420p10le" : "format=yuv420p10le",
    "setparams=range=tv:colorspace=" + matrix + ":color_primaries=" + primaries + ":color_trc=" + transferTag(target),
  ];
}
