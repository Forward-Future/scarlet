import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { LocalWhisperModel } from "../transcribe/localModel.js";
import { rememberLast } from "../util.js";
import { faces, faceSamples } from "./faces.js";
import { pictureReader, readingIdentity, withFrames, type VideoMedia } from "./pictureReading.js";
import { pictureLane } from "./pictureWork.js";
import * as machine from "./machine.js";
import { fullProxyVariants, previewIdentity } from "./previewPictures.js";

let root: string;
let live: AbortController, media: AbortController;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "picture-reading-"));
  mkdirSync(join(root, "media"));
  writeFileSync(join(root, "media", "clip.mp4"), "not a video: the reading under test never decodes it");
  live = new AbortController();
  media = new AbortController();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ctx = () => ({
  paths: { root, tmp: join(root, "tmp"), waveforms: () => join(root, "waveforms"), media: () => join(root, "media") },
  log: () => {}, track: <T>(p: Promise<T>) => p, settings: () => ({ render: { hwaccel: "none" } }),
  projectSignal: () => live.signal, mediaSignal: () => media.signal,
}) as unknown as Ctx;
const video = (over: Partial<VideoMedia> = {}): VideoMedia =>
  ({ id: "med_1", projectId: "prj_1", kind: "video", path: "clip.mp4", duration: 150, hash: "h1", ...over }) as VideoMedia;

/** A reading that records each window it reads and answers with the window's bounds. */
function counting(version = 1, fail?: number) {
  const reads: number[] = [];
  const reader = pictureReader<{ start: number; end: number }>({ name: "test-reading", window: 60, identity: m => `${version}:${m.hash}`,
    async read(_ctx, _media, _file, { index, start, end }) {
      reads.push(index);
      if (index === fail) throw new Error("the decoder stopped");
      return { start, end };
    } });
  return { reads, reader };
}

describe("reading a video's picture a window at a time", () => {
  it("reads the windows asked for, then the rest, keeps them, and answers again from what it kept", async () => {
    const { reads, reader } = counting();
    const first = await reader.read(ctx(), video(), { from: 70, to: 100 });
    expect(first).toMatchObject({ from: 70, to: 100, readSeconds: 30, done: true });
    expect(first.ready.map(w => w.value)).toEqual([{ start: 60, end: 120 }]);
    // The rest of the video is read in the background, in order.
    await expect.poll(() => reads).toEqual([1, 0, 2]);
    // Reading the final window and publishing its checkpoint are separate asynchronous steps.
    await expect.poll(() => JSON.parse(readFileSync(join(root, "waveforms", "med_1.test-reading.json"), "utf8")).chunks[2])
      .toEqual({ start: 120, end: 150 });
    const whole = await reader.read(ctx(), video(), {});
    expect(whole.all.map(w => [w.index, w.start, w.end])).toEqual([[0, 0, 60], [1, 60, 120], [2, 120, 150]]);
    expect(reads).toEqual([1, 0, 2]);
    // A new engine reads what was kept rather than the video.
    const again = counting();
    expect((await again.reader.read(ctx(), video(), {})).done).toBe(true);
    expect(again.reads).toEqual([]);
  });

  it("keeps the original clock, analyzing requested batches first and filling gaps in one decode", async () => {
    const reads: [number, number, boolean][] = [];
    const reader = pictureReader<number[]>({
      name: "samples", window: 10, identity: () => "new",
      group: { windows: 6, previousIdentity: () => "old", slice: (values, start, end) => values.filter(t => t >= start && t < end) },
      async read(_ctx, _media, _file, { start, end, unasked, select }) {
        reads.push([start, end, !!unasked]);
        return Array.from({ length: (end - start) / 10 }, (_, i) => start + i * 10).filter(select ?? (() => true));
      },
    });
    const first = await reader.read(ctx(), video(), { from: 14, to: 46 });
    expect(first.ready.map(w => w.value)).toEqual([[10], [20], [30], [40]]);
    expect(reads[0]).toEqual([0, 60, false]);
    expect(first.all.map(w => w.index)).toEqual([1, 2, 3, 4]);
    const whole = await reader.read(ctx(), video(), {});
    expect(whole.ready.flatMap(w => w.value)).toEqual(Array.from({ length: 15 }, (_, i) => i * 10));
    expect(reads.map(([start, end]) => [start, end])).toEqual([[0, 60], [0, 60], [60, 120], [120, 150]]);
  });

  it("splits matching old readings, including empty batches and the short last window, but ignores stale ones", async () => {
    const path = join(root, "waveforms", "med_1.samples.json");
    mkdirSync(join(root, "waveforms"));
    writeFileSync(path, JSON.stringify({ identity: "old:h1", chunks: { 0: [0, 10, 59], 2: [149] } }));
    media.abort();
    const reader = pictureReader<number[]>({
      name: "samples", window: 10, identity: m => "new:" + m.hash,
      group: { windows: 6, previousIdentity: m => "old:" + m.hash, slice: (values, start, end) => values.filter(t => t >= start && t < end) },
      async read() { return [5]; },
    });
    const kept = await reader.read(ctx(), video(), { from: 0, to: 60 });
    expect(kept.ready.map(w => w.value)).toEqual([[0], [10], [], [], [], [59]]);
    expect(kept.all.slice(6).map(w => [w.index, w.value])).toEqual([[12, []], [13, []], [14, [149]]]);
    const changed = await reader.read(ctx(), video({ hash: "h2" }), { from: 0, to: 10 });
    expect(changed.ready[0]?.value).toEqual([5]);
  });

  it("reads again what was kept under another reading", async () => {
    await counting(1).reader.read(ctx(), video(), {});
    const changed = counting(2);
    await changed.reader.read(ctx(), video(), { to: 10 });
    expect(changed.reads[0]).toBe(0);
  });

  it("answers with what is ready when it can't wait, and says why reading stopped", async () => {
    const { reader } = counting(1, 1);
    const partial = await reader.read(ctx(), video(), {}, { waitMs: 0 });
    expect(partial.done).toBe(false);
    // Asked again, the window is read again, and the answer waits for it to stop.
    expect(await reader.read(ctx(), video(), { from: 60, to: 120 }, { waitMs: 5000 })).toMatchObject({ done: false, readSeconds: 0, error: "the decoder stopped" });
  });

  it("holds what nobody asked for while the project's media work is paused", async () => {
    media.abort();
    const { reads, reader } = counting();
    expect((await reader.read(ctx(), video(), { to: 30 })).done).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reads).toEqual([0]);
  });

  it("tells a reading which windows nobody asked for", async () => {
    const seen: Array<[number, boolean | undefined]> = [];
    const reader = pictureReader<number>({ name: "test-asked", window: 60, identity: m => String(m.hash),
      async read(_ctx, _media, _file, { index, unasked }) { seen.push([index, unasked]); return index; } });
    await reader.read(ctx(), video(), { from: 70, to: 100 });
    await expect.poll(() => seen).toEqual([[1, false], [0, true], [2, true]]);
  });

  it("refuses what has no picture to read, or no file", async () => {
    const { reader } = counting();
    await expect(reader.read(ctx(), video({ kind: "audio" } as Partial<VideoMedia>), {})).rejects.toThrow("Only a video has a picture to read.");
    await expect(reader.read(ctx(), video({ duration: 0 }), {})).rejects.toThrow("still being prepared");
    await expect(reader.read(ctx(), video({ path: "gone.mp4" }), {})).rejects.toThrow("file is missing");
    await expect(reader.read(ctx(), video(), { from: 200 })).rejects.toThrow("Choose a range inside the recording's 150.00 s.");
  });
});

describe("reading faces across detector batches", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // Only stand in for inference. A white frame stands for a sighting, so the decoder,
  // sample clock, saved windows and tracker all work from the pictures in the file.
  async function recording(filter: string) {
    media.abort(); // Keep unrequested batches unread until the test asks for them.
    await ffmpeg(["-f", "lavfi", "-i", "color=black:s=64x36:r=4:d=13", "-vf", filter,
      "-fps_mode", "vfr", "-c:v", "libx264", "-y", join(root, "media", "clip.mp4")]);
    vi.spyOn(LocalWhisperModel.prototype, "get").mockResolvedValue("model");
    const worker = vi.spyOn(audioWorker, "request").mockImplementation(async message => {
      if (message.kind !== "faces") throw new Error("Expected face detection");
      const rgb = readFileSync(message.frames), size = message.width * message.height * 3;
      const face = { box: [0.2, 0.2, 0.4, 0.6], score: 0.9, yaw: 0, eyes: [0.3, 0.3] };
      return Array.from({ length: rgb.length / size }, (_, i) => rgb[i * size]! > 128 ? [face] : []);
    });
    return { clip: video({ duration: 13 }), worker };
  }

  it("keeps a short sync query on the same clock as a full read when its batch starts in a picture gap", async () => {
    // A separate seek to 10 s would hand over the white picture at 12 s as frame zero.
    const { clip, worker } = await recording("drawbox=c=white:t=fill:enable='eq(t,12)',select='lt(t,10)+gte(t,12)'");
    const short = await faceSamples(ctx(), clip, { from: 10, to: 13 });
    expect(short.done).toBe(true);
    expect(short.samples.filter(s => s.faces.length).map(s => s.at)).toEqual([12]);
    expect(worker).toHaveBeenCalledTimes(1);
    const whole = await faceSamples(ctx(), { ...clip, id: "other" }, { from: 0, to: 13 });
    expect(whole.done).toBe(true);
    expect(whole.samples.filter(s => s.at >= 10)).toEqual(short.samples);
  });

  it("waits for the neighboring batch to confirm a face even when the requested samples are cached", async () => {
    // The earlier pair would give a plausible but incomplete track on its own.
    const { clip, worker } = await recording("drawbox=c=white:t=fill:enable='eq(t,4)+eq(t,4.5)+eq(t,9.5)+eq(t,10)'");
    const range = { from: 4, to: 10 };
    const short = await faceSamples(ctx(), clip, range);
    expect(short.samples.filter(s => s.faces.length).map(s => s.at)).toEqual([4, 4.5, 9.5]);
    worker.mockRejectedValueOnce(new Error("neighbor unavailable"));
    expect(await faces(ctx(), clip, range)).toMatchObject({
      done: false, readSeconds: 0, tracks: [], spans: [], error: "neighbor unavailable",
    });
    const result = await faces(ctx(), clip, range);
    expect(result).toMatchObject({ done: true, readSeconds: 6, spans: [{ start: 4, end: 4.75 }, { start: 9.5, end: 10.25 }] });
    expect(result.tracks).toHaveLength(1);
    expect(worker).toHaveBeenCalledTimes(3);
  });
});

describe("decoding frames for a reading", () => {
  it("interrupts a background scan mid-batch without handing over the same frames twice", async () => {
    const clip = join(root, "media", "bars.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=8:duration=2", "-threads", "1", "-c:v", "libx264", "-y", clip]);
    const context = ctx(), lane = pictureLane(context);
    const healthy = { concurrency: 3, burst: 1, lowMemory: false };
    const low = { concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true };
    const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue(healthy);
    const seen: number[] = [];
    const read = withFrames(context, video({ path: "bars.mp4" }), clip, "test-frames",
      { start: 0, end: 2, fps: 4, width: 160, height: 90, signal: live.signal, batch: 3, background: true },
      at => {
        seen.push(at);
        if (seen.length === 5) {
          limits.mockReturnValue(low);
          lane.memoryChanged(low);
        }
        return true;
      }, async (_, times) => times);
    try {
      await vi.waitFor(() => expect(lane.queued).toBe(1));
      expect(seen).toHaveLength(5);
    } finally {
      limits.mockReturnValue(healthy);
      lane.memoryChanged(healthy);
      limits.mockRestore();
    }
    expect((await read).flat()).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75]);
    expect(seen).toHaveLength(8);
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
  });

  it("decodes a range in one pass and hands its frames over a batch at a time, with their seconds, then removes them", async () => {
    const clip = join(root, "media", "bars.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "250", "-y", clip]);
    const handed: Array<{ times: number[]; bytes: number }> = [];
    const results = await withFrames(ctx(), video({ path: "bars.mp4" }), clip, "test-frames",
      { start: 0.5, end: 3, fps: 4, width: 160, height: 90, signal: live.signal, batch: 4 },
      at => at !== 1.5, async (path, times) => {
        handed.push({ times, bytes: statSync(path).size });
        return times.length;
      });
    expect(handed.map(h => h.times)).toEqual([[0.5, 0.75, 1, 1.25], [1.75, 2, 2.25, 2.5], [2.75]]);
    expect(handed.map(h => h.bytes)).toEqual([4, 4, 1].map(n => n * 160 * 90 * 3));
    expect(results).toEqual([4, 4, 1]);
    expect(existsSync(join(root, "tmp")) ? readdirSync(join(root, "tmp")) : []).toEqual([]);
  });
});

describe("reading small frames from a recording's preview copy", () => {
  /** A red original and its preview copy, which is blue so a frame says which file it came from. */
  async function redWithBlueCopy(copy: "blue" | "broken" | "short" = "blue") {
    const clip = join(root, "media", "red.mp4");
    const encode = (color: string, out: string, seconds = 2) =>
      ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:size=320x180:rate=25:duration=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", out]);
    await encode("red", clip);
    // No steady picture clock is recorded for it, as for a screen recorder's file: the copy is found all the same.
    const asset = video({ path: "red.mp4", duration: 2, fps: 25, width: 320, height: 180, hasAlpha: false });
    const { local } = await previewIdentity(join(root, "media"), asset);
    const file = fullProxyVariants(join(root, "proxies"), [local], asset.height)[0]!.file;
    mkdirSync(join(root, "proxies"));
    if (copy === "broken") writeFileSync(file, "not a video");
    else await encode("blue", file, copy === "short" ? 1 : 2);
    return { clip, asset };
  }
  const firstPixel = async (asset: VideoMedia, clip: string, frames: { height: number; fromCopy?: boolean }) => {
    let pixel: number[] = [];
    await withFrames(ctx(), asset, clip, "test-copy", { start: 0, end: 1, fps: 1, width: frames.height * 16 / 9, signal: live.signal, ...frames },
      (_at, rgb) => { if (!pixel.length) pixel = [...rgb.subarray(0, 3)]; return false; }, async () => undefined);
    return pixel[0]! > pixel[2]! ? "original" : "copy";
  };

  it("reads frames no taller than the copy from it, and anything else from the original", async () => {
    const { clip, asset } = await redWithBlueCopy();
    expect(await firstPixel(asset, clip, { height: 90, fromCopy: true })).toBe("copy");
    // A reading that didn't ask for the copy, and one whose frames are taller than it, see the original.
    expect(await firstPixel(asset, clip, { height: 90 })).toBe("original");
    expect(await firstPixel(asset, clip, { height: 360, fromCopy: true })).toBe("original");
  });

  it("reads the original when the copy isn't a whole copy of it", async () => {
    // A file that isn't a video, and a copy half as long as the recording.
    const broken = await redWithBlueCopy("broken");
    expect(await firstPixel(broken.asset, broken.clip, { height: 90, fromCopy: true })).toBe("original");
    rmSync(join(root, "proxies"), { recursive: true });
    const { clip, asset } = await redWithBlueCopy("short");
    expect(await firstPixel(asset, clip, { height: 90, fromCopy: true })).toBe("original");
  });
});

describe("what a reader keeps in memory", () => {
  it("keeps the 32 recordings asked about last, and reads one let go back from what it saved", async () => {
    const { reads, reader } = counting();
    for (let i = 0; i < 40; i++) await reader.read(ctx(), video({ id: `med_${i}`, duration: 30 }), {});
    expect(reader.kept()).toBe(32);
    expect(reads).toHaveLength(40);
    // The first was let go, and comes back from disk without reading its picture again.
    expect((await reader.read(ctx(), video({ id: "med_0", duration: 30 }), {})).done).toBe(true);
    expect(reads).toHaveLength(40);
    expect(reader.kept()).toBe(32);
  });

  it("lets go of the least recently used entry first, and never one in use", () => {
    const map = new Map<string, { busy: boolean }>();
    for (const key of ["a", "b", "c"]) rememberLast(map, key, { busy: key === "a" }, 3, v => v.busy);
    rememberLast(map, "b", map.get("b")!, 3);
    rememberLast(map, "d", { busy: false }, 3, v => v.busy);
    // "a" is in use, so "c", now the least recently used of the rest, goes.
    expect([...map.keys()]).toEqual(["a", "b", "d"]);
  });
});

describe("naming what a kept reading depends on", () => {
  it("hashes the reading's version, the recording and its settings as each reading always has, so kept readings stay valid", () => {
    const media = { hash: "abc", path: "a.mp4", duration: 12.5 } as VideoMedia;
    const hashed = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    expect(readingIdentity(2, media, 4, 384, [1, 2])).toBe(hashed([2, "abc", 12.5, 4, 384, [1, 2]]));
    expect(readingIdentity(1, { ...media, hash: undefined }, 1.5)).toBe(hashed([1, "a.mp4", 12.5, 1.5]));
    const hlg = readingIdentity(1, { ...media, color: { hdr: "hlg" } });
    expect(hlg).not.toBe(readingIdentity(1, media));
    expect(hlg).not.toBe(readingIdentity(1, { ...media, color: { hdr: "hlg", sdrLook: "samsung" } }));
    expect(readingIdentity(1, { ...media, color: { hdr: "pq" } })).toBe(readingIdentity(1, media));
  });
});
