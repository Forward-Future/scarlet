import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { compactGraphicMovie } from "./compactGraphic.js";
import * as encoder from "./encoder.js";
import * as exec from "./exec.js";
import * as platformDecode from "./platformDecode.js";
import * as probe from "./probe.js";
import { makeProxy } from "./proxy.js";

it("takes the requested checkpoint next, keeps completed work and assembles in source order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-chunk-order-"));
  const times: number[] = [];
  let manifest: string | undefined;
  let demand: number | undefined;
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, duration: 1800, width: 3840, height: 2160,
    previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    if (args.includes("-ss")) {
      times.push(Number(args[args.indexOf("-ss") + 1]));
      if (times.length === 1) demand = 901;
      if (times.length === 2) demand = 0; // Already there. Don't encode twice.
    } else manifest = await readFile(args[args.indexOf("-i") + 1]!, "utf8");
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    await makeProxy("source.mp4", join(dir, "copy.mp4"), {
      checkpointDir: dir, height: 540, hwaccel: "none",
      takePriorityTime: () => { const time = demand; demand = undefined; return time; },
    });
    expect(times.indexOf(900) + 1).toBe(2);
    expect(times).toHaveLength(60);
    expect(new Set(times).size).toBe(times.length);
    expect(manifest?.match(/^file .+$/gm)).toEqual(Array.from({ length: 60 }, (_, i) => "file " + i + ".mp4"));
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps preview progress moving forward when a decoder retries from a saved part", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-proxy-retry-"));
  const progress: number[] = [], retries: string[] = [], cpu: number[] = [];
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, videoCodec: "h264", duration: 95, width: 1280, height: 720,
    previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue({
    name: "h264_videotoolbox", cacheKey: "videotoolbox", args: [], pixelFormat: "yuv420p",
  });
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, opts) => {
    if (args.includes("-ss")) {
      const start = Number(args[args.indexOf("-ss") + 1]);
      if (!args.includes("-hwaccel")) cpu.push(start);
      opts?.onProgress?.(2);
      if (start === 30 && args.includes("-hwaccel")) {
        opts?.onProgress?.(17);
        throw new exec.FfmpegError("decode failed", "ffmpeg", args, 1, "decode failed");
      }
    } else opts?.onProgress?.(95);
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    await makeProxy("source.mp4", join(dir, "copy.mp4"), {
      checkpointDir: dir, hwaccel: "videotoolbox", onProgress: p => progress.push(p), onFallback: stage => retries.push(stage),
    });
    expect(retries).toEqual(["decode"]);
    expect(cpu).toEqual([30, 60, 90]);
    expect(progress).toContain(0.9 * 47 / 95);
    expect(progress).toEqual([...new Set(progress)].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

function mockHevcCamera() {
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, videoCodec: "hevc", duration: 155,
    width: 3840, height: 2160, previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue({
    name: "h264_videotoolbox", cacheKey: "videotoolbox", args: [], pixelFormat: "yuv420p",
  });
}

it.each([[1, 1], [3, 3], [8, 4]])("limits %i requested HEVC sessions to %i without duplicating work", async (checkpointConcurrency, expected) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hevc-parts-"));
  const starts: number[] = [];
  let active = 0, peak = 0, manifest = "";
  mockHevcCamera();
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async args => {
    if (args.includes("-ss")) {
      expect(args).toContain("videotoolbox");
      const input = args.slice(0, args.indexOf("-i"));
      expect(input).toContain("-threads:v");
      expect(input[input.indexOf("-threads:v") + 1]).toBe("2");
      starts.push(Number(args[args.indexOf("-ss") + 1]));
      peak = Math.max(peak, ++active);
    } else manifest = await readFile(args[args.indexOf("-i") + 1]!, "utf8");
    await writeFile(args.at(-1)!, "video");
    if (args.includes("-ss")) active--;
    return { stderr: "" };
  });
  try {
    let request: number | undefined = 125;
    await makeProxy("camera.mov", join(dir, "copy.mp4"), {
      checkpointDir: dir, checkpointConcurrency, hwaccel: "auto",
      takePriorityTime: () => { const next = request; request = undefined; return next; },
    });
    expect(peak).toBe(expected);
    expect(starts[0]).toBe(120);
    expect(starts.sort((a, b) => a - b)).toEqual([0, 30, 60, 90, 120, 150]);
    expect(manifest.match(/^file .+$/gm)).toEqual(Array.from({ length: 6 }, (_, i) => "file " + i + ".mp4"));
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("drains outstanding HEVC writes and resumes on one hardware session when the device is busy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hevc-busy-"));
  const starts: number[] = [];
  let busy = false, drained = false;
  mockHevcCamera();
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, opts) => {
    if (args.includes("-ss")) {
      expect(args).toContain("videotoolbox");
      const start = Number(args[args.indexOf("-ss") + 1]);
      starts.push(start);
      if (busy) expect(drained).toBe(true);
      else if (start === 30) {
        // The first worker publishes 0 and tries 60 while this one is still writing.
        const signal = opts!.signal!;
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        drained = true;
        signal.throwIfAborted();
      } else if (start === 60) {
        busy = true;
        throw new exec.FfmpegError("device busy", "ffmpeg", args, 1, "device busy");
      }
    }
    await writeFile(args.at(-1)!, "video");
    return { stderr: "" };
  });
  try {
    const result = await makeProxy("camera.mov", join(dir, "copy.mp4"), {
      checkpointDir: dir, checkpointConcurrency: 2, hwaccel: "videotoolbox",
    });
    expect(starts).toEqual([0, 30, 60, 30, 60, 90, 120, 150]);
    expect(result.encoder).toBe("h264_videotoolbox");
    expect(result.warnings.join(" ")).toContain("one at a time");
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("stops all HEVC sessions on cancellation without retrying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-hevc-stop-"));
  const stop = new AbortController();
  const signals: AbortSignal[] = [];
  mockHevcCamera();
  vi.spyOn(exec, "runFfmpeg").mockImplementation(async (_args, opts) => {
    const signal = opts!.signal!;
    signals.push(signal);
    if (signals.length === 3) stop.abort();
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    signal.throwIfAborted();
    throw new Error("Worker continued after cancellation");
  });
  try {
    await expect(makeProxy("camera.mov", join(dir, "copy.mp4"), {
      checkpointDir: dir, checkpointConcurrency: 3, hwaccel: "auto", signal: stop.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(signals).toHaveLength(3);
    expect(signals.every(signal => signal.aborted)).toBe(true);
    expect(probe.probeMedia).toHaveBeenCalledTimes(1);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("bounds both the original decode and the ProRes encoder for transparent preview copies", async () => {
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    fps: 30, hasVideo: true, videoCodec: "prores", duration: 5, width: 3840, height: 2160, hasAlpha: true,
  } as probe.ProbeResult);
  const run = vi.spyOn(exec, "runFfmpeg").mockResolvedValue({ stderr: "" });
  try {
    await makeProxy("title.mov", "copy.mov", { height: 540 });
    const args = run.mock.calls[0]![0];
    const input = args.slice(0, args.indexOf("-i")), output = args.slice(args.indexOf("-i") + 2);
    expect(input).toContain("-thread_type:v");
    expect(input[input.indexOf("-thread_type:v") + 1]).toBe("slice");
    expect(output).toContain("prores_ks");
    expect(output[output.indexOf("-thread_type:v") + 1]).toBe("slice");
  } finally { vi.restoreAllMocks(); }
});

it("reads a held picture of a graphic once, and makes the same small copy as reading every repeat", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-held-proxy-"));
  try {
    const whole = join(dir, "whole.mov"), shared = join(dir, "shared.mov");
    // A picture each for frames 0 to 2, one held for 3 to 9 and one to the end, on a clock that skips a tick here and there.
    await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red@0.5:s=320x180:r=30,format=yuva444p10le," +
      "drawbox=w=90:h=70:color=blue:t=fill:enable='eq(n,1)',drawbox=w=90:h=70:color=green:t=fill:enable='between(n,3,9)'," +
      "settb=1/497233,setpts='N*16574-gte(N,2)-gte(N,5)-gte(N,20)'", "-frames:v", "30", "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-threads:v", "1",
      "-fps_mode:v", "passthrough", "-enc_time_base:v", "1/497233", "-video_track_timescale", "497233", whole]);
    expect(await compactGraphicMovie(whole, shared)).toBe(true);
    const run = vi.spyOn(exec, "runFfmpeg");
    await makeProxy(whole, join(dir, "a.mov"), { height: 90 });
    await makeProxy(shared, join(dir, "b.mov"), { height: 90 });
    // FFmpeg before 7 refuses the packet filter, and a third run makes that copy without it.
    expect(run.mock.calls.slice(0, 2).map(([args]) => args.includes("-bsf:v"))).toEqual([false, true]);
    const copy = await readFile(join(dir, "a.mov"));
    expect((await readFile(join(dir, "b.mov"))).equals(copy)).toBe(true);
    // An older FFmpeg refuses the packet filter: the copy is made from every repeat instead.
    run.mockClear().mockRejectedValueOnce(new exec.FfmpegError("Option bsf cannot be applied to input url", "ffmpeg", [], 1, ""));
    await makeProxy(shared, join(dir, "c.mov"), { height: 90 });
    expect(run.mock.calls.map(([args]) => args.includes("-bsf:v"))).toEqual([true, false]);
    expect((await readFile(join(dir, "c.mov"))).equals(copy)).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps what a recording shows after a long still part, in a file that promises every picture", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-still-copy-"));
  try {
    // Nothing is written from 10 to 75 s, so one of the parts it is copied in holds no picture.
    const file = join(dir, "screen.mkv"), copy = join(dir, "copy.mp4");
    await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=64x36:r=10:d=90", "-vf", "select='not(between(t,10.01,74.99))'",
      "-fps_mode", "passthrough", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
    expect((await probe.probeMedia(file)).previewClock?.frameRate).toBe("10/1");
    await makeProxy(file, copy, { height: 36, checkpointDir: join(dir, "parts"), hwaccel: "none" });
    const times = async (path: string) => (await exec.runCapture(exec.resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", path]))
      .stdout.toString().split(/\s+/).filter(Boolean).map(parseFloat).sort((a, b) => a - b);
    const source = await times(file);
    expect(source.at(-1)).toBeCloseTo(89.9, 2);
    expect(await times(copy)).toEqual(source.map(time => expect.closeTo(time, 2)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([
  ["starts a half-made copy over when its parts don't name the colours it now does", [], "blue"],
  ["goes on with a half-made copy whose parts name the colours it does", ["-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"], "red"],
])("%s", async (_, named, first) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-half-made-"));
  try {
    // A blue recording in HD, and a red first part in the folder an earlier version saved it to.
    const file = join(dir, "camera.mp4"), parts = join(dir, "parts"), copy = join(dir, "copy.mp4");
    const film = (color: string, size: string, seconds: number, out: string) => exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=${size}:r=5:d=${seconds}`,
      ...(named.length ? ["-vf", "setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709"] : []), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", ...named, out]);
    await film("blue", "1280x720", 35, file);
    await mkdir(join(parts, "libx264-90"), { recursive: true });
    await film("red", "160x90", 30, join(parts, "libx264-90", "0.mp4"));
    await makeProxy(file, copy, { height: 90, checkpointDir: parts, hwaccel: "none" });
    const { stdout: names } = await exec.runCapture(exec.resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=color_space", "-of", "csv=p=0", copy]);
    const each = names.toString().split(/[\s,]+/).filter(Boolean);
    expect(each).toHaveLength(175);
    expect([...new Set(each)]).toEqual(["bt709"]);
    const { stdout: [r, , b] } = await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-i", copy, "-frames:v", "1", "-vf", "scale=1:1,format=rgb24", "-f", "rawvideo", "-"]);
    expect(r! > b! ? "red" : "blue").toBe(first);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("opens a short copy on the picture on screen, with its sound in step", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-short-copy-"));
  try {
    // Red, then blue with a click at 6 s. One recording writes no picture from 1 s until then. The other is a stream, read from its next key picture on.
    for (const [name, pictures] of [["still.mp4", "select='not(between(t,1.001,5.999))'"], ["still.mkv", "select='not(between(t,1.001,5.999))'"], ["camera.ts", "null"]] as const) {
      const file = join(dir, name), copy = join(dir, name + "-copy.mp4");
      await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=64x36:r=30:d=8", "-f", "lavfi", "-i", "aevalsrc='if(between(t,6,6.05),0.8*sin(2*PI*1000*t),0)':s=48000:d=8",
        "-vf", `drawbox=color=blue:t=fill:enable='gte(t,5.999)',${pictures}`, "-fps_mode", "passthrough", "-force_key_frames", "6", "-g", "300", "-sc_threshold", "0",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
      await makeProxy(file, copy, { height: 36, range: { start: 3, end: 7 }, hwaccel: "none" });
      const { stdout } = await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-i", copy, "-an", "-vf", "fps=10:start_time=0,scale=1:1,format=rgb24", "-f", "rawvideo", "-"]);
      expect(Array.from({ length: stdout.length / 3 }, (_, i) => stdout[i * 3]! > 128 ? "r" : stdout[i * 3 + 2]! > 128 ? "b" : ".").join(""), name).toBe("r".repeat(30) + "b".repeat(10));
      const click = async (path: string) => {
        const { stdout: sound } = await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-i", path, "-vn", "-af", "aresample=async=1:first_pts=0", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]);
        return Array.from({ length: sound.length / 2 }, (_, i) => Math.abs(sound.readInt16LE(i * 2))).findIndex(level => level > 6000) / 48000;
      };
      expect(await click(copy) + 3, name).toBeCloseTo(await click(file), 2);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("offers a finished copy by a recipe that changes with whatever shapes it, and encodes nothing when it is taken", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-proxy-recipe-"));
  const source = {
    videoStartPts: 0, videoStart: 0, fps: 30, hasVideo: true, hasAudio: true, videoCodec: "h264", duration: 20, width: 1920, height: 1080,
    audioStreams: [{}, {}], previewClock: { frameRate: "30/1", startPts: 0 },
  } as probe.ProbeResult;
  const probed = vi.spyOn(probe, "probeMedia").mockResolvedValue(source);
  const version = vi.spyOn(exec, "ffmpegVersion").mockResolvedValue("ffmpeg version 9");
  const encode = vi.spyOn(exec, "runFfmpeg").mockResolvedValue({ stderr: "" });
  const output = join(dir, "copy.mp4");
  const recipe = async (input = "source.mp4", opts: Parameters<typeof makeProxy>[2] = {}) => {
    let told: string | undefined;
    const progress: number[] = [];
    const result = await makeProxy(input, output, { height: 540, hwaccel: "none", onProgress: p => progress.push(p), ...opts,
      takeFinished: async made => { told = made; return true; } });
    expect(result.reused).toBe(true);
    expect(progress).toEqual([1]);
    return told;
  };
  try {
    const usual = await recipe();
    expect(await recipe("elsewhere/again.MP4")).toBe(usual);
    const others = [await recipe("source.mkv"), await recipe(undefined, { height: 720 }), await recipe(undefined, { audioTrack: 1 }), await recipe(undefined, { audioTrack: "all" })];
    probed.mockResolvedValue({ ...source, color: { hdr: "hlg" } } as probe.ProbeResult);
    others.push(await recipe());
    probed.mockResolvedValue(source);
    vi.spyOn(encoder, "resolveEncoding").mockResolvedValueOnce({ name: "h264_nvenc", cacheKey: "h264_nvenc", args: ["-cq", "28"], pixelFormat: "yuv420p" });
    others.push(await recipe());
    version.mockResolvedValue("ffmpeg version 10");
    others.push(await recipe());
    expect(new Set([usual, ...others]).size).toBe(others.length + 1);
    expect(encode).not.toHaveBeenCalled();
    // Not taken, it is encoded. A short window and an FFmpeg that can't be named are never offered.
    await makeProxy("source.mp4", output, { hwaccel: "none", takeFinished: async () => false });
    expect(encode).toHaveBeenCalledTimes(1);
    const never = vi.fn(async () => true);
    await makeProxy("source.mp4", output, { hwaccel: "none", range: { start: 0, end: 8 }, takeFinished: never });
    version.mockRejectedValue(new Error("no version"));
    await makeProxy("source.mp4", output, { hwaccel: "none", takeFinished: never });
    expect(never).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("keeps HEVC hardware decode when encoding falls back to libx264", async () => {
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    fps: 30, hasVideo: true, videoCodec: "hevc", duration: 5, width: 3840, height: 2160,
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue(encoder.softwareEncoder("preview"));
  const decodeSpy = vi.spyOn(platformDecode, "platformDecoder").mockResolvedValue({ device: "/dev/dri/renderD128", remaining: [] });
  const run = vi.spyOn(exec, "runFfmpeg").mockResolvedValue({ stderr: "" });
  try {
    const result = await makeProxy("camera.mp4", "copy.mp4", { height: 540, hwaccel: "auto" });
    expect(decodeSpy).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    const args = run.mock.calls[0]![0];
    const input = args.slice(0, args.indexOf("-i"));
    const output = args.slice(args.indexOf("-i") + 2);
    expect(input).toContain("-hwaccel");
    expect(input).toContain("vaapi");
    expect(input).toContain("-hwaccel_device");
    expect(output).toContain("libx264");
    expect(result.encoder).toBe("libx264");
  } finally {
    platformDecode.resetPlatformDecoder();
    vi.restoreAllMocks();
  }
});

it("honors software hwaccel settings by skipping HEVC hardware decode", async () => {
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    fps: 30, hasVideo: true, videoCodec: "hevc", duration: 5, width: 3840, height: 2160,
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue(encoder.softwareEncoder("preview"));
  const decodeSpy = vi.spyOn(platformDecode, "platformDecoder").mockResolvedValue({ device: "/dev/dri/renderD128", remaining: [] });
  const run = vi.spyOn(exec, "runFfmpeg").mockResolvedValue({ stderr: "" });
  try {
    for (const hwaccel of ["none", undefined] as const) {
      await makeProxy("camera.mp4", "copy.mp4", { height: 540, ...(hwaccel ? { hwaccel } : {}) });
      const args = run.mock.calls.at(-1)![0];
      expect(args).not.toContain("-hwaccel");
    }
    expect(decodeSpy).not.toHaveBeenCalled();
  } finally {
    platformDecode.resetPlatformDecoder();
    vi.restoreAllMocks();
  }
});

it("falls back to CPU decode and disables the chip decoder when VA-API HEVC decode fails beside libx264", async () => {
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    fps: 30, hasVideo: true, videoCodec: "hevc", duration: 5, width: 3840, height: 2160,
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue(encoder.softwareEncoder("preview"));
  const decodeSpy = vi.spyOn(platformDecode, "platformDecoder").mockResolvedValue({ device: "/dev/dri/renderD128", remaining: [] });
  const fallbacks: string[] = [];
  const run = vi.spyOn(exec, "runFfmpeg")
    .mockRejectedValueOnce(new exec.FfmpegError("vaapi decode failed", "ffmpeg", ["-hwaccel", "vaapi"], 1, "vaapi decode failed"))
    .mockResolvedValueOnce({ stderr: "" });
  try {
    const result = await makeProxy("camera.mp4", "copy.mp4", {
      height: 540, hwaccel: "auto", onFallback: stage => fallbacks.push(stage),
    });
    expect(fallbacks).toEqual(["decode"]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![0]).toContain("-hwaccel");
    expect(run.mock.calls[1]![0]).not.toContain("-hwaccel");
    expect(run.mock.calls[1]![0]).toContain("libx264");
    expect(result.encoder).toBe("libx264");
    expect(result.warnings.join(" ")).toContain("decoded on the CPU and encoded with libx264");

    decodeSpy.mockRestore();
    expect(await platformDecode.platformDecoder(undefined, "linux", () => true, async () => new Set(["vaapi"]))).toBeUndefined();

    // If the CPU libx264 retry also fails, reject immediately without looping.
    vi.spyOn(platformDecode, "platformDecoder").mockResolvedValue({ device: "/dev/dri/renderD128", remaining: [] });
    run.mockReset().mockRejectedValue(new exec.FfmpegError("broken stream", "ffmpeg", [], 1, "broken stream"));
    await expect(makeProxy("camera.mp4", "copy.mp4", { height: 540, hwaccel: "auto" })).rejects.toThrow("broken stream");
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    platformDecode.resetPlatformDecoder();
    vi.restoreAllMocks();
  }
});

it("uses the next VA-API encoder when the first device can't open and uploads preview frames to that device", async () => {
  const devices = ["/dev/dri/renderD128", "/dev/dri/renderD129"];
  vi.spyOn(platformDecode, "vaapiDevices").mockReturnValue(devices);
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    fps: 30, hasVideo: true, videoCodec: "h264", duration: 5, width: 1920, height: 1080,
  } as probe.ProbeResult);
  vi.spyOn(exec, "ffmpegEncoders").mockResolvedValue(new Set(["h264_vaapi"]));
  const capture = vi.spyOn(exec, "runCapture").mockRejectedValueOnce(new Error("permission denied"))
    .mockResolvedValue({ stdout: Buffer.alloc(0), stderr: "" });
  const run = vi.spyOn(exec, "runFfmpeg").mockResolvedValue({ stderr: "" });
  try {
    const result = await makeProxy("camera.mp4", "copy.mp4", { height: 540, hwaccel: "vaapi", ffmpegPath: "test-vaapi" });
    expect(capture.mock.calls.map(([, args]) => args[args.indexOf("-vaapi_device") + 1])).toEqual(devices);
    const args = run.mock.calls[0]![0];
    expect(result.encoder).toBe("h264_vaapi");
    expect(args[args.indexOf("-vaapi_device") + 1]).toBe(devices[1]);
    expect(args[args.indexOf("-vf") + 1]).toMatch(/format=nv12,hwupload$/);
    expect(args).not.toContain("-pix_fmt");
  } finally { vi.restoreAllMocks(); }
});

it("tries a second HEVC decoder before the CPU and remembers only the failed device", async () => {
  const devices = ["/dev/dri/renderD128", "/dev/dri/renderD129"];
  vi.spyOn(probe, "probeMedia").mockResolvedValue({
    fps: 30, hasVideo: true, videoCodec: "hevc", duration: 5, width: 3840, height: 2160,
  } as probe.ProbeResult);
  vi.spyOn(encoder, "resolveEncoding").mockResolvedValue(encoder.softwareEncoder("preview"));
  vi.spyOn(platformDecode, "platformDecoder").mockImplementation(async () => platformDecode.nextVaapiDecoder(devices));
  const run = vi.spyOn(exec, "runFfmpeg")
    .mockRejectedValueOnce(new exec.FfmpegError("cannot open device", "ffmpeg", [], 1, "cannot open device"))
    .mockResolvedValue({ stderr: "" });
  try {
    for (const output of ["first.mp4", "second.mp4"]) {
      const result = await makeProxy("camera.mp4", output, { height: 540, hwaccel: "auto" });
      expect(result.warnings.join(" ")).not.toContain("decoded on the CPU");
    }
    expect(run.mock.calls.map(([args]) => args[args.indexOf("-hwaccel_device") + 1])).toEqual([...devices, devices[1]]);
  } finally {
    platformDecode.resetPlatformDecoder();
    vi.restoreAllMocks();
  }
});
