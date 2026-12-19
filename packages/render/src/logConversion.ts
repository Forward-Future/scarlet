/**
 * Camera Log to ordinary colour. A camera that records in Log keeps a flat, grey picture that holds more of the scene;
 * each maker publishes the curve and the colour gamut it records in, so the conversion back to normal BT.709 colour is
 * a matter of maths, not taste, and Scarlet does it the way it tone-maps HDR. The look laid on top stays the model's.
 *
 * The conversion is a 3D LUT built here from the published formulas: Log signal to scene light (18% grey at 0.18),
 * the camera's gamut to BT.709 primaries, then a filmic tone curve that puts 18% grey at about 42% and rolls the
 * highlights a Log camera keeps (several stops above white) smoothly into range, encoded for a BT.1886 screen. A LUT
 * on Log input is accurate at 33 points, since a Log signal already spreads the scene's stops evenly.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Effect } from "@scarlet/timeline";
import { engineTempFolder } from "./engineTemp.js";
import { logName, type PictureColor } from "./hdr.js";
import { renameWithRetrySync } from "./heldFile.js";
import { probeMedia, unnamedFileMatrix, type ProbeResult } from "./probe.js";

/** Bumped when a conversion's maths changes, so pictures cached from Log footage are made again. */
export const LOG_CONVERSION_REVISION = 2;

export type LogCurveId = "slog" | "slog2" | "slog3" | "applelog" | "vlog" | "clog" | "clog2" | "clog3" | "nlog" | "flog" | "flog2" | "logc3" | "logc4" | "dlog";
export type GamutId = "rec709" | "rec2020" | "sgamut3" | "sgamut3cine" | "vgamut" | "cinemagamut" | "awg3" | "awg4" | "dgamut";

/** A Log picture's curve and gamut: what converting it takes. */
export interface LogConversion { curve: LogCurveId; gamut: GamutId }

const pow10 = (x: number) => 10 ** x;

/**
 * Each curve's decoding, from the signal as FFmpeg hands it to a filter in RGB (`r`: 0 at legal black, code 64 of
 * 1023, and 1 at legal white, code 940) to scene light. Makers write theirs on the 10-bit code value (`cv`), on the
 * code value over 1023 (`n`), or on the legal-range signal (`r`), and each is used as published.
 */
const cvOf = (r: number) => 64 + 876 * r;
const nOf = (r: number) => cvOf(r) / 1023;

function slog(x: number) {
  const linear = x >= 0.030001222851889303 ? pow10((x - 0.616596 - 0.03) / 0.432699) - 0.037584 : (x - 0.030001222851889303) / 5;
  return linear * 0.9;
}

const LOG_C4 = (() => {
  const a = (2 ** 18 - 16) / 117.45, b = (1023 - 95) / 1023, c = 95 / 1023;
  const s = (7 * Math.LN2 * 2 ** (7 - 14 * c / b)) / (a * b), t = (2 ** (14 * (-c / b) + 6) - 64) / a;
  return { a, b, c, s, t };
})();

interface Curve { name: string; gamut: GamutId; decode(r: number): number }

export const LOG_CURVES: Record<LogCurveId, Curve> = {
  // Sony S-Log, S-Log2 and S-Log3 technical summaries.
  slog: { name: "S-Log", gamut: "sgamut3", decode: slog },
  slog2: { name: "S-Log2", gamut: "sgamut3", decode: r => 219 * slog(r) / 155 },
  slog3: { name: "S-Log3", gamut: "sgamut3cine", decode: r => {
    const cv = cvOf(r);
    return cv >= 171.2102946929 ? pow10((cv - 420) / 261.5) * 0.19 - 0.01 : (cv - 95) * 0.01125 / (171.2102946929 - 95);
  } },
  // Apple Log Profile white paper (2023).
  applelog: { name: "Apple Log", gamut: "rec2020", decode: p => {
    const R0 = -0.05641088, Rt = 0.01, c = 47.28711236, b = 0.00964052, g = 0.08550479, B = 0.69336945;
    const Pt = c * (Rt - R0) ** 2;
    return p >= Pt ? 2 ** ((p - B) / g) - b : p >= 0 ? Math.sqrt(p / c) + R0 : R0;
  } },
  // Panasonic V-Log/V-Gamut reference manual.
  vlog: { name: "V-Log", gamut: "vgamut", decode: r => {
    const n = nOf(r);
    return n < 0.181 ? (n - 0.125) / 5.6 : pow10((n - 0.598206) / 0.241514) - 0.00873;
  } },
  // Canon Log, Canon Log 2 and Canon Log 3 (Canon's published transfer functions).
  clog: { name: "C-Log", gamut: "rec709", decode: x => 0.9 * (x < 0.0730597
    ? -(pow10((0.0730597 - x) / 0.529136) - 1) / 10.1596 : (pow10((x - 0.0730597) / 0.529136) - 1) / 10.1596) },
  clog2: { name: "C-Log2", gamut: "cinemagamut", decode: x => 0.9 * (x < 0.035388128
    ? -(pow10((0.035388128 - x) / 0.281863093) - 1) / 87.09937546 : (pow10((x - 0.035388128) / 0.281863093) - 1) / 87.09937546) },
  clog3: { name: "C-Log3", gamut: "cinemagamut", decode: x => 0.9 * (x < 0.097465473
    ? -(pow10((0.12783901 - x) / 0.36726845) - 1) / 14.98325
    : x <= 0.15277891 ? (x - 0.12512219) / 1.9754798 : (pow10((x - 0.12240537) / 0.36726845) - 1) / 14.98325) },
  // Nikon N-Log specification.
  nlog: { name: "N-Log", gamut: "rec2020", decode: r => {
    const cv = cvOf(r);
    return cv < 452 ? (cv / 650) ** 3 - 0.0075 : Math.exp((cv - 619) / 150);
  } },
  // Fujifilm F-Log and F-Log2 data sheets.
  flog: { name: "F-Log", gamut: "rec2020", decode: r => {
    const n = nOf(r);
    return n < 0.100537775223865 ? (n - 0.092864) / 8.735631 : pow10((n - 0.790453) / 0.344676) / 0.555556 - 0.009468 / 0.555556;
  } },
  flog2: { name: "F-Log2", gamut: "rec2020", decode: r => {
    const n = nOf(r);
    return n < 0.100686685370811 ? (n - 0.092864) / 8.799461 : pow10((n - 0.384316) / 0.245281) / 5.555556 - 0.064829 / 5.555556;
  } },
  // ARRI LogC3 (EI 800) and LogC4 specifications.
  logc3: { name: "LogC", gamut: "awg3", decode: r => {
    const n = nOf(r);
    return n > 5.367655 * 0.010591 + 0.092809 ? (pow10((n - 0.385537) / 0.24719) - 0.052272) / 5.555556 : (n - 0.092809) / 5.367655;
  } },
  logc4: { name: "LogC4", gamut: "awg4", decode: r => {
    const n = nOf(r), { a, b, c, s, t } = LOG_C4;
    return n >= 0 ? (2 ** (14 * (n - c) / b + 6) - 64) / a : n * s + t;
  } },
  // DJI D-Log white paper.
  dlog: { name: "D-Log", gamut: "dgamut", decode: r => {
    const n = nOf(r);
    return n <= 0.14 ? (n - 0.0929) / 6.025 : (pow10(3.89616 * n - 2.27752) - 0.0108) / 0.9892;
  } },
};

type XY = [number, number];
interface Gamut { name: string; primaries: [XY, XY, XY] }

/** Every gamut here has a D65 white, so converting between them needs no white adaptation. */
const D65: XY = [0.3127, 0.329];

export const GAMUTS: Record<GamutId, Gamut> = {
  rec709: { name: "Rec.709", primaries: [[0.64, 0.33], [0.3, 0.6], [0.15, 0.06]] },
  rec2020: { name: "Rec.2020", primaries: [[0.708, 0.292], [0.17, 0.797], [0.131, 0.046]] },
  sgamut3: { name: "S-Gamut3", primaries: [[0.73, 0.28], [0.14, 0.855], [0.1, -0.05]] },
  sgamut3cine: { name: "S-Gamut3.Cine", primaries: [[0.766, 0.275], [0.225, 0.8], [0.089, -0.087]] },
  vgamut: { name: "V-Gamut", primaries: [[0.73, 0.28], [0.165, 0.84], [0.1, -0.03]] },
  cinemagamut: { name: "Cinema Gamut", primaries: [[0.74, 0.27], [0.17, 1.14], [0.08, -0.1]] },
  awg3: { name: "ARRI Wide Gamut 3", primaries: [[0.684, 0.313], [0.221, 0.848], [0.0861, -0.102]] },
  awg4: { name: "ARRI Wide Gamut 4", primaries: [[0.7347, 0.2653], [0.1424, 0.8576], [0.0991, -0.0308]] },
  dgamut: { name: "D-Gamut", primaries: [[0.71, 0.31], [0.21, 0.88], [0.09, -0.08]] },
};

/** Gamuts by the names cameras and people write them, most specific first. */
const GAMUT_NAMES: Array<[RegExp, GamutId]> = [
  [/s[\s_-]?gamut[\s_-]?3[\s_.-]?cine/i, "sgamut3cine"],
  [/s[\s_-]?gamut/i, "sgamut3"],
  [/v[\s_-]?gamut/i, "vgamut"],
  [/cinema[\s_-]?gamut/i, "cinemagamut"],
  [/(?:awg|(?:alexa|arri)[\s_-]?wide[\s_-]?gamut)[\s_-]?4/i, "awg4"],
  [/awg|(?:alexa|arri)[\s_-]?wide[\s_-]?gamut/i, "awg3"],
  [/d[\s_-]?gamut/i, "dgamut"],
  [/(?:rec|bt|itu)[\s_.-]?2020|f[\s_-]?gamut/i, "rec2020"],
  [/(?:rec|bt|itu)[\s_.-]?709|srgb/i, "rec709"],
];

export function gamutId(text: string | undefined): GamutId | undefined {
  if (!text) return undefined;
  return GAMUT_NAMES.find(([pattern]) => pattern.test(text))?.[1];
}

const CURVE_BY_NAME = new Map(Object.entries(LOG_CURVES).map(([id, curve]) => [curve.name, id as LogCurveId]));

/** The curve a text names ("S-Log3", "slog3", "Sony S-Log3"), when Scarlet can convert it. */
export function logCurveId(text: string | undefined): LogCurveId | undefined {
  if (!text) return undefined;
  if (text in LOG_CURVES) return text as LogCurveId;
  const name = logName([text]);
  return name ? CURVE_BY_NAME.get(name) : undefined;
}

/** The conversion a file's own colour asks for: its Log curve, when Scarlet knows it, in the gamut it names or the curve's usual one. */
export function logConversionOf(color: PictureColor | undefined): LogConversion | undefined {
  if (!color?.log || color.hdr) return undefined;
  const curve = logCurveId(color.log);
  return curve && { curve, gamut: gamutId(color.gamut) ?? LOG_CURVES[curve].gamut };
}

/**
 * Older ALEXA LogC3 ProRes can mark decoded YUV frames as RGB with reserved transfer and primaries
 * even when the MOV correctly declares BT.709. Restore the YUV transport tags before the first scale
 * or RGB conversion. This does not change samples or apply a look. The LogC3/AWG3 LUT still does that.
 */
export const LOG_C3_TRANSPORT = "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709";
export function yuvInputFilters(probe: ProbeResult | undefined, nativeSize = false): string[] {
  // Without an explicit scaler FFmpeg can insert the YUV-to-RGB conversion *before* setparams,
  // even before the input trim on a seek. Let the caller's resize do it where one already exists.
  return probe?.repairYuvTags ? [LOG_C3_TRANSPORT, ...(nativeSize ? ["scale=iw:ih"] : [])] : [];
}

/** An inspection can be reading a proxy or a camera original. Only the decoded file can need a tag repair. */
export async function logInputFilters(file: string, opts: { log?: LogConversion; signal?: AbortSignal }, nativeSize = false) {
  if (opts.log?.curve !== "logc3") return [];
  const probe = await probeMedia(file, { signal: opts.signal }).catch(() => { opts.signal?.throwIfAborted(); return undefined; });
  return yuvInputFilters(probe, nativeSize);
}

/** What a single picture of a file needs before it is read: that repair, or BT.709 for HD footage that names no colour, as a clip of it gets. */
export async function colorInputFilters(file: string,
  opts: { log?: LogConversion; hdr?: string; recording?: { width?: number; height?: number }; signal?: AbortSignal }, nativeSize = false) {
  const repair = await logInputFilters(file, opts, nativeSize);
  if (repair.length || opts.hdr || await unnamedFileMatrix(file, opts.recording, opts.signal) !== "bt709") return repair;
  return ["setparams=colorspace=bt709", ...(nativeSize ? ["scale=iw:ih"] : [])];
}

/** A `fromLog` effect's conversion: its own curve and gamut, or the file's where it leaves them out. */
export function logConversionFromParams(params: Record<string, unknown>, file?: LogConversion): LogConversion | undefined {
  const named = typeof params.curve === "string" ? logCurveId(params.curve) : undefined;
  if (typeof params.curve === "string" && params.curve.trim() && !named) return undefined;
  const curve = named ?? file?.curve;
  if (!curve) return undefined;
  const gamut = typeof params.gamut === "string" && params.gamut.trim() ? gamutId(params.gamut) : undefined;
  if (typeof params.gamut === "string" && params.gamut.trim() && !gamut) return undefined;
  return { curve, gamut: gamut ?? (file?.curve === curve ? file.gamut : LOG_CURVES[curve].gamut) };
}

/**
 * Whether a LUT is one of Scarlet's looks for ordinary colour (`lookLut.ts`, kept under `looks/`). A clip of Log
 * footage carrying one is still converted from Log first.
 */
export function isLookLut(file: unknown): boolean {
  return typeof file === "string" && /^looks[\\/]/.test(file.replace(/^\.[\\/]/, ""));
}

/**
 * What a clip of a file is converted with. A clip's own `fromLog` effect decides: switched off, the clip stays as shot;
 * on, it converts with its curve and gamut (for a camera the file doesn't name). Without one, a clip that carries its
 * own `lut` is left to that LUT, which is taken to convert from Log itself, as a camera maker's LUT does, unless it is
 * one of Scarlet's looks (`isLookLut`) or says it is a look for ordinary colour (`look: true`); any other clip of a file that names a curve Scarlet knows is converted.
 */
export function clipLogConversion(color: PictureColor | undefined, effects: readonly Effect[]): LogConversion | undefined {
  const own = effects.find(e => e.type === "fromLog");
  if (own) return own.enabled === false ? undefined : logConversionFromParams(own.params, logConversionOf(color));
  if (effects.some(e => e.type === "lut" && e.enabled !== false && e.params.look !== true && !isLookLut(e.params.file ?? e.params.path))) return undefined;
  return logConversionOf(color);
}

/** The words for a conversion: "S-Log3 / S-Gamut3.Cine". */
export function logConversionName(conversion: LogConversion): string {
  return `${LOG_CURVES[conversion.curve].name} / ${GAMUTS[conversion.gamut].name}`;
}

type Matrix = [number, number, number, number, number, number, number, number, number];

function rgbToXyz([[rx, ry], [gx, gy], [bx, by]]: [XY, XY, XY]): Matrix {
  const column = ([x, y]: XY) => [x / y, 1, (1 - x - y) / y] as const;
  const [r, g, b, w] = [column([rx, ry]), column([gx, gy]), column([bx, by]), column(D65)];
  const m: Matrix = [r[0], g[0], b[0], r[1], g[1], b[1], r[2], g[2], b[2]];
  const [sr, sg, sb] = apply(invert(m), w);
  return [m[0] * sr, m[1] * sg, m[2] * sb, m[3] * sr, m[4] * sg, m[5] * sb, m[6] * sr, m[7] * sg, m[8] * sb];
}

function invert(m: Matrix): Matrix {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}

function multiply(x: Matrix, y: Matrix): Matrix {
  const out: number[] = [];
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) {
    let sum = 0;
    for (let k = 0; k < 3; k++) sum += x[row * 3 + k]! * y[k * 3 + col]!;
    out.push(sum);
  }
  return out as Matrix;
}

function apply(m: Matrix, [r, g, b]: readonly [number, number, number] | readonly number[]): [number, number, number] {
  return [m[0] * r! + m[1] * g! + m[2] * b!, m[3] * r! + m[4] * g! + m[5] * b!, m[6] * r! + m[7] * g! + m[8] * b!];
}

/** The matrix from a gamut's linear light to BT.709's. */
export function gamutToRec709(gamut: GamutId): Matrix {
  return multiply(invert(rgbToXyz(GAMUTS.rec709.primaries)), rgbToXyz(GAMUTS[gamut].primaries));
}

/**
 * Scene light to a BT.709 screen's signal: Hable's filmic curve, a gentle toe and a long shoulder, with 18% grey at
 * about 42% and white at 11.2 times grey's exposure, then BT.1886's 2.4 gamma.
 */
export function displaySignal(scene: number): number {
  const A = 0.15, B = 0.5, C = 0.1, D = 0.2, E = 0.02, F = 0.3, W = 11.2, EXPOSURE = 2;
  const hable = (x: number) => (x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F) - E / F;
  const linear = hable(Math.max(0, scene) * EXPOSURE) / hable(W);
  return Math.min(1, Math.max(0, linear)) ** (1 / 2.4);
}

/** The converted RGB for one RGB of Log signal, each 0–1. */
export function convertLogPixel(conversion: LogConversion, rgb: readonly [number, number, number]): [number, number, number] {
  const curve = LOG_CURVES[conversion.curve];
  const scene = apply(gamutToRec709(conversion.gamut), rgb.map(v => curve.decode(v)));
  return [displaySignal(scene[0]), displaySignal(scene[1]), displaySignal(scene[2])];
}

const LUT_SIZE = 33;

/** A conversion as a `.cube` LUT's text, red changing fastest. */
export function logLutText(conversion: LogConversion, size = LUT_SIZE): string {
  const curve = LOG_CURVES[conversion.curve];
  const matrix = gamutToRec709(conversion.gamut);
  const decoded = Array.from({ length: size }, (_, i) => curve.decode(i / (size - 1)));
  const lines = [`TITLE "Scarlet ${logConversionName(conversion)} to Rec.709"`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const scene = apply(matrix, [decoded[r]!, decoded[g]!, decoded[b]!]);
    lines.push(scene.map(v => displaySignal(v).toFixed(6)).join(" "));
  }
  return lines.join("\n") + "\n";
}

let lutDirectory: string | undefined;

/** Where built conversions are kept. Tests point it elsewhere. */
export function setLogLutDirectory(directory: string | undefined) { lutDirectory = directory; }

/** The `.cube` file of a conversion, written once per revision and kept in a temporary folder. */
export function logLutFile(conversion: LogConversion): string {
  const directory = lutDirectory ?? engineTempFolder();
  const file = join(directory, `${conversion.curve}-${conversion.gamut}-r${LOG_CONVERSION_REVISION}.cube`);
  if (existsSync(file)) return file;
  mkdirSync(directory, { recursive: true });
  // Written whole under another name first, so a render running beside this one never reads half a LUT.
  const part = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.part`;
  try {
    writeFileSync(part, logLutText(conversion));
    renameWithRetrySync(part, file);
  } catch (error) {
    try { rmSync(part, { force: true }); } catch { /* Still held: it stays in the temporary folder. */ }
    throw error;
  }
  return file;
}
