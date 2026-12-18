import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { hdrEncoder } from "./hdrExport.js";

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
