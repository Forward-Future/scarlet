import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isSea } from "node:sea";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline } from "@scarlet/timeline";
import { renderTimelineFrame } from "./frame.js";
import { resolveFfmpeg, runCapture, runFfmpeg, settsClock } from "./exec.js";
import { closeNativeFrames, releaseIdleFrames, nativeFrameBinary, renderFramePlan, UnsupportedPicture } from "./nativeFrames.js";
import { avcQuality, deliveryRuns, movieClock, nativeMovie, nativePictureKey, pictureConcurrency } from "./nativeMovie.js";
import type { NativeRequest } from "./nativePlan.js";

vi.mock("node:sea", () => ({ isSea: vi.fn(() => false) }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(isSea).mockReset();
  closeNativeFrames();
  vi.unstubAllEnvs();
});

it.runIf(process.platform === "darwin" && process.arch === "arm64" && !!nativeFrameBinary())(
  "keeps independently decodable sections when AVC callbacks reach the writer out of order", async () => {
    const script = fileURLToPath(new URL("../native/mac/test-encoder.mjs", import.meta.url));
    await runCapture(process.execPath, [script]);
  },
);

it.each([["win32", "x64"], ["linux", "x64"], ["darwin", "x64"], ["darwin", "arm64"]])(
  "only accepts a packaged frame helper on Apple Silicon even with an inherited override (%s, %s)", (platform, arch) => {
    vi.mocked(isSea).mockReturnValue(true);
    vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch } }));
    const enabled = platform === "darwin" && arch === "arm64";
    expect(nativeFrameBinary()).toBe(enabled ? process.execPath : undefined);
    expect(nativePictureKey("default", { engine: "scarlet" }) !== "default").toBe(enabled);
  },
);

it("keeps both cache levels separate and respects the engine, hardware and quality settings", () => {
  const key = "auto";
  const engine = "scarlet" as const;
  for (const path of ["off", "", "relative/path"]) {
    vi.stubEnv("SCARLET_NATIVE_FRAMES", path);
    expect(nativeFrameBinary()).toBeUndefined();
    expect(nativePictureKey(key, { engine })).toBe(key);
  }
  vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
  expect(nativeFrameBinary()).toBe(process.execPath);
  expect(nativePictureKey(key, {})).toBe(key);
  expect(nativePictureKey(key, { engine: "ffmpeg" })).toBe(key);
  expect(nativePictureKey(key, { engine })).not.toBe(key);
  expect(nativePictureKey(key, { engine, smartCopy: false })).not.toBe(nativePictureKey(key, { engine }));
  expect(nativePictureKey(key, { engine, hwaccel: "none" })).toBe(key);
  expect(nativePictureKey(key, { engine, hdrPreview: true })).toBe(key);
  expect(nativePictureKey(key, { engine, best: true })).toBe(key);
  expect(nativePictureKey(key, { engine, softwareDecode: true })).toBe(key);
});

it("only caps automatic UHD jobs on the native Apple delivery path", () => {
  vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
  const size = { width: 3840, height: 2160 };
  const opts = { engine: "scarlet" as const, quality: "delivery" as const, videoEncoder: { name: "h264_videotoolbox",
    args: ["-q:v", "72"], cacheKey: "test", pixelFormat: "yuv420p" as const } };
  const mac = process.platform === "darwin" && process.arch === "arm64";
  expect(pictureConcurrency(7, true, size, opts)).toBe(mac ? 4 : 7);
  expect(pictureConcurrency(7, false, size, opts)).toBe(7);
  expect(pictureConcurrency(2, true, size, opts)).toBe(2);
  expect(pictureConcurrency(7, true, size, { ...opts, best: true })).toBe(7);
  expect(pictureConcurrency(7, true, size, { ...opts, quality: "preview" })).toBe(7);
  expect(pictureConcurrency(7, true, { width: 1920, height: 1080 }, opts)).toBe(7);
  expect(pictureConcurrency(7, true, size, { ...opts, engine: "ffmpeg" })).toBe(7);
  vi.stubEnv("SCARLET_NATIVE_FRAMES", "off");
  expect(pictureConcurrency(7, true, size, opts)).toBe(7);
});

it("balances long delivery sessions without crossing gaps or duplicating a cache entry", () => {
  const entries = Array.from({ length: 22 }, (_, i) => [{
    key: String(i), file: i + ".mp4", cached: false, range: { start: 8 * i, end: 8 * (i + 1) },
  }, i] as const);
  const runs = deliveryRuns(entries, 30, 4);
  expect(runs.flat()).toEqual(entries);
  expect(runs.map(r => r.length).sort()).toEqual([5, 5, 6, 6]);
  expect(deliveryRuns([], 30, 4)).toEqual([]);
  expect(deliveryRuns(entries.slice(0, 2), 30, 4)).toHaveLength(2);
  const trimmed = [0, 1].map((i) => [{ ...entries[i]![0],
    range: i === 0 ? { start: .01, end: 1 } : { start: 1, end: 1.52 } }, i] as const);
  expect(deliveryRuns(trimmed, 30, 1).map(group => group.length)).toEqual([1, 1]);
  const misses = entries.filter((_, i) => i !== 2 && i !== 8);
  const sparse = deliveryRuns(misses, 30, 2);
  expect(sparse.flat()).toEqual(misses);
  for (const group of sparse) expect(group.at(-1)![1] - group[0]![1]).toBe(group.length - 1);
  const repeats = [entries[0]!, entries[1]!, [entries[0]![0], 2] as const, [entries[1]![0], 3] as const];
  expect(deliveryRuns(repeats, 30, 2).map(group => group.length)).toEqual([1, 1, 1, 1]);
  for (const group of deliveryRuns(entries, 240, 1)) expect(group.length * 8 * 240).toBeLessThanOrEqual(4096);
});

it("calibrates only the standard native 4K quality target", () => {
  expect(avcQuality(72, true)).toBe(.76);
  expect(avcQuality(72, false)).toBe(.72);
  expect(avcQuality(55, true)).toBe(.55);
  expect(avcQuality(85, true)).toBe(.85);
});

it.each([
  [24, 12288, 512], [25, 12800, 512], [30, 15360, 512], [60, 15360, 256],
  [29.97, 11988, 400], [59.94, 11988, 200], [24000 / 1001, 991001, 41333],
  [30000 / 1001, 979001, 32666], [60000 / 1001, 979001, 16333],
  [29.970041698716653, 913367, 30476], [29.970062998295692, 632698, 21111],
  [29.970093478609375, 612289, 20430],
])("uses Scarlet’s MP4 clock for %f fps", (fps, scale, ticks) => {
  expect(movieClock(fps)).toEqual({ scale, ticks });
});

it.each([0, -1, Infinity, NaN, 241])("declines an unsupported rate of %f", fps => {
  expect(() => movieClock(fps)).toThrow(UnsupportedPicture);
});

it("rejects a short input stream even when a partial picture was written", async () => {
  async function* broken() {
    yield Buffer.alloc(16);
    throw new Error("lost renderer");
  }
  await expect(runFfmpeg(["-f", "rawvideo", "-s", "2x2", "-pix_fmt", "bgra", "-i", "pipe:0", "-f", "null", "-"],
    { frames: broken() })).rejects.toThrow("lost renderer");
});

const plan: NativeRequest = { width: 2, height: 2, fps: 30, format: "bgra", frames: [[]] };

describe.skipIf(process.platform === "win32")("resident frame helper", () => {
  let folder: string, binary: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "scarlet-worker-test-"));
    binary = join(folder, "test worker");
  });
  afterEach(async () => { await rm(folder, { recursive: true, force: true }); });
  const helper = async (script: string) => {
    await writeFile(binary, "#!/usr/bin/env node\n" +
      "let count = 0;\nrequire('readline').createInterface({ input: process.stdin }).on('line', line => {\n" +
      "count++;\nconst request = JSON.parse(line);\n" + script + "\n});\n", { mode: 0o755 });
  };

  it("keeps an active movie through memory cleanup and retires the helper between requests", async () => {
    await helper("for (const frame of request.frames) process.stdout.write(Buffer.concat([Buffer.from([16,0,0,0]), Buffer.alloc(16, count)]));");
    const movie = renderFramePlan(binary, { ...plan, frames: [[], []] });
    expect((await movie.next()).done).toBe(false);
    expect(releaseIdleFrames()).toBe(false);
    expect((await movie.next()).done).toBe(false);
    expect((await movie.next()).done).toBe(true);
    expect(releaseIdleFrames()).toBe(true);
    expect(releaseIdleFrames()).toBe(false);
    for await (const frame of renderFramePlan(binary, plan)) expect(frame[0]).toBe(1);
  });

  it("assembles partial packets, reuses a healthy process and retires an interrupted one", async () => {
    await helper("for (const frame of request.frames) { process.stdout.write(Buffer.from([16])); " +
      "process.stdout.write(Buffer.concat([Buffer.alloc(3), Buffer.alloc(16, count)])); }");
    const read = async (job: NativeRequest) => {
      const frames: number[] = [];
      for await (const pixels of renderFramePlan(binary, job)) frames.push(pixels[0]!);
      return frames;
    };
    expect(await read(plan)).toEqual([1]);
    expect(await read(plan)).toEqual([2]);
    const movie = { ...plan, frames: [[], []] };
    for await (const _ of renderFramePlan(binary, movie)) break;
    expect(await read(movie)).toEqual([1, 1]);
    expect(await read(movie)).toEqual([2, 2]);
    closeNativeFrames();
    expect(await read(plan)).toEqual([1]);
  });

  it("gives checks their own processes, so the editor's next seek finds its own still open", async () => {
    // Each picture says how many its process has drawn, and a hundred more for a check, which it draws more carefully.
    await helper("const done = count + (request.check ? 100 : 0); setTimeout(() => process.stdout.write(Buffer.concat([Buffer.from([16,0,0,0]), Buffer.alloc(16, done)])), request.fps === 1 ? 300 : 0);");
    const read = async (job: Parameters<typeof renderFramePlan>[1]) => {
      for await (const pixels of renderFramePlan(binary, job)) return pixels[0]!;
    };
    const check = { ...plan, check: true };
    expect(await read(plan)).toBe(1);
    expect(await read(check)).toBe(101);
    expect(await read(check)).toBe(102);
    expect(await read(plan)).toBe(2);
    // A seek is answered while as many checks as the picture lane allows are being drawn, and more are left to FFmpeg.
    const busy = await Promise.allSettled([...Array.from({ length: 5 }, () => read({ ...check, fps: 1 })), read(plan)]);
    expect(busy.at(-1)).toEqual({ status: "fulfilled", value: 3 });
    const refused = busy.filter(r => r.status === "rejected");
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThan(4);
    for (const r of refused) expect(r.reason).toBeInstanceOf(UnsupportedPicture);
  });

  it("leaves a shared timestamp probe available when one requester cancels", async () => {
    await writeFile(binary, "#!/usr/bin/env node\nsetTimeout(() => console.log('-time_base test\\n-prescale test'), 50);\n", { mode: 0o755 });
    const abort = new AbortController();
    const cancelled = settsClock(binary, abort.signal);
    const remaining = settsClock(binary);
    abort.abort(new Error("cancelled section"));
    await expect(cancelled).rejects.toBe(abort.signal.reason);
    await expect(remaining).resolves.toBe(":prescale=1");
  });

  it("cancels an outstanding read and releases the busy slot", async () => {
    await helper("if (request.fps === 30) process.stdout.write(Buffer.alloc(4));");
    const abort = new AbortController();
    const read = renderFramePlan(binary, { ...plan, fps: 25 }, abort.signal).next();
    const reason = new Error("user stopped");
    abort.abort(reason);
    await expect(read).rejects.toBe(reason);
    await expect(renderFramePlan(binary, plan, abort.signal).next()).rejects.toBe(reason);
    await expect(renderFramePlan(binary, plan).next()).rejects.toThrow("rejected");
  });

  it("does not reuse a truncated, oversized or malformed frame", async () => {
    await helper("process.stdout.write(Buffer.from(request.fps === 1 ? [255,255,255,255] : " +
      "request.fps === 2 ? [16,0,0,0,7] : [4,0,0,0,7,8,9,10]), () => process.exit(0));");
    await expect(renderFramePlan(binary, { ...plan, fps: 1 }).next()).rejects.toThrow("rejected");
    await expect(renderFramePlan(binary, { ...plan, fps: 2 }).next()).rejects.toThrow("mid-frame");
    await expect(renderFramePlan(binary, { ...plan, format: "jpeg" }).next()).rejects.toThrow("JPEG");
  });

  it("waits for confirmation that the hardware encoder drained", async () => {
    await helper("process.stdout.write(Buffer.from([5,0,0,0,0,0,0,1,103,0,0,0,0]));");
    await expect(renderFramePlan(binary, { ...plan, packing: "nv12",
      avc: { scale: 30720, ticks: 1024, interval: 15, quality: .55 } }).next()).rejects.toThrow("did not finish");
  });

  it("accepts a verified count or a legacy trailer and rejects malformed AVC copy reports", async () => {
    await helper(`
      const tail = request.fps === 1 ? [255,255,255,255] : [254,255,255,255];
      if (request.fps !== 1 && request.fps !== 4) tail.push(request.fps === 2 ? 2 : 1,0,0,0);
      process.stdout.write(Buffer.from([5,0,0,0,0,0,0,1,101,...tail]), () => {
        if (request.fps === 4) process.exit(0);
      });
    `);
    const report = vi.fn();
    const run = async (fps: number, copy = true) => {
      const avc = { scale: 30720, ticks: 1024, interval: 250, quality: .74, copy };
      for await (const packet of renderFramePlan(binary, { ...plan, fps, avc }, undefined, report))
        expect(packet.length).toBe(5);
    };
    await run(1);
    expect(report).not.toHaveBeenCalled();
    await run(3);
    expect(report).toHaveBeenCalledWith(1);
    await expect(run(2)).rejects.toThrow("Invalid AVC copy count");
    await expect(run(3, false)).rejects.toThrow("did not finish");
    await expect(run(4)).rejects.toThrow("mid-frame");
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("writes independently decodable preview parts from the continuous picture plan", async () => {
    await helper(`
      const pixels = request.width * request.height;
      for (const frame of request.frames) {
        const payload = Buffer.alloc(4 + pixels * 1.5, 128);
        payload.writeUInt32LE(payload.length - 4);
        payload.fill(40 + count, 4, 4 + pixels);
        process.stdout.write(payload);
      }`);
    vi.stubEnv("SCARLET_NATIVE_FRAMES", binary);
    const size = { width: 160, height: 90 };
    const project = createProject("Test", { ...size, fps: 30 });
    const slices = [0, 1].map(i => ({ output: join(folder, "section-" + i + ".mp4"),
      range: { start: i * 3 / 30, end: (i + 1) * 3 / 30 } }));
    const onNativeFrames = vi.fn();
    const encoded = await nativeMovie(project, emptyTimeline(project.id), { start: 0, end: 6 / 30 },
      slices[0]!.output, size, {
        engine: "scarlet", quality: "preview", hwaccel: "auto", pictureOnly: true, mediaRoot: folder, splits: slices, onNativeFrames,
        videoEncoder: { name: "libx264", cacheKey: "test", args: [], pixelFormat: "yuv420p" },
      }, ["-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv420p"]);
    expect(encoded?.duration).toBe(.2);
    expect(onNativeFrames).toHaveBeenCalledWith(6);
    for (const [i, part] of slices.entries()) {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", part.output,
        "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1"]);
      expect(stdout.length).toBe(160 * 90 * 1.5 * 3);
      expect(stdout[0]).toBe(41 + i);
    }
  });

  it("falls back to a real composed JPEG when the helper cannot start", async () => {
    vi.stubEnv("SCARLET_NATIVE_FRAMES", binary);
    const project = createProject("Test", { width: 160, height: 90, fps: 30 });
    const onFallback = vi.fn();
    const jpeg = await renderTimelineFrame(project, emptyTimeline(project.id), { start: 0, end: 1 / 30 },
      folder, undefined, 160, { nativeFrames: true, onFallback });
    expect(jpeg.readUInt16BE()).toBe(0xffd8);
    expect(onFallback).toHaveBeenCalledOnce();
  });
});
