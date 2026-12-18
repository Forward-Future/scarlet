import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOps, emptyTimeline, type MediaAsset, type Project } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { cropPicture, extractFrame, percentGrid, renderTimelineFrame } from "./frame.js";

/** A JPEG's pixels as RGB, with its size read from how many there are at the width asked for. */
async function pixels(jpeg: Buffer, width: number) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: jpeg });
  const height = stdout.length / 3 / width;
  return { height, at: (x: number, y: number) => [...stdout.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)] };
}

it("labels lines at round percents of the whole picture, closer together over a smaller area", () => {
  const labels = (filters: string[]) => filters.flatMap(f => /text='([^']+)'/.exec(f)?.[1] ?? []);
  const whole = percentGrid([0, 0, 1, 1], 1920, 1080);
  expect(labels(whole)).toEqual(["10", "20", "30", "40", "50", "60", "70", "80", "90", "10", "20", "30", "40", "50", "60", "70", "80", "90"]);
  expect(whole.find(f => f.startsWith("drawbox=x=960:"))).toBeDefined();
  // A fifth of the picture across: lines every 5 percent, placed where those percents fall in the area.
  const part = percentGrid([0.4, 0.2, 0.6, 0.5], 1000, 844);
  expect(labels(part).slice(0, 3)).toEqual(["45", "50", "55"]);
  expect(part.find(f => f.startsWith("drawbox=x=500:"))).toBeDefined();
  expect(labels(part).slice(3)).toEqual(["25", "30", "35", "40", "45"]);
});

it("draws one area of a frame at the width asked for, with the grid over it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const file = join(dir, "halves.mp4");
    // Red on the left half, blue on the right.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=1,drawbox=x=320:y=0:w=320:h=360:color=blue:t=fill",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", file]);
    const right = await pixels(await extractFrame(file, 0.5, { width: 320, area: [0.5, 0, 1, 1] }), 320);
    expect(right.height).toBe(360);
    const [r, , b] = right.at(20, 180);
    expect(b! - r!).toBeGreaterThan(100);
    const gridded = await pixels(await extractFrame(file, 0.5, { width: 640, grid: { width: 640, height: 360 } }), 640);
    expect(gridded.height).toBe(360);
    // The 30 percent line is lighter than the red beside it.
    expect(gridded.at(192, 300)[1]!).toBeGreaterThan(gridded.at(180, 300)[1]! + 40);

    // Full native lossless PNG keeps exact source dimensions and cropped native area dimensions.
    const fullPng = await extractFrame(file, 0.5, { native: true, format: "png" });
    expect(fullPng.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect([fullPng.readUInt32BE(16), fullPng.readUInt32BE(20)]).toEqual([640, 360]);
    const cropPng = await extractFrame(file, 0.5, { native: true, format: "png", area: [0.5, 0, 1, 1] });
    expect([cropPng.readUInt32BE(16), cropPng.readUInt32BE(20)]).toEqual([320, 360]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("cuts one part of a drawn picture down to the width asked for, never past its own pixels", async () => {
  // Red on the left half, blue on the right, as a frame of the edit drawn at the video's size.
  const { stdout: whole } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=640x360,drawbox=x=320:y=0:w=320:h=360:color=blue:t=fill",
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1"]);
  const right = await pixels(await cropPicture(whole, [0.5, 0, 1, 0.5], 1280), 320);
  // A quarter of the picture keeps its own 320 by 180 pixels: asked for 1280, it isn't enlarged.
  expect(right.height).toBe(180);
  const [r, , b] = right.at(20, 90);
  expect(b! - r!).toBeGreaterThan(100);
  const smaller = await pixels(await cropPicture(whole, [0, 0, 0.5, 1], 160), 160);
  expect(smaller.height).toBe(180);
  const [r2, , b2] = smaller.at(80, 90);
  expect(r2! - b2!).toBeGreaterThan(100);
});

it("falls back once after a frame helper crashes, keeping the same time and index for the CPU", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  const capture = exec.runCapture;
  const file = join(dir, "moving.mp4");
  const spy = vi.spyOn(exec, "runCapture");
  try {
    await capture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=24:d=2",
      "-c:v", "libx264", "-threads", "1", file]);
    const opts = { native: true, format: "png", indexedMp4: true, fps: 24 } as const;
    const expected = await extractFrame(file, 1.2, opts);
    spy.mockClear().mockImplementation((bin, args, options) => {
      if (args.includes("videotoolbox")) throw new exec.FfmpegError("SIGBUS", bin, args, null, "", true, "SIGBUS");
      return capture(bin, args, options);
    });
    const reasons: string[] = [];
    const png = await extractFrame(file, 1.2, { ...opts, decoder: "videotoolbox", onFallback: reason => reasons.push(reason) });
    expect(png.equals(expected)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    const hardware = spy.mock.calls[0]![1], cpu = spy.mock.calls[1]![1];
    expect(hardware).toContain("videotoolbox");
    expect(hardware.slice(0, hardware.indexOf("-i"))).toContain("-threads:v");
    expect(cpu).not.toContain("-threads:v");
    expect(hardware[hardware.indexOf("-filter_threads") + 1]).toBe("1");
    expect(cpu).not.toContain("-hwaccel");
    expect(cpu).not.toContain("-filter_threads");
    expect(cpu).toContain("-nofind_stream_info");
    expect(reasons).toEqual([expect.stringContaining("SIGBUS")]);
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("stops a cancelled frame read without trying another seek or decoder", async () => {
  const stop = new AbortController();
  const spy = vi.spyOn(exec, "runCapture").mockImplementation(async () => {
    stop.abort();
    throw new exec.AbortError();
  });
  try {
    const frame = extractFrame("moving.mp4", 1.2, { decoder: "videotoolbox", signal: stop.signal, indexedMp4: true });
    await expect(frame).rejects.toMatchObject({ name: "AbortError" });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); }
});

it("gives the frame on screen at a time inside a frame, at a frame's start and inside the last frame", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const fine = join(dir, "red-blue.mp4"), coarse = join(dir, "red-blue-coarse.mp4");
    // 48 frames at 24 fps: red before 1 s, blue from 1 s. The last red frame starts at 0.958 s, the last blue one at 1.958 s.
    // Then the same on a clock that counts whole frames, which rounds any time between them.
    for (const [file, clock] of [[fine, []], [coarse, ["-video_track_timescale", "24"]]] as const) {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=24:d=2",
        "-vf", "drawbox=color=blue:t=fill:enable=gte(t\\,1)", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", ...clock, file]);
    }
    const colour = async (file: string, t: number, fps?: number) => {
      const [r, , b] = (await pixels(await extractFrame(file, t, { width: 32, fps }), 32)).at(16, 9);
      return r! > b! ? "red" : "blue";
    };
    for (const [file, fps] of [[fine, 24], [fine, undefined], [coarse, 24]] as const) {
      // Inside the last red frame, just before the change, and right at its end.
      expect(await Promise.all([0, 0.96, 0.98, 0.999].map(t => colour(file, t, fps)))).toEqual(["red", "red", "red", "red"]);
      // Exactly on a frame's start, and on it as written to the millisecond.
      expect(await colour(file, 1, fps)).toBe("blue");
      expect(await colour(file, 0.958, fps)).toBe("red");
      // Inside the last frame, and at the video's end.
      expect(await Promise.all([1.96, 1.98, 1.999, 2].map(t => colour(file, t, fps)))).toEqual(["blue", "blue", "blue", "blue"]);
    }
    // Two times inside one frame give the same picture.
    expect((await extractFrame(fine, 0.96, { width: 32, fps: 24 })).equals(await extractFrame(fine, 0.99, { width: 32, fps: 24 }))).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("gives the first frame for a time before the video's first frame", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const file = join(dir, "late.mp4");
    // The picture starts half a second into the file, after its sound.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=24:d=1", "-f", "lavfi", "-i", "anullsrc=d=1.5",
      "-vf", "setpts=PTS+0.5/TB", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-threads", "1", file]);
    const [r, , b] = (await pixels(await extractFrame(file, 0.1, { width: 32, fps: 24 }), 32)).at(16, 9);
    expect(r! - b!).toBeGreaterThan(100);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("gives a still picture's one frame at any time a clip of it is on the timeline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const png = join(dir, "logo.png");
    const jpg = join(dir, "photo.jpg");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", "-update", "1", png]);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x64", "-frames:v", "1", "-update", "1", jpg]);
    // A still held for five seconds is asked for at its own times, past the two seconds a frame is looked back for.
    for (const t of [0, 1, 2.5, 4.9]) {
      const [r, , b] = (await pixels(await extractFrame(png, t, { width: 32 }), 32)).at(16, 16);
      expect([t, r! - b! > 100]).toEqual([t, true]);
    }
    // JPEG stills must decode cleanly without `-ss 0` (which yields 0 frames under FFmpeg 9's image2 demuxer).
    for (const t of [0, 2.5]) {
      const [r, , b] = (await pixels(await extractFrame(jpg, t, { width: 32 }), 32)).at(16, 16);
      expect([t, b! - r! > 100]).toEqual([t, true]);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("shows a paused picture in the movie's own colors, from the edit and from its finished preview", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const file = join(dir, "bars.mp4");
    // Red, green, yellow and blue, a quarter each, coded and labelled BT.709 as a camera's are.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=0xc00000:s=640x360:r=30:d=1,format=rgb24,"
      + "drawbox=x=160:w=160:h=360:color=0x00c000:t=fill,drawbox=x=320:w=160:h=360:color=0xc0c000:t=fill,drawbox=x=480:w=160:h=360:color=0x0000c0:t=fill,"
      + "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
      "-c:v", "libx264", "-crf", "8", "-threads", "1", file]);
    const media = { id: "m", kind: "video", name: "bars.mp4", path: "bars.mp4", storage: "copied", duration: 1, width: 640, height: 360, fps: 30,
      hasAudio: false, hasAlpha: false } as MediaAsset;
    const project = { id: "p", name: "p", settings: { width: 640, height: 360, fps: 30, sampleRate: 48000 }, media: [media] } as unknown as Project;
    const timeline = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v", kind: "video", name: "V", clips: [] } },
      { op: "addClip", trackId: "v", clip: { id: "c", kind: "media", mediaId: "m", sourceIn: 0, sourceOut: 1, timelineIn: 0 } },
    ]);
    const colors = [[192, 0, 0], [0, 192, 0], [192, 192, 0], [0, 0, 192]];
    /** How far the worst channel is from the color it was drawn in. */
    const drift = async (jpeg: Buffer) => {
      const picture = await pixels(jpeg, 640);
      return Math.max(...colors.flatMap((color, i) => picture.at(80 + i * 160, 180).map((value, channel) => Math.abs(value - color[channel]!))));
    };
    const range = { start: 0.5, end: 0.5 + 1 / 30 };
    expect(await drift(await renderTimelineFrame(project, timeline, range, dir, undefined, 640, { screen: true }))).toBeLessThanOrEqual(6);
    expect(await drift(await extractFrame(file, 0.5, { width: 640, fps: 30, screen: true }))).toBeLessThanOrEqual(6);
    // Without it the codes go in unchanged, which is what the editor saw shift.
    expect(await drift(await extractFrame(file, 0.5, { width: 640, fps: 30 }))).toBeGreaterThan(15);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** Whether this Mac is a virtual machine, as GitHub's runners are. */
const virtualMac = process.platform === "darwin" && execFileSync("sysctl", ["-n", "kern.hv_vmm_present"], { encoding: "utf8" }).trim() === "1";
/** A JPEG's pixels as RGB bytes. */
const raw = async (jpeg: Buffer) => (await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: jpeg })).stdout;

it.runIf(process.platform === "darwin")("gives the same JPEG, byte for byte, from VideoToolbox as from the CPU", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const file = join(dir, "moving.mp4");
    // Moving detail, B-frames and a keyframe every 2 s, so a frame between keyframes decodes from others.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "60", "-bf", "2", "-threads", "1", file]);
    for (const t of [0.5, 1.37, 3.9]) {
      const cpu = await extractFrame(file, t, { width: 640, fps: 30 });
      const fallbacks: string[] = [];
      const gpu = await extractFrame(file, t, { width: 640, fps: 30, decoder: "videotoolbox", onFallback: reason => fallbacks.push(reason) });
      expect(fallbacks).toEqual([]);
      if (!virtualMac) { expect(gpu.equals(cpu)).toBe(true); continue; }
      // A virtual Mac has no media engine, so its VideoToolbox decodes close to the CPU rather than byte for byte.
      const [a, b] = await Promise.all([raw(cpu), raw(gpu)]);
      expect(b.length).toBe(a.length);
      let total = 0;
      for (let i = 0; i < a.length; i++) total += Math.abs(a[i]! - b[i]!);
      expect(total / a.length, `t=${t}`).toBeLessThan(2);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
