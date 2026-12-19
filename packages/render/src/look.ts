/**
 * Colour adjustments for the GPU helper, as one table. A grade, a LUT or a camera's Log curve changes a pixel by its
 * own colour alone. So FFmpeg draws a chart of every colour through the same filters once, and the helper looks each
 * pixel up. The colours stay FFmpeg's own, and no filter's maths is written a second time.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Effect } from "@scarlet/timeline";
import { effectFilters, effectKind, isTonal, type EffectContext } from "./effects.js";
import { resolveFfmpeg, runCapture } from "./exec.js";

/** How a recording's samples hold colour. Without one: an 8-bit or deeper Rec. 709 recording in video range. */
export interface SampleColor {
  matrix?: "bt709" | "bt2020nc" | "smpte170m";
  primaries?: string;
  transfer?: string;
  full?: boolean;
  /** What makes an HDR recording ordinary video before anything else is done to it (`toneMapFilters`). */
  toneMap?: readonly string[];
}

// Shades from black to white, 1/64 apart, so a LUT of 17, 33 or 65 shades keeps its own points. A few more past
// both ends hold what a camera records above white, which brightness and contrast can bring back into the picture.
const STEPS = 64, PAST = 6;
export const LOOK_SIZE = STEPS + 1 + 2 * PAST;
const HEADER = 16;

/** The red and blue shares of brightness. */
const SHARES = { bt709: [0.2126, 0.0722], bt2020nc: [0.2627, 0.0593], smpte170m: [0.299, 0.114] } as const;

/**
 * A clip's enabled picture effects as filters that a table can hold. Undefined when one of them needs more than a
 * pixel's own colour, or picks out a range of colours too narrow for a table.
 */
export function lookFilters(effects: readonly Effect[], context: EffectContext): string[] | undefined {
  const shown = effects.filter(effect => effect.enabled !== false && effectKind(effect.type) !== "audio");
  if (!shown.every(effect => isTonal(effect.type))) return undefined;
  const filters = effectFilters(shown, "video", context);
  return filters.some(filter => /[[;]|geq|interp=(?:nearest|0)\b/.test(filter)) ? undefined : filters;
}

/** Every colour once, red fastest, then green, then blue, in the recording's own samples at 16 bits. */
function chart({ matrix = "bt709", full }: SampleColor) {
  const [kr, kb] = SHARES[matrix], count = LOOK_SIZE ** 3;
  const samples = new Uint16Array(count * 3);
  const put = (at: number, code: number) => { samples[at] = Math.max(0, Math.min(65535, Math.round(code))); };
  let i = 0;
  for (let b = 0; b < LOOK_SIZE; b++) for (let g = 0; g < LOOK_SIZE; g++) for (let r = 0; r < LOOK_SIZE; r++, i++) {
    const red = (r - PAST) / STEPS, green = (g - PAST) / STEPS, blue = (b - PAST) / STEPS;
    const y = kr * red + (1 - kr - kb) * green + kb * blue;
    const u = (blue - y) / (2 - 2 * kb), v = (red - y) / (2 - 2 * kr);
    put(i, full ? 65535 * y : 256 * (16 + 219 * y));
    put(count + i, full ? 32768 + 65535 * u : 256 * (128 + 224 * u));
    put(2 * count + i, full ? 32768 + 65535 * v : 256 * (128 + 224 * v));
  }
  return samples;
}

/** What the helper needs to turn a recording's samples into red, green and blue, and those into a place in the table. */
function header({ matrix = "bt709", full }: SampleColor) {
  const [kr, kb] = SHARES[matrix], kg = 1 - kr - kb;
  const out = new DataView(new ArrayBuffer(4 * HEADER));
  out.setUint32(0, 0x6b6f6f6c, true); // "look"
  out.setUint32(4, LOOK_SIZE, true);
  [-PAST / STEPS, 1 + PAST / STEPS,
    full ? 0 : 16 / 255, full ? 1 : 255 / 219, full ? 1 : 255 / 224,
    2 - 2 * kr, (2 - 2 * kb) * kb / kg, (2 - 2 * kr) * kr / kg, 2 - 2 * kb].forEach((n, i) => out.setFloat32(8 + 4 * i, n, true));
  return new Uint8Array(out.buffer);
}

/**
 * The filters with every step between brightness-and-colour and red-green-blue written out. An FFmpeg before 7 forgets
 * which standard a picture was in once it has been through RGB, and comes back in the one for old television.
 */
function chain(filters: readonly string[], { matrix = "bt709", primaries = "bt709", transfer = "bt709", full, toneMap }: SampleColor) {
  const range = full ? "pc" : "tv";
  const out = [`setparams=range=${range}:colorspace=${matrix}:color_primaries=${primaries}:color_trc=${transfer}`];
  let rgb = false, from: string = matrix, codes = range;
  // "bt2020" is the one name for it that the scaler of every FFmpeg knows.
  const enterRgb = () => { out.push(`scale=in_color_matrix=${from.replace("2020nc", "2020")}:in_range=${codes}:sws_flags=accurate_rnd+full_chroma_int`, "format=gbrp16le"); rgb = true; };
  const leaveRgb = () => { out.push("scale=out_color_matrix=bt709:out_range=tv:sws_flags=accurate_rnd+full_chroma_int", "format=yuv444p16le"); rgb = false; from = "bt709"; codes = "tv"; };
  if (toneMap?.length) {
    // It names its own matrices, and ends in the ordinary one.
    out.push(...toneMap.map(filter => /^format=yuv/.test(filter) ? "format=yuv444p16le" : filter));
    from = "bt709";
    codes = "tv";
  }
  for (const filter of filters) {
    const inYuv = filter.startsWith("eq=");
    if (inYuv && rgb) leaveRgb();
    else if (!inYuv && !rgb) enterRgb();
    // The chart is solid. FFmpeg 9 also spoils half of a 16-bit picture when it only adds opacity to it.
    out.push(filter.replace(/^format=gbrap16le,/, ""));
  }
  if (rgb) leaveRgb();
  else if (from !== "bt709" || codes !== "tv") { enterRgb(); leaveRgb(); }
  return [...out, "format=yuv444p16le"].join(",");
}

/** Dragging a slider makes a table for every value it passes, of 4 MB each. More than one section ever needs at once. */
export const LOOKS_KEPT = 64;
const tables = new Map<string, Promise<string>>();
let folder: string | undefined;

/** The file with the table for these filters, made the first time they are asked for. The helper reads it. */
export function lookFile(filters: readonly string[], color: SampleColor = {}, opts: { ffmpegPath?: string; stamp?: string } = {}): Promise<string> {
  const key = createHash("sha256").update(JSON.stringify([filters, color, opts.stamp])).digest("hex");
  let file = tables.get(key);
  if (file) tables.delete(key);
  else {
    file = draw(key, filters, color, opts.ffmpegPath);
    file.catch(() => tables.delete(key));
  }
  tables.set(key, file); // Most recent last.
  if (tables.size > LOOKS_KEPT) {
    const [oldest, table] = tables.entries().next().value!;
    tables.delete(oldest);
    // Windows keeps a file that is still being read. The folder goes when Scarlet closes.
    void table.then(path => rm(path, { force: true })).catch(() => {});
  }
  return file;
}

async function draw(key: string, filters: readonly string[], color: SampleColor, ffmpegPath?: string) {
  if (!folder) {
    folder = mkdtempSync(join(tmpdir(), "scarlet-looks-"));
    process.once("exit", () => rmSync(folder!, { recursive: true, force: true }));
  }
  const samples = chart(color), count = LOOK_SIZE ** 3;
  const { stdout } = await runCapture(resolveFfmpeg(ffmpegPath), ["-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv444p16le",
    "-s", `${LOOK_SIZE * LOOK_SIZE}x${LOOK_SIZE}`, "-i", "pipe:0", "-vf", chain(filters, color), "-frames:v", "1", "-f", "rawvideo", "pipe:1"],
  { stdin: Buffer.from(samples.buffer) });
  if (stdout.length !== count * 6) throw new Error("a colour table came out incomplete");
  const drawn = new Uint16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length));
  // The helper reads a code from 0 to 255 as 0 to 1, and FFmpeg's 16 bits hold 256 steps of each.
  const table = new Uint16Array(count * 4), scale = 65535 / 65280;
  for (let i = 0; i < count; i++) {
    for (let plane = 0; plane < 3; plane++) table[4 * i + plane] = Math.min(65535, Math.round(drawn[plane * count + i]! * scale));
    table[4 * i + 3] = 65535;
  }
  const path = join(folder, `${key}.look`);
  await writeFile(path, Buffer.concat([header(color), new Uint8Array(table.buffer)]));
  return path;
}
