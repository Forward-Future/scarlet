import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { LocalWhisperModel } from "../transcribe/localModel.js";
import { findBoxes, letterClasses, lineBatches, readLetters, SCREEN_TEXT_MODELS, type ScreenLine } from "../transcribe/screenTextModel.js";
import { iou } from "../transcribe/faceModel.js";
import { cachedScreenTextAt, joinSpans, lineReaders, pictureChanged, sameLine, screenText, screenTextMatches, spansFromFrames, type ScreenTextSpan } from "./screenText.js";
import { pictureGrid, readingIdentity, type VideoMedia } from "./pictureReading.js";

const line = (text: string, box: ScreenLine["box"], confidence = 0.95): ScreenLine => ({ text, confidence, box });

it("preserves the shape of long page lines without growing the largest reader batch", () => {
  // The reader got no words from a 1097 × 20 sentence squeezed to 1600 × 48.
  const boxes = [80, ...Array<number>(16).fill(1097), 1900, 50];
  const batches = lineBatches(boxes.map((width, i) => ({ box: [0, 0, width, 20], key: String(i) })));
  const lines = batches.flat();
  expect(lines.map(l => l.key).sort()).toEqual(boxes.map((_, i) => String(i)).sort());
  expect(lines.filter(l => l.width === 2633)).toHaveLength(16);
  expect(batches[0]!.map(l => l.width)).toEqual([120, 192]);
  for (const batch of batches) expect(batch.length * Math.max(...batch.map(l => l.width))).toBeLessThanOrEqual(16 * 1600);
});

it("reads several batches at once only on a computer with cores and memory to spare, and never beside the editor", () => {
  const GB = 1024 ** 3, studio = { cores: 28, available: 60 * GB, editorActive: false, crowded: false, system: "darwin" };
  expect(lineReaders(studio)).toBe(4);
  expect(lineReaders({ ...studio, cores: 16 })).toBe(2);
  expect(lineReaders({ ...studio, cores: 14 })).toBe(1);
  // Memory that is short now counts, however much the computer has.
  expect(lineReaders({ ...studio, available: 12 * GB })).toBe(2);
  expect(lineReaders({ ...studio, available: 6 * GB })).toBe(1);
  expect(lineReaders({ ...studio, editorActive: true })).toBe(1);
  expect(lineReaders({ ...studio, crowded: true })).toBe(1);
  // Windows runs these models on the graphics card, which takes one run at a time.
  expect(lineReaders({ ...studio, system: "win32" })).toBe(1);
  expect(lineReaders({ ...studio, system: "linux" })).toBe(4);
});

describe("choosing which frames to read", () => {
  const frame = (paint?: (x: number, y: number) => number) => {
    const rgb = Buffer.alloc(320 * 180 * 3, 30);
    if (paint) for (let y = 0; y < 180; y++) for (let x = 0; x < 320; x++) {
      const v = paint(x, y);
      if (v >= 0) rgb.fill(v, (y * 320 + x) * 3, (y * 320 + x) * 3 + 3);
    }
    return rgb;
  };

  it("reads a frame again when a word appears, and not for the same picture", () => {
    const still = pictureGrid(frame(), 320, 180);
    expect(pictureChanged(still, pictureGrid(frame(), 320, 180))).toBe(false);
    // A word about 6 by 4 pixels of white in one 10-pixel cell of a 320-wide frame.
    const typed = pictureGrid(frame((x, y) => x >= 100 && x < 106 && y >= 50 && y < 54 ? 255 : -1), 320, 180);
    expect(pictureChanged(still, typed)).toBe(true);
  });
});

describe("turning readings into spans", () => {
  it("makes one span of a line read a little differently from frame to frame, kept in its fullest reading", () => {
    // On a real chart the reader dropped the first word of one formula in some frames and read a comma in others.
    const box: ScreenLine["box"] = [100, 50, 900, 70];
    const spans = spansFromFrames([
      { at: 10, lines: [line("Wnew = Wold - learning rate x gradient", box), line("Loss", [10, 10, 60, 30])] },
      { at: 11, lines: [line("= Wold - learning rate x gradient", [104, 50, 900, 70])] },
      { at: 12, lines: [line(", = Wold - learning rate x gradient", box)] },
      { at: 14, lines: [] },
    ], 20, 1000, 100);
    expect(spans).toEqual([
      { start: 10, end: 11, text: "Loss", confidence: 0.95, box: [0.01, 0.1, 0.06, 0.3] },
      { start: 10, end: 14, text: "Wnew = Wold - learning rate x gradient", confidence: 0.95, box: [0.1, 0.5, 0.9, 0.7] },
    ]);
  });

  it("keeps the same words in two places apart, lasts to the window's end, and leaves out unsure readings and stray marks", () => {
    const spans = spansFromFrames([{ at: 0, lines: [
      line("SoHo", [10, 10, 60, 20]), line("SoHo", [500, 10, 550, 20]),
      line("lll", [10, 40, 30, 50], 0.4), line("—", [10, 60, 30, 70]),
    ] }], 60, 1000, 100);
    expect(spans.map(s => [s.text, s.start, s.end, s.box[0]])).toEqual([["SoHo", 0, 60, 0.01], ["SoHo", 0, 60, 0.5]]);
  });

  it("joins a line that runs across two windows into one span, and not one that left between them", () => {
    const a: ScreenTextSpan = { start: 40, end: 60, text: "Settings", confidence: 0.9, box: [0.1, 0.1, 0.2, 0.12] };
    const b: ScreenTextSpan = { start: 60, end: 75, text: "Settings", confidence: 0.97, box: [0.1, 0.1, 0.2, 0.12] };
    const later: ScreenTextSpan = { start: 90, end: 95, text: "Settings", confidence: 0.9, box: [0.1, 0.1, 0.2, 0.12] };
    expect(joinSpans([later, b, a])).toEqual([{ ...a, end: 75, confidence: 0.97 }, later]);
  });

  /** Each span held against every one before it, which says what joining means and takes far too long for an hour. */
  function joinOneByOne(spans: readonly ScreenTextSpan[]) {
    const letters = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().length;
    const out: ScreenTextSpan[] = [];
    for (const span of [...spans].sort((a, b) => a.start - b.start)) {
      const before = out.find(o => Math.abs(o.end - span.start) < 1e-6 && sameLine(o, span));
      if (!before) { out.push({ ...span }); continue; }
      const longer = letters(span.text) - letters(before.text);
      if (longer > 0 || (longer === 0 && span.confidence > before.confidence)) before.text = span.text;
      before.end = span.end;
      before.confidence = Math.max(before.confidence, span.confidence);
      before.box = [Math.min(before.box[0], span.box[0]), Math.min(before.box[1], span.box[1]), Math.max(before.box[2], span.box[2]), Math.max(before.box[3], span.box[3])];
    }
    return out.sort((a, b) => a.start - b.start || a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  }
  let seed = 1;
  const random = (below: number) => (seed = (seed * 16807) % 2147483647) % below;

  it("joins lines that touch, overlap and share a place as holding each against every one before it would", () => {
    const words = ["Settings", "Settinqs", "Edit view", "Edit vievv", "learning rate", "rate", "File", "—"];
    for (let round = 0; round < 300; round++) {
      const spans = Array.from({ length: random(50) }, (): ScreenTextSpan => {
        // Some a hair off the second, on either side of it, as a seek can leave them.
        const start = random(8) + [0, 0, 0, 4e-7, -4e-7, 1.5e-6, 0.5][random(7)]!, x = random(3) * 0.3, y = random(3) * 0.3;
        return { start, end: start + random(4), text: words[random(words.length)]!, confidence: 0.7 + random(300) / 1000,
          box: [x, y, x + 0.1 + random(50) / 1000, y + 0.1 + random(50) / 1000] };
      });
      expect(joinSpans(spans)).toEqual(joinOneByOne(spans));
    }
  });

  it("joins the lines of an hour of a busy screen without holding each against all the others", () => {
    const spans = Array.from({ length: 24_000 }, (_, i): ScreenTextSpan => {
      const row = i % 30, second = Math.floor(i / 30) * 4;
      const text = Array.from({ length: 12 }, () => String.fromCharCode(97 + random(26))).join("");
      return { start: second, end: second + 4, text, confidence: 0.9, box: [0.1, row * 0.03, 0.5, row * 0.03 + 0.02] };
    });
    const timed = <T>(run: () => T) => { const from = performance.now(), result = run(); return { result, ms: performance.now() - from }; };
    const slow = timed(() => joinOneByOne(spans)), quick = timed(() => joinSpans(spans));
    expect(quick.result).toEqual(slow.result);
    expect(quick.ms).toBeLessThan(slow.ms / 2);
  });

  it("tells one line from another by place and words", () => {
    const at = (text: string, box: ScreenTextSpan["box"]) => ({ text, box });
    expect(sameLine(at("Bathroom weight", [0.1, 0.1, 0.3, 0.12]), at("Bathroom weiqht", [0.1, 0.1, 0.3, 0.12]))).toBe(true);
    expect(sameLine(at("Bathroom weight", [0.1, 0.1, 0.3, 0.12]), at("Location weight", [0.1, 0.1, 0.3, 0.12]))).toBe(false);
    expect(sameLine(at("Bathroom weight", [0.1, 0.1, 0.3, 0.12]), at("Bathroom weight", [0.5, 0.1, 0.7, 0.12]))).toBe(false);
    // One letter in five may differ, however long the line and wherever the difference is.
    const box: ScreenTextSpan["box"] = [0.1, 0.1, 0.3, 0.12];
    for (const [a, b, same] of [["abcdefghij", "abcdefghXY", true], ["abcdefghij", "abcdefgXYZ", false], ["abcdefghij", "XYcdefghij", true],
      ["abcdefghij", "cdefghijXY", false], ["abcdefghij", "bcdefghijX", true], ["abcdefghijk", "abcdeghi", false], ["abc", "abd", false]] as const) {
      expect([a, b, sameLine(at(a, box), at(b, box))]).toEqual([a, b, same]);
      expect([b, a, sameLine(at(b, box), at(a, box))]).toEqual([b, a, same]);
    }
  });

  it("finds words whatever their case, punctuation or spacing", () => {
    expect(screenTextMatches("Wnew = Wold - learning rate x gradient", "Learning  rate")).toBe(true);
    expect(screenTextMatches("$1,480,000", "1 480 000")).toBe(true);
    expect(screenTextMatches("Size weight", "rate")).toBe(false);
    expect(screenTextMatches("anything", "  ")).toBe(false);
  });
});

it("goes on answering from what version 3 read of a recording", async () => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-screen-text-"));
  try {
    const media = { id: "med_1", projectId: "prj_1", kind: "video", path: "clip.mp4", duration: 50, hash: "h1" } as VideoMedia;
    const span: ScreenTextSpan = { start: 4, end: 50, text: "Write a short product announcement", confidence: 0.97, box: [0.1, 0.1, 0.5, 0.12] };
    mkdirSync(join(root, "waveforms"));
    writeFileSync(join(root, "clip.mp4"), "a video that is not decoded");
    writeFileSync(join(root, "waveforms", "med_1.screen-text.json"), JSON.stringify({
      identity: readingIdentity(3, media, Object.values(SCREEN_TEXT_MODELS).map(m => m.sha256), 1, 60), chunks: { 0: [span] } }));
    const ctx = { paths: { root, waveforms: () => join(root, "waveforms"), media: () => root }, track: <T>(p: Promise<T>) => p, log: () => {},
      projectSignal: () => new AbortController().signal, mediaSignal: () => AbortSignal.abort() } as unknown as Ctx;
    expect(await screenText(ctx, media, {}, { query: "announcement", waitMs: 0 })).toMatchObject({ done: true, spans: [span] });
    expect(await cachedScreenTextAt(ctx, "prj_1", media, 10)).toEqual([span]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("lets the reader know which frames nobody asked about, so that they wait behind those of a question", async () => {
  const root = mkdtempSync(join(tmpdir(), "scarlet-screen-text-"));
  const model = vi.spyOn(LocalWhisperModel.prototype, "get").mockResolvedValue("model");
  const reader = vi.spyOn(audioWorker, "request").mockResolvedValue([]);
  try {
    // Two windows of a still picture, one frame to read in each.
    await ffmpeg(["-f", "lavfi", "-i", "color=black:s=64x36:r=1:d=70", "-c:v", "libx264", "-y", join(root, "clip.mp4")]);
    const media = { id: "med_1", projectId: "prj_1", kind: "video", path: "clip.mp4", duration: 70, hash: "h1", width: 64, height: 36 } as VideoMedia;
    const ctx = { paths: { root, tmp: join(root, "tmp"), waveforms: () => join(root, "waveforms"), media: () => root }, track: <T>(p: Promise<T>) => p, log: () => {},
      settings: () => ({ render: { hwaccel: "none" } }), projectSignal: () => new AbortController().signal, mediaSignal: () => new AbortController().signal } as unknown as Ctx;
    expect(await screenText(ctx, media, { from: 62, to: 66 })).toMatchObject({ done: true });
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(2), { timeout: 20_000 });
    expect(reader.mock.calls.map(([, options]) => options?.unasked?.())).toEqual([undefined, true]);
  } finally {
    model.mockRestore();
    reader.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("reading a frame", () => {
  it("draws a box round each patch of text in the finder's map, grown to take in the letters' edges", () => {
    const map = new Float32Array(40 * 20);
    for (let y = 5; y < 9; y++) for (let x = 4; x < 20; x++) map[y * 40 + x] = 0.9;
    // A faint patch, too unsure to be text, and a single bright pixel.
    for (let y = 12; y < 16; y++) for (let x = 25; x < 35; x++) map[y * 40 + x] = 0.4;
    map[18 * 40 + 2] = 1;
    const [box, ...rest] = findBoxes(map, 40, 20);
    expect(rest).toEqual([]);
    // 16 by 4 pixels grow by 16 × 4 × 1.5 / 40 = 2.4 on each side.
    expect(box).toEqual({ x0: 1.6, y0: 2.6, x1: 22.4, y1: 11.4 });
    expect(iou([0, 0, 10, 10], [5, 0, 15, 10])).toBeCloseTo(1 / 3);
  });

  it("reads letters from the reader's scores, dropping blanks and repeats", () => {
    const letters = letterClasses("a\nb\nc\n");
    expect(letters).toEqual(["", "a", "b", "c", " "]);
    // Steps: a a blank a b space c, over five classes.
    const best = [1, 1, 0, 1, 2, 4, 3];
    const scores = new Float32Array(best.length * 5).fill(0.01);
    best.forEach((c, t) => { scores[t * 5 + c] = 0.9; });
    expect(readLetters(scores, 0, best.length, 5, letters)).toEqual({ text: "aab c", confidence: expect.closeTo(0.9, 5),
      at: [0.5, 3.5, 4.5, 5.5, 6.5].map(step => expect.closeTo(step / 7, 5)) });
  });
});
