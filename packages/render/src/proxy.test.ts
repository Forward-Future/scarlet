import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as encoder from "./encoder.js";
import * as exec from "./exec.js";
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
