import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { hardwareEncoderFailure, withRenderEncoder } from "./encoder.js";
import { FfmpegError } from "./exec.js";
import { MissingAvcPictures } from "./joinMovies.js";

let dir: string;
let ffmpeg: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-encoder-"));
  // An ffmpeg that lists a hardware encoder and passes its one-frame test, so the render below starts on it.
  ffmpeg = path.join(dir, "ffmpeg");
  await fs.writeFile(ffmpeg, "#!/bin/sh\nfor a; do [ \"$a\" = -encoders ] && { echo ' V....D h264_nvenc NVIDIA'; echo ' V....D libx264 x264'; exit 0; }; done\nexit 0\n", { mode: 0o755 });
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it.skipIf(process.platform === "win32").each([
  [1, "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: unsupported device (2)"],
  [3221225477, ""],
] as const)("retries a failed hardware preview on x264 (exit %i)", async (code, stderr) => {
  const tried: string[] = [];
  const result = await withRenderEncoder({ width: 640, height: 360, fps: 30 }, { hwaccel: "auto", ffmpegPath: ffmpeg, quality: "preview" }, async attempt => {
    tried.push(attempt.videoEncoder.name);
    if (attempt.videoEncoder.name === "h264_nvenc") {
      throw new FfmpegError("ffmpeg failed", ffmpeg, ["-c:v", "h264_nvenc"], code, stderr);
    }
    return { warnings: [] as string[] };
  });
  expect(tried).toEqual(["h264_nvenc", "libx264"]);
  expect(result.warnings.join("\n")).toContain("h264_nvenc could not encode this preview");
});

it.each([
  [0xc0000374, ""], // STATUS_HEAP_CORRUPTION
  [-1073740791, ""], // STATUS_STACK_BUFFER_OVERRUN, also used for fast-fail
  [1, "[vost#0:0/h264_nvenc @ 0x1] Error submitting video frame to the encoder: Generic error in an external library"],
] as const)("recognizes a driver failure during delivery (exit %i)", (code, stderr) => {
  const failed = new FfmpegError("ffmpeg failed", "ffmpeg", ["-c:v", "h264_nvenc"], code, stderr);
  expect(hardwareEncoderFailure(failed, "h264_nvenc")).toBe(true);
  expect(hardwareEncoderFailure(failed, "h264_qsv")).toBe(false);
});

it("limits crash retries to FFmpeg runs that used the hardware encoder", () => {
  const crash = (encoder: string, code: number) => new FfmpegError("crashed", "ffmpeg", ["-c:v", encoder], code, "");
  expect(hardwareEncoderFailure(crash("h264_nvenc", -1073741819), "h264_nvenc")).toBe(true);
  expect(hardwareEncoderFailure(crash("libx264", 3221225477), "libx264")).toBe(false);
  expect(hardwareEncoderFailure(crash("copy", 3221225477), "h264_nvenc")).toBe(false);
  expect(hardwareEncoderFailure(crash("h264_nvenc", 1), "h264_nvenc")).toBe(false);
});

/** A delivery of several sections that `failure` ends while NVENC encodes it. Which encoders were tried, and what came of it. */
async function endedWith(failure: ConstructorParameters<typeof FfmpegError>) {
  const tried: string[] = [];
  const outcome = await withRenderEncoder({ width: 640, height: 360, fps: 30 }, { hwaccel: "auto", ffmpegPath: ffmpeg, quality: "delivery", concurrency: 4 }, async (attempt, sectionReady) => {
    tried.push(attempt.videoEncoder.name);
    sectionReady();
    if (attempt.videoEncoder.name === "h264_nvenc") throw new FfmpegError(...failure);
    return { warnings: [] as string[] };
  }).catch((error: unknown) => error);
  return { tried, outcome };
}

it.skipIf(process.platform === "win32").each(["SIGSEGV", "SIGBUS", "SIGILL", "SIGABRT", "SIGTRAP"] as const)(
  "goes on with x264 when a driver takes FFmpeg down on a Mac or Linux (%s)", async signal => {
    const { tried, outcome } = await endedWith([`ffmpeg exited with ${signal}`, ffmpeg, ["-c:v", "h264_nvenc"], null, "", true, signal]);
    expect(tried).toEqual(["h264_nvenc", "libx264"]);
    expect(outcome).toEqual({ warnings: [expect.stringContaining(`h264_nvenc could not encode this export (ffmpeg exited with ${signal}); retried with libx264.`)] });
  });

it.skipIf(process.platform === "win32").each(["SIGKILL", "SIGTERM"] as const)(
  "keeps the encoder when something else ended FFmpeg, as a system short of memory does (%s)", async signal => {
    const { tried, outcome } = await endedWith([`ffmpeg exited with ${signal}`, ffmpeg, ["-c:v", "h264_nvenc"], null, "", true, signal]);
    expect(tried).toEqual(["h264_nvenc"]);
    expect(outcome).toMatchObject({ killedBy: signal });
  });

it.skipIf(process.platform === "win32").each([
  ["auto", ["h264_nvenc", "libx264"]],
  ["none", ["libx264"]],
] as const)("goes on with x264 when a hardware encoder keeps dropping a picture, and refuses it from x264 itself (hardware: %s)", async (hwaccel, expected) => {
  const tried: string[] = [];
  const render = (dropping: string) => {
    tried.length = 0;
    return withRenderEncoder({ width: 640, height: 360, fps: 30 }, { hwaccel, ffmpegPath: ffmpeg, quality: "delivery", concurrency: 4 }, async (attempt, sectionReady) => {
      tried.push(attempt.videoEncoder.name);
      sectionReady();
      if (attempt.videoEncoder.name === dropping || dropping === "all") throw new MissingAvcPictures(new Map());
      return { warnings: [] as string[] };
    });
  };
  await expect(render("all")).rejects.toThrow("missing a picture");
  expect(tried).toEqual(expected);
  const { warnings } = await render("h264_nvenc");
  expect(tried).toEqual(expected);
  expect(warnings).toEqual(hwaccel === "none" ? [] : ["h264_nvenc could not encode this export (A video section is missing a picture.); retried with libx264."]);
});

it.skipIf(process.platform === "win32")("retries busy hardware sessions at concurrency 1 and caps libx264 fallback concurrency to 2", async () => {
  const attempts: Array<{ encoder: string; concurrency?: number }> = [];
  const res = await withRenderEncoder({ width: 640, height: 360, fps: 30 }, { hwaccel: "auto", ffmpegPath: ffmpeg, quality: "preview", concurrency: 8 }, async attempt => {
    attempts.push({ encoder: attempt.videoEncoder.name, concurrency: attempt.concurrency });
    if (attempts.length === 1) {
      throw new FfmpegError("ffmpeg failed", ffmpeg, ["-c:v", "h264_nvenc"], 1, "[h264_nvenc @ 0x1] Cannot create compression session: -12902");
    }
    if (attempts.length === 2) {
      throw new FfmpegError("ffmpeg failed", ffmpeg, ["-c:v", "h264_nvenc"], 1, "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: unsupported device (2)");
    }
    return { warnings: [] as string[] };
  });
  expect(attempts).toEqual([
    { encoder: "h264_nvenc", concurrency: 8 },
    { encoder: "h264_nvenc", concurrency: 1 },
    { encoder: "libx264", concurrency: 2 },
  ]);
  expect(res.warnings.join("\n")).toContain("retried the preview one section at a time");
  expect(res.warnings.join("\n")).toContain("retried with libx264");
});

it.skipIf(process.platform === "win32").each([
  ["published", [4, 1, 2]],
  ["busy", [4, 1, 2]],
  ["busy then transient", [4, 1, 2]],
  ["transient then busy", [4, 1, 2]],
  ["cold", [4, 2]],
  ["preview", [4, 2]],
  ["driver crash", [4, 2]],
  ["decoder failed", [4, 2]],
  ["invalid input", [4]],
  ["encoder warning before an input failure", [4]],
  ["cancelled", [4]],
  ["superseded", [4]],
] as const)("bounds hardware recovery for a %s section failure", async (scenario, expected) => {
  const cancel = new AbortController(), stop = new AbortController();
  const attempts: number[] = [], encoders: string[] = [];
  const render = withRenderEncoder({ width: 320, height: 180, fps: 30 }, {
    quality: scenario === "preview" ? "preview" : "delivery", hwaccel: "auto", ffmpegPath: ffmpeg,
    concurrency: 4, signal: cancel.signal, stopBeforeBatch: stop.signal, onProgress: (_fraction: number) => {},
  }, async (attempt, sectionReady) => {
    attempts.push(attempt.concurrency);
    encoders.push(attempt.videoEncoder.name);
    if (attempt.videoEncoder.name === "libx264") return { warnings: [] as string[] };
    // A progress update alone does not mean the encoder published any reusable picture.
    attempt.onProgress(1);
    if (scenario !== "cold") sectionReady();
    if (scenario === "cancelled") cancel.abort();
    if (scenario === "superseded") stop.abort();
    const busy = scenario === "busy" || (scenario === "busy then transient" && attempts.length === 1) ||
      (scenario === "transient then busy" && attempts.length > 1);
    const message = scenario === "encoder warning before an input failure" ? "[h264_nvenc @ 0x1] Using default preset\nError opening input file camera.mov" :
      scenario === "invalid input" ? "Error opening input file camera.mov" :
      scenario === "decoder failed" ? "[h264_nvenc @ 0x1] Using default preset\nError while decoding stream #0:0" :
      busy ? "[h264_nvenc @ 0x1] device busy" : "[vost#0:0/h264_nvenc @ 0x1] Error submitting video frame to the encoder";
    throw new FfmpegError("failed", ffmpeg, ["-c:v", "h264_nvenc"], scenario === "driver crash" ? -1073741819 : 1, message);
  });
  if (expected.length === 1) await expect(render).rejects.toThrow();
  else await render;
  expect(attempts).toEqual(expected);
  expect(encoders).toEqual(expected.map(n => n === 2 ? "libx264" : "h264_nvenc"));
});
