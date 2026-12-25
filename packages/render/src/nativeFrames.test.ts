import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isSea } from "node:sea";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, timelineFromKeepRanges, Transform } from "@scarlet/timeline";
import { renderTimelineFrame } from "./frame.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { resolveFfmpeg, resolveFfprobe, runCapture, runFfmpeg, settsClock } from "./exec.js";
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
        "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-threads", "1", join(dir, "camera.mp4")]);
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
        "FFmpeg": await renderTimelineFrame(project, timeline, range, dir, undefined, 320) };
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
        "-c:v", "libx264", "-preset", "ultrafast", "-g", "12", "-bf", "0", "-c:a", "aac", join(dir, "camera.mp4")]);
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
          "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-qp", "0", "-bf", "0", "-g", "30", "-video_track_timescale", String(own), join(dir, `${own}.mp4`)]);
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

it.each([
  ["win32", "x64", true, true], ["win32", "x64", false, false], ["linux", "x64", true, false],
  ["darwin", "x64", false, false], ["darwin", "arm64", false, true],
])("draws with the installed app's helper only where it has been tried (%s, %s, NVIDIA driver %s)", async (platform, arch, nvidia, enabled) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-packaged-helper-"));
  try {
    await mkdir(join(dir, "System32"));
    if (nvidia) await writeFile(join(dir, "System32", "nvEncodeAPI64.dll"), "driver");
    vi.mocked(isSea).mockReturnValue(true);
    vi.stubEnv("SystemRoot", dir);
    vi.stubEnv("SCARLET_NATIVE_FRAMES", "");
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform }, arch: { value: arch },
      execPath: { value: join(dir, "scarlet-engine") } }));
    // An install without the helper, such as one made from source with no compiler, keeps FFmpeg.
    expect(nativeFrameBinary()).toBeUndefined();
    const helper = join(dir, platform === "win32" ? "scarlet-frames.exe" : "scarlet-frames");
    await writeFile(helper, "helper");
    expect(nativeFrameBinary()).toBe(enabled ? helper : undefined);
    expect(nativePictureKey("default", { engine: "scarlet" }) !== "default").toBe(enabled);
    // Nor does an inherited override turn it on anywhere else.
    vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
    expect(nativeFrameBinary()).toBe(enabled ? process.execPath : undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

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
    // A seek is answered while as many checks as the picture lane allows are being drawn, and more wait their turn.
    let drawn = 0;
    const checks = Array.from({ length: 5 }, () => read({ ...check, fps: 1 }).finally(() => { drawn++; }));
    expect(await read(plan)).toBe(3);
    expect(drawn).toBe(0);
    await Promise.all(checks);
  });

  /** Pictures that take a while to draw and tell which process drew them. At one a second they never come. */
  const slowly = (ms: number) => helper(`if (request.fps !== 1) setTimeout(() => { for (const _ of request.frames) {
    const picture = Buffer.alloc(20);
    picture.writeUInt32LE(16);
    picture.writeUInt32LE(process.pid, 4);
    process.stdout.write(picture);
  } }, ${ms});`);
  const drawnBy = async (job: Parameters<typeof renderFramePlan>[1], signal?: AbortSignal) => {
    let pid = 0;
    for await (const pixels of renderFramePlan(binary, job, signal)) pid = pixels.readUInt32LE();
    return pid;
  };

  it("waits for a busy helper in the order requests came, and lets one leave the line", async () => {
    await slowly(20);
    // One of the two workers for seeks never finishes, so all the rest go through the other.
    const stuck = drawnBy({ ...plan, fps: 1 }).catch(() => 0);
    const order: number[] = [], leaving = new AbortController(), reason = new Error("moved on");
    const jobs = Array.from({ length: 6 }, (_, i) => drawnBy(plan, i === 3 ? leaving.signal : undefined).then(pid => { order.push(i); return pid; }));
    const left = expect(jobs[3]).rejects.toBe(reason);
    leaving.abort(reason);
    await left;
    expect(order).toEqual([]);
    const pids = await Promise.all(jobs.filter((_, i) => i !== 3));
    expect(order).toEqual([0, 1, 2, 4, 5]);
    expect(new Set(pids).size).toBe(1);
    closeNativeFrames();
    await stuck;
  });

  it("never keeps a seek or the player waiting for movies made in the background", async () => {
    await slowly(0);
    const movie = { ...plan, frames: [[], []] }, stop = new AbortController();
    const background = Array.from({ length: 10 }, () => drawnBy({ ...movie, fps: 1 }, stop.signal).catch(error => error));
    expect(await drawnBy(plan)).toBeGreaterThan(0);
    expect(await drawnBy({ ...movie, editorWaiting: true })).toBeGreaterThan(0);
    stop.abort("done");
    expect(new Set(await Promise.all(background))).toEqual(new Set(["done"]));
  });

  it("leaves the editor's idle process to the next seek, whatever is made in the background", async () => {
    await slowly(0);
    const movie = { ...plan, frames: [[], []] }, seek = await drawnBy(plan);
    expect(await drawnBy(movie)).not.toBe(seek);
    expect(await drawnBy(plan)).toBe(seek);
    // The player shows what was just looked at, so it does take that process, with its open movies.
    expect(await drawnBy({ ...movie, editorWaiting: true })).toBe(seek);
  });

  it("finishes a picture nobody wants any more, so the next seek finds its process and open movies", async () => {
    await slowly(60);
    const pid = await drawnBy(plan), seek = new AbortController();
    setTimeout(() => seek.abort("next"), 10);
    await expect(drawnBy(plan, seek.signal)).rejects.toBe("next");
    expect(await drawnBy(plan)).toBe(pid);
  });

  it.each([["win32", 32, 4], ["linux", 64, 4], ["linux", 4, 2]])("on %s with %i cores opens %i encoders for background movies and two for the player", async (platform, cores, movies) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    vi.resetModules();
    vi.doMock("node:os", async original => ({ ...await original<typeof import("node:os")>(), availableParallelism: () => cores, totalmem: () => 64 * 1024 ** 3 }));
    const pc = await import("./nativeFrames.js"), log = join(folder, "started");
    await writeFile(binary, `#!/bin/sh\necho x >> "${log}"\nexec sleep 60\n`, { mode: 0o755 });
    const movie = { ...plan, frames: [[], []] };
    const jobs = [...Array.from({ length: 10 }, () => movie), ...Array.from({ length: 5 }, () => ({ ...movie, editorWaiting: true }))]
      .map(job => pc.renderFramePlan(binary, job).next().catch(error => error));
    const started = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").length - 1;
    await vi.waitFor(async () => expect(await started()).toBe(movies + 2), { timeout: 4_000 });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(await started()).toBe(movies + 2);
    pc.closeNativeFrames();
    await Promise.all(jobs);
    vi.doUnmock("node:os");
  });

  describe("on a graphics card with few encoder sessions", () => {
    const encoder = { scale: 15360, ticks: 512, quality: 23, interval: 15, encoder: "nvidia" as const, preset: 2, lowLatency: true };
    const movie = { ...plan, frames: [[], []], packing: "nv12" as const, avc: encoder }, played = { ...movie, editorWaiting: true };
    let pc: typeof import("./nativeFrames.js");
    beforeEach(async () => {
      vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
      vi.resetModules();
      vi.doMock("node:os", async original => ({ ...await original<typeof import("node:os")>(), availableParallelism: () => 64, totalmem: () => 64 * 1024 ** 3 }));
      pc = await import("./nativeFrames.js");
    });
    afterEach(() => {
      pc.closeNativeFrames();
      vi.useRealTimers();
      vi.doUnmock("node:os");
    });
    /**
     * Helpers that share a driver with so many sessions. As the real ones, each keeps its session between movies, gives it
     * up after a still, and says why it refuses a movie. A movie at 24 a second takes longer, and one at 1 never ends.
     */
    const driver = (sessions: number, refuses = "false") => helper(`
      const fs = require("fs"), log = ${JSON.stringify(folder)} + "/started", slot = n => ${JSON.stringify(folder)} + "/session-" + n;
      const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
      const take = n => { try { fs.writeFileSync(slot(n), String(process.pid), { flag: "wx" }); return true; } catch { return false; } };
      const ended = n => { try { return !alive(+fs.readFileSync(slot(n), "utf8")); } catch { return false; } };
      if (count === 1) fs.appendFileSync(log, process.pid + "\\n");
      if (!request.avc) {
        if (globalThis.mine !== undefined) fs.rmSync(slot(mine));
        globalThis.mine = undefined;
        const still = Buffer.alloc(20);
        still.writeUInt32LE(16);
        still.writeUInt32LE(process.pid, 4);
        return process.stdout.write(still);
      }
      const started = fs.readFileSync(log, "utf8").split("\\n").indexOf(String(process.pid)) + 1;
      if (globalThis.mine === undefined && !(${refuses})) for (let n = 0; n < ${sessions}; n++) {
        if (ended(n)) fs.rmSync(slot(n), { force: true });
        if (!take(n)) continue;
        globalThis.mine = n;
        break;
      }
      if (globalThis.mine === undefined) {
        process.stdout.write(Buffer.alloc(4));
        return setTimeout(() => process.stderr.write("Scarlet frames: every encoder session is taken\\n"), 20);
      }
      const packet = Buffer.from([13, 0, 0, 0, 0, 0, 0, 1, 0x65, 0, 0, 0, 0, 0, 0, 0, 0]);
      packet.writeUInt32LE(process.pid, 9);
      process.stdout.write(packet);
      if (request.fps !== 1) setTimeout(() => process.stdout.write(Buffer.concat([packet, Buffer.alloc(4, 255)])), request.fps === 24 ? 250 : 10);
    `);
    /** The process that made a movie, or why none did. */
    const madeBy = async (job: Parameters<typeof renderFramePlan>[1], signal?: AbortSignal) => {
      let pid = 0, packets = 0;
      try {
        for await (const packet of pc.renderFramePlan(binary, job, signal)) {
          pid = packet.readUInt32LE(job.avc ? 5 : 0);
          packets++;
        }
      } catch (error) { return error instanceof Error ? error.message : error; }
      expect(packets).toBe(job.frames.length);
      return pid;
    };
    const started = async () => (await readFile(join(folder, "started"), "utf8")).trim().split("\n").map(Number);

    it("makes a refused section on the next encoder that is done, and opens no more than there are for a while", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      await driver(2);
      const made = await Promise.all(Array.from({ length: 9 }, () => madeBy(movie)));
      expect(new Set(made).size).toBe(2);
      expect(made.every(pid => typeof pid === "number")).toBe(true);
      // Four tried at first. Whoever comes later goes to the two that have a session.
      const four = await started();
      expect(four).toHaveLength(4);
      expect(new Set(await Promise.all(Array.from({ length: 5 }, () => madeBy(movie))))).toEqual(new Set(made));
      expect(await started()).toEqual(four);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect(new Set(await Promise.all(Array.from({ length: 5 }, () => madeBy(movie))))).toEqual(new Set(made));
      expect((await started()).length).toBeGreaterThan(4);
    });

    it("tries a section again that was refused once, and leaves it to FFmpeg when none of the helpers has a session", async () => {
      await driver(8, "started === 2");
      const slow = madeBy({ ...movie, fps: 24 });
      await vi.waitFor(async () => expect(await started()).toHaveLength(1), { timeout: 10_000 });
      expect(await madeBy(movie)).toBe(await slow);
      expect(await started()).toHaveLength(2);
      pc.closeNativeFrames();
      await rm(join(folder, "started"));
      await driver(0);
      const refused = await Promise.all(Array.from({ length: 7 }, () => madeBy(movie)));
      expect(refused).toEqual(Array(7).fill("every encoder session is taken"));
      expect((await started()).length).toBeLessThanOrEqual(7);
    });

    it("takes the player's idle encoder only when no background movie has one, and serves the player first", async () => {
      await driver(1);
      const player = await madeBy(played);
      expect(await madeBy(movie)).toBe(player);
      const order: string[] = [], note = (name: string) => (pid: unknown) => { order.push(name); return pid; };
      const jobs = [madeBy({ ...movie, fps: 24 }).then(note("first")), madeBy(movie).then(note("second"))];
      await new Promise(resolve => setTimeout(resolve, 50));
      jobs.push(madeBy(played).then(note("player")));
      expect(await Promise.all(jobs)).toEqual([player, player, player]);
      expect(order).toEqual(["first", "player", "second"]);
    });

    it("starts a new helper once one with a session has ended, and lets a waiting section be cancelled", async () => {
      await driver(1);
      const stop = new AbortController(), leave = new AbortController();
      const endless = madeBy({ ...movie, fps: 1 }, stop.signal);
      await vi.waitFor(async () => expect(await started()).toHaveLength(1), { timeout: 10_000 });
      const leaving = madeBy(movie, leave.signal), waiting = madeBy(movie);
      await vi.waitFor(async () => expect(await started()).toHaveLength(3), { timeout: 10_000 });
      await new Promise(resolve => setTimeout(resolve, 100));
      leave.abort("not needed");
      expect(await leaving).toBe("not needed");
      stop.abort("stopped");
      expect(await endless).toBe("stopped");
      expect(await waiting).toBe((await started()).at(-1));
    });

    it("knows that a helper which drew a still has let go of its session", async () => {
      await driver(1);
      const seek = await madeBy(played);
      expect(await madeBy(plan)).toBe(seek);
      const made = await madeBy(movie);
      expect(made).not.toBe(seek);
      expect(await madeBy(played)).toBe(made);
    });
  });

  describe.each(["darwin", "linux"])("after a pause on %s", platform => {
    const later = setTimeout, moment = () => new Promise(resolve => later(resolve, 150));
    const movie = { ...plan, frames: [[], []] }, encoder = { scale: 15360, ticks: 512, quality: 23, interval: 15, encoder: "nvidia" as const, preset: 2, lowLatency: true };
    let own: typeof import("./nativeFrames.js");
    beforeEach(async () => {
      vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
      vi.resetModules();
      own = await import("./nativeFrames.js");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      own.closeNativeFrames();
      vi.useRealTimers();
    });
    /** Says which process drew a picture. Asked for nothing it closes what it has open and refuses, as the real ones do. */
    const helpers = (refuses = 'process.stdout.write(Buffer.alloc(4)); setTimeout(() => process.stderr.write("No frames\\n"), 20);') => helper(`
      if (!request.frames) { require("fs").appendFileSync(${JSON.stringify(folder)} + "/emptied", process.pid + "\\n"); ${refuses} return; }
      const packet = Buffer.from([13, 0, 0, 0, 0, 0, 0, 1, 0x65, 0, 0, 0, 0, 0, 0, 0, 0]), picture = Buffer.alloc(20);
      packet.writeUInt32LE(process.pid, 9);
      picture.writeUInt32LE(16);
      picture.writeUInt32LE(process.pid, 4);
      for (const _ of request.frames) process.stdout.write(request.avc ? packet : picture);
      if (request.avc) process.stdout.write(Buffer.alloc(4, 255));`);
    const by = async (job: Parameters<typeof renderFramePlan>[1]) => {
      let pid = 0;
      for await (const pixels of own.renderFramePlan(binary, job)) pid = pixels.readUInt32LE(job.avc ? 5 : 0);
      return pid;
    };
    const emptied = async () => (await readFile(join(folder, "emptied"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
    const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };

    it("keeps the editor's last process for three minutes, and none of the others", async () => {
      await helpers();
      const seeks = await Promise.all([by(plan), by(plan)]), others = await Promise.all([by(movie), by({ ...plan, check: true })]);
      expect(new Set([...seeks, ...others]).size).toBe(4);
      vi.advanceTimersByTime(20_000);
      await moment();
      const [kept, ...rest] = [...seeks, ...others].filter(alive);
      expect(rest).toEqual([]);
      expect(seeks).toContain(kept);
      expect(await emptied()).toEqual([kept]);
      vi.advanceTimersByTime(150_000);
      expect(await by(plan)).toBe(kept);
      vi.advanceTimersByTime(20_000);
      await moment();
      vi.advanceTimersByTime(160_000);
      await moment();
      expect(alive(kept!)).toBe(false);
      expect(await by(plan)).not.toBe(kept);
    });

    it("gives a movie made in the background a minute for its first picture, and the player and a seek fifteen seconds", async () => {
      await helper("setTimeout(() => { for (const _ of request.frames) process.stdout.write(Buffer.concat([Buffer.from([16, 0, 0, 0]), Buffer.alloc(16)])); }, 400);");
      const drawn = (job: Parameters<typeof renderFramePlan>[1]) => by(job).then(() => true, () => false);
      const all = Promise.all([drawn(movie), drawn({ ...movie, editorWaiting: true }), drawn(plan)]);
      await moment();
      vi.advanceTimersByTime(20_000);
      expect(await all).toEqual([true, false, false]);
      const stuck = drawn(movie);
      await moment();
      vi.advanceTimersByTime(60_000);
      expect(await stuck).toBe(false);
    });

    it("gives back the player's encoder, and stops a process that doesn't answer", async () => {
      await helpers();
      const player = await by({ ...movie, packing: "nv12", avc: encoder, editorWaiting: true });
      vi.advanceTimersByTime(20_000);
      await moment();
      expect(await emptied()).toEqual([player]);
      expect(await by(plan)).toBe(player);
      own.closeNativeFrames();
      await rm(join(folder, "emptied"));
      await helpers("");
      const silent = await by({ ...movie, packing: "nv12", avc: encoder, editorWaiting: true });
      vi.advanceTimersByTime(20_000);
      await moment();
      expect(await emptied()).toEqual([silent]);
      expect(alive(silent)).toBe(true);
      vi.advanceTimersByTime(2_000);
      await moment();
      expect(alive(silent)).toBe(false);
      expect(await by(plan)).toBeGreaterThan(0);
    });
  });

  it("lets everyone in line go when the helpers are closed", async () => {
    await slowly(0);
    const jobs = Array.from({ length: 4 }, () => drawnBy({ ...plan, fps: 1 }).catch(error => error));
    closeNativeFrames();
    const errors = await Promise.all(jobs);
    expect(errors.every(error => error instanceof Error)).toBe(true);
    expect(errors.filter(error => error instanceof UnsupportedPicture)).toHaveLength(2);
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

  it("stops a picture that is stuck once nobody wants it, and releases the busy slot", async () => {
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
      }, ["-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p"]);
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
    for (const size of ["160x90", "3840x2160"]) {
      await runFfmpeg(["-y", "-f", "lavfi", "-i", `testsrc2=s=${size}:r=30:d=0.2`, "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-g", "3",
        "-x264-params", "aud=1:slices=1:colormatrix=bt709", "-f", "h264", join(folder, size + ".h264")]);
    }
    await helper(`
      const bytes = require("fs").readFileSync(${JSON.stringify(folder + "/")} + request.width + "x" + request.height + ".h264"), starts = [];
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
    const common = { engine: "scarlet" as const, hwaccel: "auto" as const, pictureOnly: true, mediaRoot: folder };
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
    // They join sections FFmpeg drew.
    for (const file of [alone, copy, ...preview.map(p => p.output), ...delivery.map(p => p.output)]) {
      expect(await label(file), basename(file)).toBe("tv,bt709,bt709,bt709");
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
