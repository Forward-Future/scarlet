import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isSea } from "node:sea";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, timelineFromKeepRanges, Transform } from "@scarlet/timeline";
import { renderTimelineFrame } from "./frame.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { agreesColor, resolveFfmpeg, resolveFfprobe, runCapture, runFfmpeg, settsClock } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { closeNativeFrames, releaseIdleFrames, nativeFrameBinary, renderFramePlan, renderNativeFrames, UnsupportedPicture } from "./nativeFrames.js";
import { avcQuality, deliveryRuns, movieClock, nativeMovie, nativePictureKey, pictureConcurrency } from "./nativeMovie.js";
import type { NativeRequest } from "./nativePlan.js";
import type { RenderOptions } from "./render.js";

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

it.runIf(process.platform === "darwin" && process.arch === "arm64" && !!nativeFrameBinary())(
  "draws a picture for a check in its footage's own colours, whatever lies over it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-check-colour-"));
    try {
      const camera = [224, 107, 26], title = [40, 90, 200];
      const color = (rgb: number[]) => "0x" + Buffer.from(rgb).toString("hex");
      await runFfmpeg(["-f", "lavfi", "-i", `color=c=${color(camera)}:s=1280x720:r=30:d=1,format=gbrp,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,` +
        "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-crf", "8", "-threads", "1", join(dir, "camera.mp4")]);
      await runFfmpeg(["-f", "lavfi", "-i", `color=c=${color(title)}:s=640x720`, "-frames:v", "1", join(dir, "title.png")]);
      const project = createProject("Colour", { width: 1280, height: 720, fps: 30 });
      project.media.push({ id: "camera", name: "Camera", kind: "video", path: "camera.mp4", ...probeToAssetFields(await probeMedia(join(dir, "camera.mp4"))) },
        { id: "title", name: "Title", kind: "image", path: "title.png", width: 640, height: 720, hasAudio: false, hasAlpha: false });
      const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }]);
      const over = makeTrack("video", "Titles");
      over.clips.push(makeMediaClip("title", 0, 1, 0, { transform: Transform.parse({ fit: "contain" }) }));
      timeline.tracks.push(over);
      const range = { start: 0.5, end: 0.5 + 1 / 30 };
      const native = async (check: boolean) => {
        for await (const jpeg of renderNativeFrames(project, timeline, { mediaRoot: dir, start: range.start, count: 1, width: 320, height: 180, format: "jpeg", check })) return jpeg;
        throw new Error("No picture");
      };
      const pictures = { "a check": await native(true), "a seek": await native(false),
        // An older FFmpeg draws the timeline without naming its colour, so nothing can tell how to read it there.
        ...(await agreesColor() && { "FFmpeg": await renderTimelineFrame(project, timeline, range, dir, undefined, 320) }) };
      for (const [name, jpeg] of Object.entries(pictures)) {
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: jpeg });
        for (const [x, wanted] of [[40, camera], [160, title]] as const) {
          const got = [...stdout.subarray((90 * 320 + x) * 3, (90 * 320 + x) * 3 + 3)];
          expect(Math.max(...got.map((v, i) => Math.abs(v - wanted[i]!))), `${name}: ${got}, not ${wanted}`).toBeLessThanOrEqual(6);
        }
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

it.runIf(process.platform === "darwin" && process.arch === "arm64" && !!nativeFrameBinary())(
  "opens on the first picture of a recording that comes a moment after its sound", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-late-picture-"));
    try {
      // The Mac reads a black picture before it.
      await runFfmpeg(["-f", "lavfi", "-i", "color=c=0xc0c0c0:s=160x96:r=30000/1001:d=3,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-vf", "settb=1/1000,setpts=PTS+1", "-fps_mode", "passthrough", "-enc_time_base:v", "1/1000", "-shortest",
        "-c:v", "libx264", "-g", "12", "-bf", "0", "-c:a", "aac", join(dir, "camera.mp4")]);
      const probe = await probeMedia(join(dir, "camera.mp4"));
      expect(probe.videoStart).toBe(0.001);
      const dark: string[] = [];
      for (const fps of [30000 / 1001, 30, 24]) for (const [look, change] of Object.entries({ "as it is": {}, held: { freezeFrame: true }, "sped up": { speed: 1.5 },
        closer: { transform: Transform.parse({ scale: 1.3 }) } })) {
        const project = createProject("Late", { width: 160, height: 96, fps });
        project.media.push({ id: "camera", name: "Camera", kind: "video", path: "camera.mp4", ...probeToAssetFields(probe), previewClock: probe.previewClock });
        const timeline = emptyTimeline(project.id);
        timeline.tracks[0]!.clips = [makeMediaClip("camera", 0, 2, 0, change)];
        for (const count of [1, 6]) {
          let frame = 0;
          for await (const pixels of renderNativeFrames(project, timeline, { mediaRoot: dir, start: 0, count, width: 160, height: 96, format: "bgra" })) {
            if (pixels[(48 * 160 + 80) * 4]! < 150) dark.push(`frame ${frame} of ${count}, ${look}, at ${fps}`);
            frame++;
          }
          expect(frame).toBe(count);
        }
      }
      expect(dark).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

it.runIf(process.platform === "darwin" && process.arch === "arm64" && !!nativeFrameBinary())(
  "opens on the same picture as FFmpeg in a recording whose clock ticks once a picture", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-coarse-clock-"));
    try {
      const wrong: string[] = [], width = 160, height = 90;
      for (const own of [24, 30, 60]) {
        // The brightness of each picture tells which one it is.
        await runFfmpeg(["-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=${own}:d=${150 / own},geq=lum=40+N:cb=128:cr=128,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709`,
          "-c:v", "libx264", "-threads", "1", "-qp", "0", "-bf", "0", "-g", "30", "-video_track_timescale", String(own), join(dir, `${own}.mp4`)]);
        const probe = await probeMedia(join(dir, `${own}.mp4`));
        expect(probe.videoTimeBase).toBe(`1/${own}`);
        const zoom = { keyframes: [1, 1.1].map((scale, i) => ({ time: i * 2, ease: "linear" as const, transform: Transform.partial().parse({ scale }) })) };
        for (const fps of [own, own * 1000 / 1001, own * 2]) for (const sourceIn of [0, 7.5 / own, 0.389, 1, 31 / own])
        for (const [look, change] of Object.entries({ "as it is": {}, zoomed: zoom, "zoomed at 0.75x": { ...zoom, speed: 0.75 } })) {
          const project = createProject("Coarse", { width, height, fps });
          project.media.push({ id: "camera", name: "Camera", kind: "video", path: `${own}.mp4`, ...probeToAssetFields(probe), previewClock: probe.previewClock });
          const timeline = emptyTimeline(project.id);
          timeline.tracks[0]!.clips = [makeMediaClip("camera", sourceIn, sourceIn + 40 / fps, 0, change)];
          for (const first of [0, 7, 13]) {
            const native: number[] = [];
            for await (const pixels of renderNativeFrames(project, timeline, { mediaRoot: dir, start: first / fps, count: 8, width, height, format: "bgra" })) {
              native.push(Math.round(pixels[(45 * width + 80) * 4 + 1]! * 219 / 255 + 16) - 40);
            }
            const graph = await buildFilterGraph(project, timeline, { start: first / fps, end: (first + 8) / fps }, { mediaRoot: dir, width, height, pictureOnly: true });
            try {
              const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-frames:v", "8", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"]);
              // A section at another speed can hold its last picture for one frame more in FFmpeg.
              const drawn = Array.from({ length: 6 }, (_, i) => stdout[i * width * height * 1.5 + width * 45 + 80]! - 40);
              if (native.slice(0, 6).join() !== drawn.join()) wrong.push(`${own} in ${fps.toFixed(3)} ${look} from ${sourceIn.toFixed(3)}, frame ${first} on: ${native} for ${drawn}`);
            } finally { await graph.cleanup(); }
          }
        }
      }
      expect(wrong).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

it.each([["win32", "x64"], ["linux", "x64"], ["darwin", "x64"], ["darwin", "arm64"]])(
  "only accepts a packaged frame helper on Apple Silicon even with an inherited override (%s, %s)", (platform, arch) => {
    vi.mocked(isSea).mockReturnValue(true);
    vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch } }));
    const enabled = platform === "darwin" && arch === "arm64";
    expect(nativeFrameBinary()).toBe(enabled ? process.execPath : undefined);
    expect(nativePictureKey("default", {}) !== "default").toBe(enabled);
  },
);

it("keeps both cache levels separate and respects hardware and quality settings", () => {
  const key = "auto";
  for (const path of ["off", "", "relative/path"]) {
    vi.stubEnv("SCARLET_NATIVE_FRAMES", path);
    expect(nativeFrameBinary()).toBeUndefined();
    expect(nativePictureKey(key, {})).toBe(key);
  }
  vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
  expect(nativeFrameBinary()).toBe(process.execPath);
  expect(nativePictureKey(key, {})).not.toBe(key);
  expect(nativePictureKey(key, { smartCopy: false })).not.toBe(nativePictureKey(key, {}));
  expect(nativePictureKey(key, { hwaccel: "none" })).toBe(key);
  expect(nativePictureKey(key, { hdrPreview: true })).toBe(key);
  expect(nativePictureKey(key, { best: true })).toBe(key);
  expect(nativePictureKey(key, { softwareDecode: true })).toBe(key);
});

it("only caps automatic UHD jobs on the native Apple delivery path", () => {
  vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
  const size = { width: 3840, height: 2160 };
  const opts = { quality: "delivery" as const, videoEncoder: { name: "h264_videotoolbox",
    args: ["-q:v", "72"], cacheKey: "test", pixelFormat: "yuv420p" as const } };
  const mac = process.platform === "darwin" && process.arch === "arm64";
  expect(pictureConcurrency(7, true, size, opts)).toBe(mac ? 4 : 7);
  expect(pictureConcurrency(7, false, size, opts)).toBe(7);
  expect(pictureConcurrency(2, true, size, opts)).toBe(2);
  expect(pictureConcurrency(7, true, size, { ...opts, best: true })).toBe(7);
  expect(pictureConcurrency(7, true, size, { ...opts, quality: "preview" })).toBe(7);
  expect(pictureConcurrency(7, true, { width: 1920, height: 1080 }, opts)).toBe(7);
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
        quality: "preview", hwaccel: "auto", pictureOnly: true, mediaRoot: folder, splits: slices, onNativeFrames,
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

  it("names the whole colour space of what the Mac's encoder drew, which names the matrix alone", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" }, arch: { value: "arm64" } }));
    const pictures = join(folder, "pictures.h264");
    await runFfmpeg(["-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=0.2", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-bf", "0", "-g", "3",
      "-x264-params", "aud=1:slices=1:colormatrix=bt709", "-f", "h264", pictures]);
    await helper(`
      const bytes = require("fs").readFileSync(${JSON.stringify(pictures)}), starts = [];
      for (let at = -1; (at = bytes.indexOf(Buffer.from([0, 0, 0, 1, 9]), at + 1)) >= 0;) starts.push(at);
      request.frames.forEach((_, i) => {
        const picture = bytes.subarray(starts[i], starts[i + 1]), size = Buffer.alloc(4);
        size.writeUInt32LE(picture.length);
        process.stdout.write(Buffer.concat([size, picture]));
      });
      process.stdout.write(Buffer.alloc(4, 255));`);
    vi.stubEnv("SCARLET_NATIVE_FRAMES", binary);
    const project = createProject("Test", { width: 160, height: 90, fps: 30 }), timeline = emptyTimeline(project.id), range = { start: 0, end: 6 / 30 };
    const encoder = (quality: string) => ({ name: "h264_videotoolbox", cacheKey: "test", args: ["-q:v", quality], pixelFormat: "yuv420p" as const });
    const parts = (name: string) => [0, 1].map(i => ({ output: join(folder, `${name}-${i}.mp4`), range: { start: i * 3 / 30, end: (i + 1) * 3 / 30 } }));
    const label = async (file: string) => {
      const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries", "stream=color_range,color_space,color_transfer,color_primaries", "-of", "csv=p=0", file]);
      return stdout.toString().trim();
    };
    const common = { hwaccel: "auto" as const, pictureOnly: true, mediaRoot: folder };
    const played: Buffer[] = [], alone = join(folder, "alone.mp4"), copy = join(folder, "played.mp4");
    const playbackMux = { receive: (bytes: Buffer) => { played.push(bytes); }, cancel: vi.fn() } as unknown as NonNullable<RenderOptions["playbackMux"]>;
    expect(await nativeMovie(project, timeline, range, alone, { width: 160, height: 90 },
      { ...common, quality: "preview", videoEncoder: encoder("55"), playbackMux }, [])).toBeDefined();
    await writeFile(copy, Buffer.concat(played));
    const preview = parts("preview"), delivery = parts("delivery");
    expect(await nativeMovie(project, timeline, range, preview[0]!.output, { width: 160, height: 90 },
      { ...common, quality: "preview", videoEncoder: encoder("55"), splits: preview }, [])).toBeDefined();
    expect(await nativeMovie(project, timeline, range, delivery[0]!.output, { width: 3840, height: 2160 },
      { ...common, quality: "delivery", cacheIntermediate: true, videoEncoder: encoder("72"), splits: delivery }, [])).toBeDefined();
    // They join sections FFmpeg drew, and an older FFmpeg names no more than the hardware does.
    const named = await agreesColor();
    for (const file of [alone, copy, ...preview.map(p => p.output), ...delivery.map(p => p.output)]) {
      expect(await label(file), basename(file)).toBe(named ? "tv,bt709,bt709,bt709" : "tv,bt709,unknown,unknown");
      if (!named) continue;
      // The box a player reads the colour from says the same as the picture itself.
      const bytes = await readFile(file), box = bytes.indexOf("colrnclx");
      expect([4, 6, 8].map(at => bytes.readUInt16BE(box + 4 + at)), basename(file)).toEqual([1, 1, 1]);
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
