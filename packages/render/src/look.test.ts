import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Effect } from "@scarlet/timeline";
import { effectFilters } from "./effects.js";
import { resolveFfmpeg } from "./exec.js";
import { toneMapFilters } from "./hdr.js";
import { lookFile, lookFilters, LOOK_SIZE, LOOKS_KEPT, type SampleColor } from "./look.js";

const context = { mediaRoot: "/", warn: () => {} };
const effect = (type: string, params: Record<string, unknown> = {}): Effect => ({ type, params, enabled: true } as Effect);

/** What the engines do with a table: a recording's samples, 0 to 1 in 8-bit codes, become Y, Cb and Cr from 0 to 255. */
function reader(file: string) {
  const raw = readFileSync(file), size = raw.readUInt32LE(4), number = (i: number) => raw.readFloatLE(8 + 4 * i);
  const table = new Uint16Array(raw.buffer.slice(raw.byteOffset + 64, raw.byteOffset + raw.length));
  expect(raw.readUInt32LE(0)).toBe(0x6b6f6f6c);
  expect([size, table.length]).toEqual([LOOK_SIZE, 4 * LOOK_SIZE ** 3]);
  const [from, to, offset, scale, chroma, rv, gu, gv, bu] = Array.from({ length: 9 }, (_, i) => number(i)) as [number, number, number, number, number, number, number, number, number];
  return ([Y, U, V]: readonly number[]) => {
    const y = (Y! - offset) * scale, u = (U! - 128 / 255) * chroma, v = (V! - 128 / 255) * chroma;
    const place = [y + rv * v, y - gu * u - gv * v, y + bu * u].map(x => Math.min(size - 1, Math.max(0, (x - from) / (to - from) * (size - 1))));
    const at = place.map(x => Math.min(size - 2, Math.floor(x))), part = place.map((x, i) => x - at[i]!);
    const order = [0, 1, 2].sort((a, b) => part[b]! - part[a]!), out = [0, 0, 0];
    const add = (share: number) => out.forEach((_, k) => { out[k]! += share * table[4 * (at[0]! + size * (at[1]! + size * at[2]!)) + k]! / 257; });
    add(1 - part[order[0]!]!);
    order.forEach((axis, i) => { at[axis]!++; add(part[axis]! - (i < 2 ? part[order[i + 1]!]! : 0)); });
    return out;
  };
}

/** Random colours a camera may record, in 10-bit codes of the given shares of red and blue. */
function samples(kr: number, kb: number) {
  let seed = 20261217;
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  return Array.from({ length: 4096 }, (_, i) => {
    const light = random(), spread = i % 4 ? 0.3 : 1;
    const [r, g, b] = [0, 0, 0].map(() => Math.min(1, Math.max(0, spread === 1 ? random() : light + (random() - 0.5) * spread))) as [number, number, number];
    const y = kr * r + (1 - kr - kb) * g + kb * b;
    return [64 + 876 * y, 512 + 896 * (b - y) / (2 - 2 * kb), 512 + 896 * (r - y) / (2 - 2 * kr)].map(Math.round);
  });
}

/** The same colours through FFmpeg's own filters. */
function reference(colors: number[][], tags: string, filters: readonly string[]) {
  const count = colors.length, input = new Uint16Array(3 * count);
  colors.forEach((color, i) => color.forEach((x, plane) => { input[plane * count + i] = x; }));
  const out = execFileSync(resolveFfmpeg(), ["-v", "error", "-f", "rawvideo", "-pix_fmt", "yuv444p10le", "-s", `64x${count / 64}`, "-i", "pipe:0",
    "-vf", [tags, ...filters, "scale=out_color_matrix=bt709:out_range=tv", "format=yuv444p"].join(","), "-frames:v", "1", "-f", "rawvideo", "pipe:1"], { input: new Uint8Array(input.buffer) });
  return colors.map((_, i) => [0, 1, 2].map(plane => out[plane * count + i]!));
}

async function difference(filters: readonly string[], color: SampleColor | undefined, tags: string, shares: [number, number], theirs = filters) {
  const colors = samples(...shares), look = reader(await lookFile(filters, color)), expected = reference(colors, tags, theirs);
  let square = 0, far = 0;
  colors.forEach((c, i) => look(c.map(x => x / 1020)).forEach((x, k) => {
    const d = Math.abs(x - expected[i]![k]!);
    square += d * d;
    if (d > 3) far++;
  }));
  return { decibels: 10 * Math.log10(65025 / (square / (3 * colors.length))), far: far / (3 * colors.length) };
}

describe("colour tables for the GPU helper", () => {
  const ordinary = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";
  it.each([
    ["no change", []],
    ["contrast and saturation", [effect("color", { contrast: 1.2, saturation: 1.3, brightness: 0.03 })]],
    ["every kind of adjustment", [effect("color", { exposure: 0.2, contrast: 1.1, warmth: 0.15, shadows: 0.2, highlights: -0.2 })]],
    ["a grade", [effect("grade", { exposure: 0.3, contrast: 1.15, saturation: 1.2, warmth: 0.1 })]],
    ["a grade at half strength", [effect("grade", { exposure: 0.5, gamma: [1.1, 1, 0.9], mix: 0.5 })]],
    ["two effects", [effect("whiteBalance", { warmth: 0.3, tint: -0.1 }), effect("grade", { curves: { rgb: [[0, 0], [0.25, 0.2], [0.75, 0.82], [1, 1]] } })]],
  ])("looks up what FFmpeg draws: %s", async (_, effects) => {
    const { decibels, far } = await difference(lookFilters(effects, context)!, undefined, ordinary, [0.2126, 0.0722], effectFilters(effects, "video", context));
    expect(decibels).toBeGreaterThan(48);
    expect(far).toBeLessThan(0.01);
  });

  it("holds the tone map of an HDR recording", async () => {
    const toneMap = await toneMapFilters("hlg");
    const { decibels, far } = await difference([], { matrix: "bt2020nc", primaries: "bt2020", transfer: "arib-std-b67", toneMap },
      "setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67", [0.2627, 0.0593], toneMap.map(f => f.replace("format=yuv420p", "format=yuv444p")));
    expect(decibels).toBeGreaterThan(48);
    expect(far).toBeLessThan(0.02);
  });

  it("leaves everything to FFmpeg that needs more than a pixel's own colour", () => {
    const refused = (...effects: Effect[]) => expect(lookFilters(effects, context)).toBeUndefined();
    refused(effect("blur", { sigma: 3 }));
    refused(effect("brightness", { value: 0.1 }), effect("vignette"));
    refused(effect("grade", { exposure: 0.2, mask: { shape: "ellipse", box: [0.2, 0.2, 0.8, 0.8] } }));
    refused(effect("grade", { exposure: 0.2, qualifier: { luma: [0.2, 0.6] } }));
    refused(effect("grade", { hues: [{ hue: 210, width: 3, shift: 20 }] }));
    expect(lookFilters([{ ...effect("blur"), enabled: false }, effect("denoise")], context)).toEqual([]);
  });

  it("makes each table once, and a new one when a LUT file changes", async () => {
    const filters = lookFilters([effect("exposure", { exposure: 0.4 })], context)!;
    const [first, again, changed] = await Promise.all([lookFile(filters), lookFile(filters), lookFile(filters, {}, { stamp: "2" })]);
    expect(again).toBe(first);
    expect(changed).not.toBe(first);
  });

  it("keeps the tables used last and deletes the others", async () => {
    const table = (n: number) => lookFile([], {}, { stamp: `kept-${n}` });
    const [first, second] = await Promise.all([table(0), table(1)]);
    for (let n = 2; n <= LOOKS_KEPT; n += 8) await Promise.all([table(0), ...Array.from({ length: Math.min(8, LOOKS_KEPT + 1 - n) }, (_, i) => table(n + i))]);
    await expect.poll(() => existsSync(second!)).toBe(false);
    expect(existsSync(first!)).toBe(true);
    expect(await table(1)).toBe(second);
    expect(existsSync(second!)).toBe(true);
  }, 60_000);
});
