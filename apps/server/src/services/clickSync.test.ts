import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { answers, changedPixels, clickiest, clickSync, heardClicks, matchClicks, screenMinutes, type ScreenMoment } from "./clickSync.js";
import type { VideoMedia } from "./pictureReading.js";

const RATE = 16_000;
/** The same numbers every run. */
function numbers(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}
/** A quiet room with keys pressed at `keys` and somebody talking through `words`, whose consonants are as sharp as a key. */
function room(seconds: number, keys: readonly number[], words: ReadonlyArray<{ start: number; end: number }> = [], seed = 7) {
  const next = numbers(seed), pcm = new Int16Array(seconds * RATE);
  for (let i = 0; i < pcm.length; i++) pcm[i] = (next() - 0.5) * 60;
  const burst = (at: number, length: number, level: number) => {
    for (let i = 0; i < length * RATE; i++) { const k = Math.round(at * RATE) + i; if (k < pcm.length) pcm[k]! += (next() - 0.5) * level * Math.exp(-i / (length * RATE / 4)); }
  };
  for (const at of keys) burst(at, 0.02, 9000);
  for (const w of words) for (let at = w.start; at < w.end - 0.03; at += 0.09) burst(at, 0.03, 12_000);
  return { samples: pcm.length, pcm: async (from: number, to: number) => pcm.slice(Math.round(from * RATE), Math.round(to * RATE)) };
}
/** Times a person types and clicks at: bursts of keys with pauses between them. */
function typing(seconds: number, seed = 3) {
  const next = numbers(seed), keys: number[] = [];
  for (let at = 2; at < seconds - 2;) {
    for (let k = 0; k < 8 && at < seconds - 2; k++) { keys.push(at); at += 0.12 + next() * 0.3; }
    at += 2 + next() * 6;
  }
  return keys;
}
/** What the screen shows of keys: each a letter further along, a few hundredths of a second later, on a clock `offset` seconds behind. */
function shown(keys: readonly number[], offset: number, seed = 11): ScreenMoment[] {
  const next = numbers(seed);
  return keys.map((at, i): ScreenMoment => [Math.round((at - offset + 0.04 + next() * 0.04) * 1000) / 1000, 4 + (i % 5), 20 + (i % 60) * 2, 30]).filter(m => m[0] > 0);
}

describe("keys and clicks as a shared clock", () => {
  const keys = typing(240), silent = [{ start: 30, end: 36 }, { start: 100, end: 118 }];

  it.each([1.4, -12.35, 0, 47.2, -58.6])("finds that the screen started %s s after the recording that heard them", async offset => {
    const heard = await heardClicks(room(240, keys, silent), silent);
    // Every other key changes nothing on screen, and the screen changes by itself as often as that.
    const next = numbers(5), byItself = Array.from({ length: 60 }, (): ScreenMoment => [next() * 230 + 2, 40, next() * 150, next() * 80]);
    const moments = [...shown(keys.filter((_, i) => i % 2), offset), ...byItself].sort((a, b) => a[0] - b[0]);
    const match = (await matchClicks(moments, heard, 240))!;
    expect(match.plain).toBe(true);
    expect(match.offset).toBeCloseTo(offset, 1);
    expect(Math.abs(match.offset - offset)).toBeLessThan(0.03);
    expect(match.uncertainty).toBe(0.06);
    expect(match.heard).toBeGreaterThan(3 * match.usual);
    expect(match.heard).toBeLessThanOrEqual(match.moments);
    // Each example is a key and the change it made.
    expect(match.examples).toHaveLength(3);
    for (const { heardAt, screenAt } of match.examples) {
      expect(keys.some(k => Math.abs(k - heardAt) < 0.02)).toBe(true);
      expect(heardAt - screenAt - offset).toBeGreaterThan(-0.1);
      expect(heardAt - screenAt - offset).toBeLessThan(-0.02);
    }
  });

  it("says nothing where the screen has nothing to do with the sound, however often both change", async () => {
    const heard = await heardClicks(room(240, keys), []);
    for (const seed of [21, 22, 23, 24, 25]) expect((await matchClicks(shown(typing(240, seed), 0), heard, 240))?.plain).toBeFalsy();
  });

  it("says nothing where every second would fit as well: a clock that ticks and shows it", async () => {
    const ticks = Array.from({ length: 230 }, (_, i) => 3 + i);
    expect((await matchClicks(shown(ticks, 1.4), await heardClicks(room(240, ticks), []), 240))?.plain).toBeFalsy();
  });

  it("says nothing from a handful of moments, or once talking covers them", async () => {
    const heard = await heardClicks(room(240, keys), []);
    expect(await matchClicks(shown(keys.slice(0, 30), 1.4), heard, 240)).toBeUndefined();
    const talked = await heardClicks(room(240, keys), [{ start: 0, end: 240 }]);
    expect(talked.sharp.every(v => v === 0)).toBe(true);
    expect(await matchClicks(shown(keys, 1.4), talked, 240)).toBeUndefined();
  });

  it("goes by the minutes with the most keys, and reads the screen where they can fall", async () => {
    const heard = await heardClicks(room(240, [...typing(60).map(t => t / 4 + 125), 10, 70, 71, 72]), []);
    expect(clickiest(heard, Infinity, 2)).toEqual([2, 1]);
    // What was heard after the two stopped sharing a clock is nobody's.
    expect([clickiest(heard, 120), clickiest(heard, 71.5), clickiest(heard, 5)]).toEqual([[1, 0], [1, 0], []]);
    expect(clickiest({ sharp: new Float32Array(40_000) })).toEqual([]);
    // A screen that starts up to a minute either way shows a minute's keys in that minute or one beside it.
    expect(screenMinutes([2, 0], 900)).toEqual([2, 0, 1, 3]);
    expect(screenMinutes([5], 330)).toEqual([5, 4]);
  });
});

describe("the moments a still screen changed", () => {
  it("leaves out a caret, a spot that keeps changing by itself and noise, and keeps what is typed", () => {
    const caret = Array.from({ length: 12 }, (_, i): ScreenMoment => [10 + i * 0.53, 4, 50, 20]);
    const typed = Array.from({ length: 6 }, (_, i): ScreenMoment => [30 + i * 0.2, 4, 50 + i * 2, 20]);
    const twice: ScreenMoment[] = [[40, 9, 80, 40], [42, 9, 80, 40]];
    expect(answers([...caret, ...typed, ...twice, [50, 2, 10, 10]])).toEqual([...typed, ...twice]);
  });

  it("finds the pixels that changed by more than the picture's own noise", () => {
    const before = new Uint8Array(12).fill(20), after = before.slice();
    after[5] = 23; // Three levels are noise.
    expect(changedPixels(before, after, 4)).toBeUndefined();
    after[1] = 60; after[10] = 0;
    expect(changedPixels(before, after, 4)).toEqual({ pixels: 2, x: 1.5, y: 1 });
  });
});

/** `changes`: how many times the screen has changed by a second. */
const world = vi.hoisted(() => ({ audio: undefined as unknown, windows: [] as number[], changes: undefined as unknown as (at: number) => number, gate: undefined as Promise<void> | undefined }));
vi.mock("@scarlet/render", async real => ({ ...await real<object>(), resolveMediaFileAsync: async (_: string, media: VideoMedia) => media.path }));
vi.mock("./recordingAudio.js", () => ({ recordingWav: async () => ({ ...world.audio as object, release: () => {} }) }));
vi.mock("./pictureReading.js", async real => {
  const actual = await real<typeof import("./pictureReading.js")>();
  // Ten letters of three pixels: each change is the next one's.
  const withFrames: typeof actual.withFrames = async (_ctx, _media, _file, _name, { start, end, fps }, keep) => {
    world.windows.push(start);
    await world.gate;
    for (let i = 0; start + i / fps < end; i++) {
      const at = start + i / fps, rgb = Buffer.alloc(8 * 4 * 3, 10), changes = world.changes(at);
      for (let letter = 0; letter < 10; letter++) rgb.fill(20 + 60 * (Math.floor((changes - letter + 9) / 10) % 3), letter * 9, letter * 9 + 9);
      keep(at, rgb);
    }
    return [];
  };
  return { ...actual, withFrames, readingFrameSize: async () => ({ width: 8, height: 4 }), pictureReader: (spec: Parameters<typeof actual.pictureReader>[0]) => {
    const kept = new Map<string, unknown>();
    return { ...actual.pictureReader(spec), read: async (ctx: Ctx, media: VideoMedia, range: { from: number; to: number }, opts: { waitMs: number }) => {
      const key = `${media.id}@${range.from}`, window = { index: range.from / spec.window, start: range.from, end: range.to };
      const job = kept.has(key) ? undefined : spec.read(ctx, media, media.path, window, new AbortController().signal).then(value => { kept.set(key, value); });
      await Promise.race([job, new Promise(resolve => setTimeout(resolve, opts.waitMs))]);
      return { ready: kept.has(key) ? [{ ...window, value: kept.get(key) }] : [] };
    } };
  } };
});

describe("lining a screen recording up", () => {
  const ctx = { paths: { media: () => "" }, db: { prepare: () => ({ get: () => undefined }) }, repos: { transcripts: { get: () => undefined } }, log: () => {}, projectSignal: () => new AbortController().signal } as unknown as Ctx;
  const talk = { id: "talk", projectId: "prj", kind: "audio", name: "talk", path: "talk.wav", duration: 900 } as VideoMedia;
  const screen = (id: string, duration = 900) => ({ id, projectId: "prj", kind: "video", name: id, path: `${id}.mp4`, duration }) as VideoMedia;
  const keys = typing(300).map(t => t + 200);
  beforeEach(() => { world.windows = []; world.gate = undefined; world.audio = room(900, keys); });

  it("reads only the minutes with keys and clicks, and answers from what it kept when asked again", async () => {
    // The screen started 2 s after the talk, and shows a letter 0.05 s after each key.
    world.changes = at => keys.findLastIndex(key => key - 2 + 0.05 <= at) + 1;
    const found = await clickSync(ctx, talk, screen("scr"));
    // Minutes 3 to 8 have keys, and a screen that starts within a minute shows them in minutes 2 to 9.
    expect(found).toMatchObject({ done: true, within: 60, ofSeconds: 480, readSeconds: 480, match: { plain: true, uncertainty: 0.06 } });
    expect(Math.abs(found.match!.offset - 2)).toBeLessThan(0.04);
    expect([...world.windows].sort((a, b) => a - b)).toEqual([120, 180, 240, 300, 360, 420, 480, 540]);
    expect(await clickSync(ctx, talk, screen("scr"))).toEqual(found);
    expect(world.windows).toHaveLength(8);
  });

  it("goes by the minutes the two share when the camera ran on long after the screen stopped", async () => {
    // Typing for ten minutes once the screen had stopped, faster than while it ran.
    const during = typing(300), after = typing(600, 9).flatMap(t => [t + 900, t + 900.06]);
    world.audio = room(1560, [...during, ...after]);
    world.changes = at => during.findLastIndex(key => key - 2 + 0.05 <= at) + 1;
    const found = await clickSync(ctx, { ...talk, id: "long", duration: 1560 }, screen("short", 320));
    expect(found).toMatchObject({ done: true, ofSeconds: 320, match: { plain: true } });
    expect(Math.abs(found.match!.offset - 2)).toBeLessThan(0.04);
  });

  it("stops after four minutes of a picture that never holds still, as a camera's doesn't", async () => {
    world.changes = at => Math.round(at * 30);
    expect(await clickSync(ctx, talk, screen("cam"))).toEqual({ within: 60, moments: 0, readSeconds: 240, ofSeconds: 480, done: true, reason: "Its picture never holds still, as a screen's does." });
    expect(world.windows).toHaveLength(4);
  });

  it("answers with how far it has read when the wait is over", async () => {
    let open = () => {};
    world.gate = new Promise(resolve => { open = resolve; });
    world.changes = () => 0;
    expect(await clickSync(ctx, talk, screen("slow"), { waitMs: 20 })).toMatchObject({ done: false, readSeconds: 0, ofSeconds: 480 });
    // The first four minutes say whether it is a screen at all. Until they do, no more of it is read.
    expect(world.windows).toHaveLength(4);
    open();
    expect(await clickSync(ctx, talk, screen("slow"))).toMatchObject({ done: true, readSeconds: 480, ofSeconds: 480 });
  });

  it("reads nothing of the screen where no key or click is heard", async () => {
    world.audio = { samples: 900 * RATE, pcm: async (from: number, to: number) => new Int16Array(Math.round((to - from) * RATE)) };
    expect(await clickSync(ctx, talk, screen("scr"))).toMatchObject({ done: true, ofSeconds: 0, reason: expect.stringContaining("No key or click is heard") });
    expect(world.windows).toEqual([]);
  });
});
