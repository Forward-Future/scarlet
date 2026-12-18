// @vitest-environment happy-dom
import { setImmediate as soon } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachFastFileStream, notifyFastStreamPause, notifyFastStreamPlay, notifyFastStreamSeek, resetFastStreamCache } from "./fastFileStream";

type Range = [number, number];

function box(type: string, ...parts: Uint8Array[]) {
  const bytes = Uint8Array.from([0, 0, 0, 0, ...[...type].map(c => c.charCodeAt(0)), ...parts.flatMap(p => [...p])]);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  return bytes;
}
const join = (parts: Uint8Array[]) => Uint8Array.from(parts.flatMap(p => [...p]));
/** A box that begins with these numbers. */
const numbers = (type: string, ...values: number[]) => {
  const bytes = new Uint8Array(values.length * 4), view = new DataView(bytes.buffer);
  values.forEach((value, i) => view.setUint32(i * 4, value));
  return box(type, bytes);
};
const TIMESCALE = 30000;
const init = join([box("ftyp"), box("moov", box("trak", box("mdia", numbers("mdhd", 0, 0, 0, TIMESCALE, 0),
  box("minf", box("stbl", box("stsd", Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 1), box("avc1", new Uint8Array(78), box("avcC", Uint8Array.of(1, 0x64, 0, 0x1f, 0xff)))))))))]);
const units = (seconds: number) => Math.round(seconds * TIMESCALE);
/** A fragment as the engine's stream has them: when it is decoded, how long after that its first picture shows, how many bytes
 * that one takes and how long all of them last. The pretend buffer reads which footage it holds from the rest. */
const fragment = (decode: number, wait: number, bytes: number, [from, to]: Range) => {
  const count = Math.max(1, Math.round((to - from) * 30));
  return join([
    box("moof", box("traf", numbers("tfhd", 0x20038, 1, Math.round(units(to - from) / count), bytes, 0x1010000),
      numbers("tfdt", 0, units(decode)), numbers("trun", 0x1000a05, count, 0, 0x2000000, bytes, units(wait)))),
    box("mdat", new Uint8Array(new Float64Array([from, to]).buffer)),
  ]);
};

/** Where the video is playing. */
let playhead = 0;
/** Seconds before its pictures that the sound of what is held ends. */
let soundEnds = 0;
/** Seconds of pictures that go with the ones after them. Stored out of order, the last pictures before a cut build on one behind it. */
let goToo = 0;
/** An append or a removal takes a moment, in which the video goes on saying how far it is. */
let meanwhile = () => {};

/** Holds `room` seconds and refuses what doesn't fit, whole, as WebKit's does past 304 MB. */
class LimitedBuffer extends EventTarget {
  updating = false;
  timestampOffset = 0;
  /** Times footage that was about to play was put in a second time, which stops WebKit's playback for a moment. */
  again = 0;
  /** What is held, each part from one keyframe to the next. */
  private parts: Range[] = [];
  constructor(private room: number) { super(); }
  get held() {
    const held: Range[] = [];
    for (const [from, to] of this.parts) {
      const last = held.at(-1);
      if (last && from < last[1] + 1e-6) last[1] = to; else held.push([from, to]);
    }
    return held;
  }
  get buffered() {
    const held = this.held;
    return { length: held.length, start: (i: number) => held[i]![0], end: (i: number) => held[i]![1] - soundEnds };
  }
  private update(change: () => void) {
    if (this.updating) throw new DOMException("busy", "InvalidStateError");
    this.updating = true;
    void (async () => {
      for (let i = 0; i < 3; i++) { await soon(); meanwhile(); }
      change();
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    })();
  }
  /** What stays once footage goes, or other footage takes its place. All up to the next keyframe goes with it, as its
   * pictures build on the ones before. */
  private without(from: number, to: number) {
    return this.parts.flatMap(([a, b]): Range[] => b <= from || a >= to ? [[a, b]] : a < from - goToo ? [[a, from - goToo]] : []);
  }
  appendBuffer(bytes: Uint8Array) {
    const added: Range[] = [], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const time = (t: number) => units(t + this.timestampOffset) / TIMESCALE;
    for (let at = 0; at < bytes.length; at += view.getUint32(at)) {
      if (String.fromCharCode(...bytes.subarray(at + 4, at + 8)) === "mdat") added.push([time(view.getFloat64(at + 8, true)), time(view.getFloat64(at + 16, true))]);
    }
    const seconds = [...this.parts, ...added].reduce((sum, [from, to]) => sum + to - from, 0);
    if (added.length && seconds > this.room) throw new DOMException("full", "QuotaExceededError");
    const next = this.held.find(([from, to]) => from <= playhead && playhead < to);
    if (next && added.some(([from, to]) => to > playhead && (from + to) / 2 < next[1])) this.again++;
    this.update(() => {
      for (const [from, to] of added) this.parts = [...this.without(from, to), [from, to] as Range].sort((a, b) => a[0] - b[0]);
    });
  }
  /** WebKit rounds `to`, which can put it past a keyframe it was meant for. */
  remove(from: number, to: number) { this.update(() => { this.parts = this.without(from, Math.round(to * 1e7) / 1e7); }); }
  abort() {}
}

let room = 0, opened: LimitedMediaSource[] = [];
class LimitedMediaSource extends EventTarget {
  static isTypeSupported() { return true; }
  readyState = "closed";
  duration = NaN;
  buffer!: LimitedBuffer;
  constructor() { super(); opened.push(this); }
  addSourceBuffer() { return this.buffer = new LimitedBuffer(room); }
  endOfStream() { this.readyState = "ended"; }
}

beforeEach(() => {
  resetFastStreamCache();
  opened = [];
  vi.stubGlobal("MediaSource", LimitedMediaSource);
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)" });
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:http://127.0.0.1/${opened.length}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

interface Clip {
  length: number;
  /** Seconds of it that a buffer holds: 14 for 170 Mbps, 86 for 28 Mbps. */
  room: number;
  /** Seconds of it that a download brings each quarter second, read or not. */
  arrives: number;
  /** Seconds between keyframes, each of which starts a fragment. Several take turns. */
  gop?: number | number[];
  /** Seconds of it that are in before a download's first read, as after a hitch. */
  first?: number;
  /** Its pictures are stored out of order. A download from its very start is timed two pictures late, and the sound
   * of a fragment ends before its pictures do. */
  bframes?: boolean;
  /** Seconds of pictures stored after a keyframe that show before it. */
  leading?: number;
  /** Seconds before its start that stayed in the file, as when it was cut without encoding it again. A download from the
   * start plays those too, and is late by as much. */
  kept?: number;
  /** Nothing moves in it, so every keyframe takes as many bytes. */
  still?: boolean;
  /** A stretch the file has nothing for. */
  missing?: Range;
}

/** Plays a clip at 3×, a quarter second at a time. The clock moves only over footage that is held. */
async function play({ length, room: holds, arrives, gop = 0.5, first = [gop].flat()[0]!, bframes, leading = 0, kept = 0, still: same, missing }: Clip) {
  room = holds;
  playhead = 0;
  soundEnds = bframes ? 0.05 : 0;
  goToo = bframes ? 0.1 : 0;
  const downloads = new Set<() => void>();
  const seen = { file: 0, asked: 0, unread: 0, waited: 0, stops: [] as number[] };
  /** When each keyframe shows, and where the clip ends. */
  const keys = [-kept];
  for (const gops = [gop].flat(); keys.at(-1)! < length - 1e-6;) keys.push(Math.min(length, keys.at(-1)! + gops[(keys.length - 1) % gops.length]!));
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    seen.asked++;
    // From the keyframe before the moment asked for, which past the end is the last one.
    const asked = Number(new URL(url).searchParams.get("start"));
    let next = Math.max(0, keys.slice(0, -1).findLastIndex(k => k <= asked + 1e-6)), owed = first, waiting = 0, wake = () => {};
    let unread: Uint8Array[] = [];
    const fromStart = !next, late = fromStart ? kept + (bframes ? 2 / 30 : 0) : 0;
    const more = () => next < keys.length - 1;
    const arrive = () => {
      for (; more() && owed >= keys[next + 1]! - keys[next]! - 1e-6; next++) {
        const key = keys[next]!, end = keys[next + 1]!;
        owed -= end - key;
        if (missing && key >= missing[0] && key < missing[1]) continue;
        const from = key - (next ? leading : 0) + late, to = end - (end < length ? leading : 0) + late;
        // Only a download from the start decodes the pictures ahead of a keyframe on time.
        unread.push(fragment(fromStart ? from : key, fromStart && next ? leading : 0, same ? 7000 : 7000 + next * 7919 % 4096, [from, to]));
        waiting += end - key;
      }
      owed += arrives;
      seen.unread = Math.max(seen.unread, waiting);
      wake();
    };
    const stop = () => downloads.delete(arrive);
    options.signal!.addEventListener("abort", stop);
    downloads.add(arrive);
    arrive();
    let head: Uint8Array[] = [init];
    return new Response(new ReadableStream<Uint8Array>({
      // WebKit goes on loading a response nobody reads. The next read gets all of it.
      async pull(controller) {
        while (!unread.length && more()) await new Promise<void>(resolve => { wake = resolve; });
        if (!unread.length) { stop(); return controller.close(); }
        const bytes = join([...head, ...unread]);
        head = [];
        unread = [];
        waiting = 0;
        controller.enqueue(bytes);
      },
      cancel() { stop(); },
    }, { highWaterMark: 0 }));
  });

  const video = document.createElement("video"), file = "http://127.0.0.1:4321/api/media/m/file";
  let src = file, paused = false, still = 0, source: LimitedMediaSource | undefined;
  const settle = async () => { for (let quiet = 0; quiet < 6; quiet = source?.buffer?.updating ? 0 : quiet + 1) await soon(); };
  const say = (event: string) => video.dispatchEvent(new Event(event));
  meanwhile = () => { if (!paused) say("timeupdate"); };
  Object.defineProperties(video, {
    paused: { get: () => paused },
    ended: { get: () => playhead >= length },
    readyState: { get: () => 4 },
    videoWidth: { get: () => 1920 },
    duration: { get: () => length },
    currentTime: { get: () => playhead, set: (t: number) => { playhead = t; void soon().then(() => say("seeking")); } },
    src: { get: () => src, set: (url: string) => {
      src = url;
      source = url === file ? undefined : opened.at(-1);
      if (!source) seen.file++;
      const from = source;
      queueMicrotask(() => {
        if (!from) return say("loadedmetadata");
        from.readyState = "open";
        from.dispatchEvent(new Event("sourceopen"));
      });
    } },
  });
  vi.spyOn(video, "play").mockImplementation(async () => { paused = false; });
  vi.spyOn(video, "pause").mockImplementation(() => { paused = true; });
  video.playbackRate = 3;
  const leave = attachFastFileStream(video, file);
  say("playing");
  await settle();
  return {
    seen, leave,
    get at() { return playhead; },
    get held() { return source?.buffer.held ?? []; },
    get again() { return source?.buffer.again; },
    get open() { return downloads.size; },
    /** The stream told the video where it ends. */
    get finished() { return source?.readyState === "ended"; },
    /** Lets `seconds` go by, or as long as it takes to get to the end. */
    async run(seconds = length * 2) {
      for (let tick = 0; tick < seconds * 4 && playhead < length && still < 40; tick++) {
        for (const arrive of [...downloads]) arrive();
        await settle();
        const here = this.held.find(([from, to]) => from <= playhead + 0.05 && playhead < (to < length ? to - 0.02 : to));
        if (paused || source && !here) {
          if (!paused) seen.waited++;
          if (!paused && ++still === 3) seen.stops.push(playhead);
          continue;
        }
        still = 0;
        playhead = Math.min(playhead + 0.75, here?.[1] ?? length, length);
        say("timeupdate");
        await settle();
      }
    },
    /** Footage goes missing from the buffer, `ahead` seconds before it plays. */
    async lose(ahead: number, seconds: number) { source!.buffer.remove(playhead + ahead, playhead + ahead + seconds); await settle(); },
    async seek(time: number) { still = 0; notifyFastStreamSeek(video, time); playhead = time; say("seeking"); await settle(); },
    async pause() { notifyFastStreamPause(video); paused = true; say("pause"); await settle(); },
    async resume() { notifyFastStreamPlay(video); paused = false; still = 0; say("play"); say("playing"); await settle(); },
  };
}

it.each([
  ["a heavy clip that is read as it is played", { length: 60, room: 14, arrives: 1 }],
  ["a heavy clip that is read much faster", { length: 60, room: 14, arrives: 9 }],
  ["a heavy clip at 29.97 frames a second", { length: 60, room: 14, arrives: 3, gop: 50 * 1001 / 30000 }],
  ["a heavy clip after a hitch let a lot of it in", { length: 60, room: 14, arrives: 3, first: 20 }],
  ["the heaviest clip", { length: 40, room: 5, arrives: 3 }],
  ["a camera's clip where every picture is a keyframe", { length: 40, room: 5, arrives: 3, gop: 1 / 60 }],
  ["a heavy clip with B-frames and a keyframe every two seconds", { length: 60, room: 14, arrives: 3, gop: 2, bframes: true }],
  ["a long clip on a busy computer", { length: 240, room: 86, arrives: 3 }],
  ["a long clip on a quiet computer", { length: 240, room: 86, arrives: 20 }],
  ["a long clip with a keyframe every two seconds", { length: 240, room: 86, arrives: 20, gop: 2 }],
  ["a long clip with B-frames", { length: 240, room: 86, arrives: 20, gop: 2, bframes: true }],
  ["a long clip whose keyframes come after pictures stored behind them", { length: 240, room: 86, arrives: 9, gop: 2.5, bframes: true, leading: 4 / 30 }],
  ["a clip cut without encoding it again", { length: 120, room: 86, arrives: 9, gop: [2, 0.7, 0.5, 3.1, 0.9], bframes: true, kept: 1.3 }],
  ["a still screen recording with a keyframe every eight seconds", { length: 240, room: 200, arrives: 20, gop: 8, still: true }],
  ["a screen recording with B-frames and a keyframe every eight seconds", { length: 240, room: 200, arrives: 4, gop: 8, bframes: true }],
  ["a web video with a keyframe every ten seconds on a slow disk", { length: 240, room: 200, arrives: 2.25, gop: 10.4, first: 0, bframes: true }],
] satisfies Array<[string, Clip]>)("plays %s through at 3×, without a stop or a drop to the file", async (_, clip: Clip) => {
  const watched = await play(clip);
  await watched.run();
  expect({ at: watched.at, stops: watched.seen.stops, waited: watched.seen.waited, again: watched.again, file: watched.seen.file, finished: watched.finished })
    .toEqual({ at: clip.length, stops: [], waited: 0, again: 0, file: 0, finished: true });
  // Neither a download that nobody reads nor a new one at every moment.
  expect(watched.seen.unread).toBeLessThanOrEqual(Math.max(clip.first ?? 0, clip.arrives * 2) + Math.max(...[clip.gop ?? 0.5].flat()));
  expect(watched.seen.asked).toBeLessThan(clip.length / 2);
  expect(watched.open).toBe(0);
  watched.leave();
});

it.each([
  ["a heavy clip", { length: 120, room: 14, arrives: 3 }],
  ["a long clip", { length: 120, room: 86, arrives: 3 }],
  ["a clip that is read little faster than it is played", { length: 120, room: 86, arrives: 1 }],
  ["a camera's clip where every picture is a keyframe", { length: 120, room: 14, arrives: 3, gop: 1 / 30, first: 0.1 }],
  ["a heavy clip with B-frames", { length: 120, room: 14, arrives: 9, gop: 2, bframes: true }],
  ["a long clip with B-frames", { length: 120, room: 86, arrives: 9, gop: 2, bframes: true, leading: 4 / 30 }],
  ["a clip cut without encoding it again", { length: 120, room: 86, arrives: 9, gop: [2, 0.7, 0.5, 3.1, 0.9], bframes: true, kept: 1.3 }],
] satisfies Array<[string, Clip]>)("plays on from wherever the playhead is put in %s", async (_, clip: Clip) => {
  const watched = await play(clip);
  await watched.run(4);
  // To the start twice, far ahead and back, a little back, and into what is still held while another part is read:
  // after a look at an earlier part, and at a later one.
  for (const [time, lookAt] of [[0], [70], [84, 20], [11], [100], [97], [0], [14, 90], [105]] as Array<[number, number?]>) {
    if (lookAt !== undefined) await watched.seek(lookAt);
    await watched.seek(time);
    await watched.run(4);
    expect({ from: time, played: watched.at - time > 10, stops: watched.seen.stops, file: watched.seen.file })
      .toEqual({ from: time, played: true, stops: [], file: 0 });
  }
  await watched.run();
  expect({ at: watched.at, stops: watched.seen.stops, file: watched.seen.file }).toEqual({ at: clip.length, stops: [], file: 0 });
  watched.leave();
});

it("plays on from the start after the part behind it was read on its own", async () => {
  const watched = await play({ length: 68, room: 26, arrives: 9, gop: 8, first: 20, bframes: true, leading: 4 / 30 });
  // The start has gone by now. Read again, it is late, and takes the place of the part that wasn't.
  await watched.run(10);
  await watched.seek(10);
  await watched.run(1);
  await watched.seek(0);
  await watched.run();
  expect({ at: watched.at, stops: watched.seen.stops, waited: watched.seen.waited, file: watched.seen.file }).toEqual({ at: 68, stops: [], waited: 0, file: 0 });
  watched.leave();
});

it.each([
  ["while there is time to read it again", 5, 9],
  ["just before it plays", 0.4, 9],
  ["just before it plays, in a clip that is read little faster than it is played", 0.4, 1.25],
  ["just before it plays, with the clip read to its end", 0.4, 60],
])("reads footage again that went missing %s", async (_, ahead, arrives) => {
  const watched = await play({ length: 60, room: 86, arrives, gop: 2, bframes: true });
  await watched.run(5);
  await watched.lose(ahead, 1);
  await watched.run();
  expect({ at: watched.at, file: watched.seen.file }).toEqual({ at: 60, file: 0 });
  // At most a second of standing still.
  expect(watched.seen.waited).toBeLessThanOrEqual(4);
  expect(watched.seen.asked).toBeLessThan(12);
  watched.leave();
});

it.each([
  ["the stream has nothing for a stretch, and that is known ahead of time", 9, [32, 36]],
  ["the stream has nothing for a stretch, and the playhead gets there first", 0.6, [32, 36]],
  ["the stream has nothing at the playhead, only later on", 3, [0, 2]],
] satisfies Array<[string, number, Range]>)("goes on with the file where %s", async (_, arrives, missing) => {
  const watched = await play({ length: 40, room: 86, arrives, gop: 2, missing });
  await watched.run();
  expect({ at: watched.at, file: watched.seen.file, open: watched.open }).toEqual({ at: 40, file: 1, open: 0 });
  expect(watched.seen.asked).toBeLessThan(12);
  watched.leave();
});

it("doesn't ask again and again for the rest of a clip that ends before it says", async () => {
  const watched = await play({ length: 40, room: 86, arrives: 9, gop: 2, missing: [38, 40] });
  await watched.run(20);
  expect({ at: watched.at, file: watched.seen.file, finished: watched.finished }).toEqual({ at: 38, file: 0, finished: true });
  expect(watched.seen.asked).toBeLessThan(7);
  watched.leave();
});

it("stops the download on a pause and on leaving, and reads on where it stopped", async () => {
  const watched = await play({ length: 60, room: 14, arrives: 3 });
  await watched.run(2);
  await watched.pause();
  expect(watched.open).toBe(0);
  const at = watched.at;
  await watched.run(2);
  expect(watched.at).toBe(at);
  await watched.resume();
  await watched.run(4);
  expect({ played: watched.at - at > 10, stops: watched.seen.stops, file: watched.seen.file }).toEqual({ played: true, stops: [], file: 0 });
  await watched.seek(40);
  expect(watched.open).toBe(1);
  watched.leave();
  expect(watched.open).toBe(0);
});
