import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Ort from "onnxruntime-node";
import { runScreenTextWorker } from "./screenTextModel.js";
import * as uhm from "./uhm.js";

const letters = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).join("\n");
const line = "Write a short product announcement for the new version and keep it under one hundred words, please.";
const typed = (letters: number) => line.slice(0, letters);
const WIDTH = 1152, HEIGHT = 64, LEFT = 40, LETTER = 10;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-screen-text-"));
  class Tensor { constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {} }
  vi.spyOn(uhm, "loadRuntime").mockReturnValue({ Tensor } as unknown as typeof Ort);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

/** A strip of a dark screen with the line's first `shown` letters on it, each a stem and a bar in the grey `inked` gives
 * it, the first `covered` of them hidden, and a pointer standing right after the letter `pointed`. */
function strip(shown: number, { top, inked = () => 220, covered = 0, pointed, noise = 0 }: { top: number; inked?: (letter: number) => number; covered?: number; pointed?: number; noise?: number }) {
  const rgb = Buffer.alloc(WIDTH * HEIGHT * 3, 30);
  const paint = (x: number, y: number, grey: number) => rgb.fill(grey, (y * WIDTH + x) * 3, (y * WIDTH + x) * 3 + 3);
  for (let i = covered; i < shown; i++) for (let y = 0; y < 16; y++) for (let x = 0; x < 6; x++) {
    if (line[i] !== " " && (x < 2 || (y >= 7 && y < 9))) paint(LEFT + i * LETTER + x, top + y, inked(i));
  }
  if (pointed !== undefined) for (let y = -2; y < 18; y++) for (const x of [6, 7]) paint(LEFT + pointed * LETTER + x, top + y, 240);
  if (noise) for (let i = 0; i < rgb.length; i++) rgb[i] = rgb[i]! + (Math.imul(i + noise, 2654435761) >>> 28) % 5 - 2;
  return rgb;
}

/**
 * Read `frames` with stand-ins for the two models: the finder marks the middle of the letters it is given, as the real
 * one does, and the reader reads `says` on each frame. Returns each frame's text and how many lines were read.
 */
async function read(frames: Buffer[], says: string[], top: number) {
  let frame = -1, reads = 0;
  const finder = { inputNames: ["image"], outputNames: ["map"], run: async ({ image }: Record<string, Ort.Tensor>) => {
    frame++;
    const [, , height, width] = image!.dims as [number, number, number, number], map = new Float32Array(width * height);
    const bright = (x: number, y: number) => (image!.data as Float32Array)[y * width + x]! > -1;
    let start = width, end = 0;
    for (let x = LEFT; x < width; x++) for (let y = top; y < top + 16; y++) if (bright(x, y)) { start = Math.min(start, x); end = x; }
    for (let y = top + 4; y < top + 13; y++) map.fill(0.9, y * width + start + 5, y * width + end - 4);
    return { map: { data: map, dims: [1, 1, height, width] } };
  } };
  const reader = { inputNames: ["line"], outputNames: ["scores"], run: async () => {
    reads++;
    const text = says[frame]!, steps = 2 * text.length + 1, scores = new Float32Array(steps * 96);
    // A blank between letters, so that two alike in a row are both read.
    for (let t = 0; t < steps; t++) scores[t * 96 + (t % 2 ? text[(t - 1) / 2] === " " ? 95 : text.charCodeAt((t - 1) / 2) - 32 : 0)] = 0.97;
    return { scores: { data: scores, dims: [1, steps, 96] } };
  } };
  const sessions = new uhm.Sessions();
  vi.spyOn(sessions, "get").mockImplementation(async key => (key.includes("finder") ? finder : reader) as unknown as Ort.InferenceSession);
  await writeFile(join(dir, "frames.rgb"), Buffer.concat(frames));
  await writeFile(join(dir, "letters.txt"), letters);
  const found = await runScreenTextWorker(join(dir, "frames.rgb"), WIDTH, HEIGHT, "finder", "reader", join(dir, "letters.txt"), sessions);
  return { texts: found.map(lines => lines.map(l => l.text).join(" | ")), reads };
}

describe("reading a line again when its pixels change", () => {
  it("reads a long line to its end as it is typed, three letters a second", async () => {
    const shown: number[] = [];
    for (let n = 12; n < line.length; n += 3) shown.push(n);
    shown.push(line.length, line.length);
    const { texts } = await read(shown.map(n => strip(n, { top: 8 })), shown.map(typed), 8);
    expect(texts.at(-1)).toBe(line);
  });

  it.each([
    ["its last letter", 20, typed(60), (letter: number) => letter === 60],
    ["words in the middle of it", 14, `${typed(20)}${line.slice(40, 61)}`, (letter: number) => letter >= 20 && letter < 40],
  ])("reads a line again once small changes to it have added up: %s", async (_, top, first, late) => {
    // They come in over nine frames, none of them far from the one before.
    const greys = [30, 54, 78, 102, 126, 150, 174, 198, 220];
    const frames = greys.map(grey => strip(61, { top, inked: letter => late(letter) ? grey : 220 }));
    const { texts } = await read(frames, greys.map((_, i) => i ? typed(61) : first), top);
    expect(texts[0]).toBe(first);
    expect(texts.at(-1)).toBe(typed(61));
  });

  it("reads a line again as it is typed a second time where the whole of it stood before, as in another take", async () => {
    const shown = [line.length, 60, 63, 66, 69];
    const { texts } = await read(shown.map(n => strip(n, { top: 26 })), shown.map(typed), 26);
    expect(texts).toEqual(shown.map(n => typed(n).trim()));
  });

  it.each([
    ["a panel over its first words is gone", 20, 2],
    ["one more digit comes in front of a number", 1, 46],
  ])("reads a line again when %s", async (_what, covered, top) => {
    const frames = [covered, covered, 0, 0].map((hidden, k) => strip(line.length, { top, covered: hidden, noise: k + 1 }));
    const { texts, reads } = await read(frames, [line.slice(covered), line.slice(covered), line, line], top);
    expect({ texts, reads }).toEqual({ texts: [line.slice(covered), line.slice(covered), line, line], reads: 2 });
  });

  it("reads a line that holds still once, though compressed video never repeats its pixels exactly", async () => {
    const frames = Array.from({ length: 12 }, (_, i) => strip(80, { top: 32, noise: i + 1 }));
    const { texts, reads } = await read(frames, frames.map(() => typed(80)), 32);
    expect(new Set(texts)).toEqual(new Set([typed(80).trim()]));
    expect(reads).toBe(1);
  });

  it("leaves a line as it was read while a pointer rests on it, which the reader takes for a letter", async () => {
    // Away from it, on three places along it, the last at its very end, and away again.
    const spots = [undefined, 14, 37, undefined, 78, undefined];
    const says = spots.map(at => at === undefined ? typed(79) : `${typed(at)}I${line.slice(at + 1, 79)}`);
    const { texts, reads } = await read(spots.map(pointed => strip(79, { top: 40, pointed })), says, 40);
    expect(texts).toEqual(spots.map(() => typed(79)));
    expect(reads).toBe(1);
  });
});
