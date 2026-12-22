import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { ambientViewingOf, HDR_PICTURE_REVISION, hdrEncoder } from "./hdrExport.js";
import type { ProbeResult } from "./probe.js";

const project = createProject("HDR", { width: 3840, height: 2160, fps: 60 });
const timeline = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 1 }]);
const opts = { mediaRoot: ".", quality: "delivery" as const, best: true };
const size = { width: 3840, height: 2160, warn: vi.fn() };
const footage = (hdr: "hlg" | "pq") => ({ ...project, media: [
  { id: "camera", kind: "video" as const, name: "Camera", path: "camera.mp4", color: { hdr }, duration: 1, hasAudio: false },
] });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  size.warn.mockClear();
});

describe.runIf(process.platform === "darwin")("Mac HDR exports", () => {
  it.each(["hlg", "pq"] as const)("probes Main 10 at the export size and signals %s in the bitstream", async hdr => {
    const probe = vi.spyOn(exec, "runCapture").mockResolvedValue({ code: 0, stdout: Buffer.from("p010le yuv420p10le"), stderr: "" });
    const video = footage(hdr);
    const encoder = await hdrEncoder(video, timeline, opts, undefined, size);
    expect(encoder).toMatchObject({ name: "hevc_videotoolbox", hdr, pixelFormat: "p010le" });
    expect(encoder!.args.join(" ")).toContain("-allow_sw 0 -profile:v main10 -b:v 80M");
    expect(encoder!.args.join(" ")).toContain("transfer_characteristics=" + (hdr === "hlg" ? 18 : 16));
    expect(probe.mock.lastCall?.[1]).toContain("color=s=3840x2160:r=60");
    const smaller = await hdrEncoder(video, timeline, opts, undefined, { ...size, width: 1920, height: 1080 });
    expect(smaller!.args).toContain("20M");
    expect(smaller!.cacheKey).not.toBe(encoder!.cacheKey);
    const standard = await hdrEncoder(video, timeline, opts);
    expect(standard!.name).toBe("libx265");
    expect(await hdrEncoder(video, timeline, { ...opts, hwaccel: "none" }, undefined, size)).toEqual(standard);
    expect(size.warn).not.toHaveBeenCalled();
  });

  it.runIf(process.arch === "arm64")("accelerates eligible HDR with Scarlet's engine without overriding FFmpeg, software and recovery paths", async () => {
    vi.spyOn(exec, "runCapture").mockResolvedValue({ code: 0, stdout: Buffer.from("p010le yuv420p10le"), stderr: "" });
    const video = footage("hlg");
    const auto = { ...opts, engine: "scarlet" as const, hwaccel: "auto" as const };
    vi.stubEnv("SCARLET_NATIVE_FRAMES", "");
    expect((await hdrEncoder(video, timeline, auto, undefined, size))?.nativeHdr).toBeUndefined();
    vi.stubEnv("SCARLET_NATIVE_FRAMES", process.execPath);
    const hardware = await hdrEncoder(video, timeline, auto, undefined, size);
    expect(hardware?.nativeHdr).toMatchObject({ transfer: "hlg", bitrate: 80_000_000 });
    expect(hardware?.args).toContain("-bf");
    expect((await hdrEncoder(video, timeline, auto))?.nativeHdr).toBeUndefined();
    const ffmpeg = await hdrEncoder(video, timeline, { ...auto, engine: "ffmpeg" }, undefined, size);
    expect(ffmpeg?.name).toBe("hevc_videotoolbox");
    expect(ffmpeg?.nativeHdr).toBeUndefined();
    const reference = await hdrEncoder(video, timeline, { ...auto, softwareDecode: true }, undefined, size);
    expect(reference?.nativeHdr).toBeUndefined();
    expect(reference?.args).not.toContain("-bf");
    expect((await hdrEncoder(video, timeline, { ...auto, hwaccel: "none" }, undefined, size))?.name).toBe("libx265");
  });

  it("uses software when P010 is missing or the hardware session fails", async () => {
    const probe = vi.spyOn(exec, "runCapture").mockResolvedValue({ code: 0, stdout: Buffer.from("yuv420p10le"), stderr: "" });
    const choose = () => hdrEncoder(footage("hlg"), timeline, opts, undefined, size);
    expect((await choose())?.name).toBe("libx265");
    probe.mockResolvedValueOnce({ code: 0, stdout: Buffer.from("p010le"), stderr: "" })
      .mockRejectedValueOnce(new exec.FfmpegError("busy", "ffmpeg", [], 1, "busy"));
    expect((await choose())?.name).toBe("libx265");
    expect(size.warn).toHaveBeenCalledTimes(2);
  });

  it("does not turn a cancelled probe into a software export", async () => {
    const controller = new AbortController();
    const failure = new exec.FfmpegError("cancelled", "ffmpeg", [], 1, "");
    vi.spyOn(exec, "runCapture").mockImplementationOnce(async () => {
      controller.abort();
      throw failure;
    });
    await expect(hdrEncoder(footage("pq"), timeline, { ...opts, signal: controller.signal }, undefined, size)).rejects.toBe(failure);
    expect(size.warn).not.toHaveBeenCalled();
  });
});

describe("ambient viewing environment and Dolby Vision RPU stripping", () => {
  const probeWithAmbient = (illuminance: string | number, x: string | number, y: string | number): ProbeResult => ({
    path: "camera.mp4", duration: 1, fps: 30, width: 1920, height: 1080, hasVideo: true, hasAudio: false, hasAlpha: false, isStillImage: false, rotation: 0,
    color: { hdr: "hlg", sdrLook: "iphone" },
    raw: { streams: [{ codec_type: "video", side_data_list: [{ side_data_type: "Ambient viewing environment", ambient_illuminance: illuminance, ambient_light_x: x, ambient_light_y: y }] }] },
  });

  it("encodes matching ISO/IEC 23001-8 amve payloads and rejects missing or out-of-range values", () => {
    expect(ambientViewingOf(probeWithAmbient("3140000/10000", "15635/50000", "16450/50000"))).toBe("002fe9a03d134042");
    expect(ambientViewingOf(probeWithAmbient(314, 0.3127, 0.329))).toBe("002fe9a03d134042");
    expect(ambientViewingOf(probeWithAmbient(0, 0.3127, 0.329))).toBeUndefined();
    expect(ambientViewingOf(probeWithAmbient(314, 1.5, 0.329))).toBeUndefined();
    expect(ambientViewingOf(undefined)).toBeUndefined();
  });

  it("keeps ambientViewing only when all visible HLG clips share the same value, and adds dovi_rpu stripping", async () => {
    vi.spyOn(exec, "runCapture").mockResolvedValue({ code: 0, stdout: Buffer.from("p010le yuv420p10le"), stderr: "" });
    const p1 = probeWithAmbient("3140000/10000", "15635/50000", "16450/50000");
    const p2 = probeWithAmbient("500000/10000", "15635/50000", "16450/50000");
    const two = {
      ...project,
      media: [
        { id: "a", kind: "video" as const, name: "A", path: "a.mov", color: { hdr: "hlg" as const, sdrLook: "iphone" as const }, duration: 1, hasAudio: false },
        { id: "b", kind: "video" as const, name: "B", path: "b.mov", color: { hdr: "hlg" as const, sdrLook: "iphone" as const }, duration: 1, hasAudio: false },
      ],
    };
    const both = timelineFromKeepRanges(project.id, "a", [{ start: 0, end: 1 }]);
    both.tracks[0]!.clips.push({ id: "c2", kind: "media", mediaId: "b", sourceIn: 0, sourceOut: 1, timelineIn: 1, speed: 1, opacity: 1, volume: 1, muted: false, enabled: true, effects: [], videoFadeIn: 0, videoFadeOut: 0, audioFadeIn: 0, audioFadeOut: 0 });
    const same = await hdrEncoder(two, both, { ...opts, hwaccel: "none", probes: new Map([["a", p1], ["b", p1]]) });
    expect(same?.ambientViewing).toBe("002fe9a03d134042");
    expect(same?.cacheKey).toContain(HDR_PICTURE_REVISION);
    expect(same?.cacheKey).toContain("-amve-002fe9a03d134042");
    expect(same?.args).toContain("dovi_rpu=strip=1");
    const diff = await hdrEncoder(two, both, { ...opts, hwaccel: "none", probes: new Map([["a", p1], ["b", p2]]) });
    expect(diff?.ambientViewing).toBeUndefined();
    expect(diff?.cacheKey).not.toContain("-amve-");
    const pq = await hdrEncoder(footage("pq"), timeline, { ...opts, hwaccel: "none", probes: new Map([["camera", p1]]) });
    expect(pq?.ambientViewing).toBeUndefined();
  });
});
