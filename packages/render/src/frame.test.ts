import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOps, createProject, emptyTimeline, timelineFromKeepRanges, type MediaAsset, type Project } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture, spawnStats } from "./exec.js";
import { cropPicture, extractFilmstrip, extractFrame, percentGrid, renderTimelineFrame, renderTimelineFrameFFmpeg } from "./frame.js";
import { stillLookFilters, toneMapChain } from "./hdr.js";
import { makeProxy } from "./proxy.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { renderRange } from "./render.js";

/** A JPEG's pixels as RGB, with its size read from how many there are at the width asked for. */
async function pixels(jpeg: Buffer, width: number) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: jpeg });
  const height = stdout.length / 3 / width;
  return { height, at: (x: number, y: number) => [...stdout.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)] };
}

it("shows footage in its own colours in a JPEG, which is read as BT.601 whatever it was made from", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-colour-"));
  try {
    const green = [69, 204, 43];
    const film = async (name: string, size: string, matrix: "bt709" | "bt601", label: string) => {
      const file = join(dir, name);
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=c=0x45cc2b:s=${size}:r=30:d=1,format=gbrp,` +
        `scale=out_color_matrix=${matrix}:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=${label}`, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-threads", "1", file]);
      return file;
    };
    const hd = await film("hd.mp4", "1280x720", "bt709", "bt709");
    // Players read HD that names no colour as BT.709, and smaller footage as BT.601.
    const unnamed = await film("unnamed.mp4", "1280x720", "bt709", "unknown"), sd = await film("sd.mp4", "640x360", "bt601", "unknown");
    const copy = join(dir, "copy.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", unnamed, "-vf", "scale=640:360", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-threads", "1", copy]);
    const project = createProject("Colour", { width: 1280, height: 720, fps: 30 });
    project.media.push({ id: "hd", name: "Camera", kind: "video", path: hd, ...probeToAssetFields(await probeMedia(hd)) });
    const timeline = timelineFromKeepRanges(project.id, "hd", [{ start: 0, end: 1 }]);
    const drawn = {
      "HD": await extractFrame(hd, 0.5),
      "HD at its own size": await extractFrame(hd, 0.5, { native: true }),
      "HD without a colour": await extractFrame(unnamed, 0.5),
      "its preview copy": await extractFrame(copy, 0.5, { recording: { width: 1280, height: 720 } }),
      "SD without a colour": await extractFrame(sd, 0.5),
      "the timeline’s strip": await extractFilmstrip(hd, [2, 20], 30),
      "a frame of the timeline": await renderTimelineFrameFFmpeg(project, timeline, { start: 0.5, end: 0.5 + 1 / 30 }, dir, undefined, 320),
    };
    for (const [name, jpeg] of Object.entries(drawn)) {
      const { at } = await pixels(jpeg, name === "HD at its own size" ? 1280 : name === "the timeline’s strip" ? 321 : 320);
      const got = at(40, 40);
      expect(Math.max(...got.map((v, i) => Math.abs(v - green[i]!))), `${name}: ${got}`).toBeLessThanOrEqual(6);
    }
    // A PNG of it has the same colours: its RGB comes from the same reading of the footage.
    const png = await extractFrame(unnamed, 0.5, { format: "png" });
    const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "png_pipe", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: png });
    expect(Math.max(...green.map((v, i) => Math.abs(v - stdout[i]!))), `PNG: ${[...stdout.subarray(0, 3)]}`).toBeLessThanOrEqual(6);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("lifts only the iPhone footage on a strip, as a still of each frame does, however its frames are read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-strip-iphone-"));
  try {
    const film = join(dir, "video.mp4");
    // A new colour every second, so each cell shows whether it was read from its own moment.
    await runCapture(resolveFfmpeg(), ["-v", "error", ...["0x506478", "0x786450", "0x507850", "0x646464"].flatMap(c => ["-f", "lavfi", "-i", `color=c=${c}:s=320x180:r=30:d=4,format=gbrp`]),
      "-filter_complex", "[0][1][2][3]concat=n=4,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
      "-c:v", "libx264", "-crf", "8", "-threads", "1", film]);
    const stills = async (frames: number[], iphone: Set<number>) => Promise.all(frames.map(async frame =>
      (await pixels(await extractFrame(film, (frame + 0.5) / 30, { width: 160, fps: 30, ...iphone.has(frame) && { sdrLook: "iphone" as const } }), 160)).at(80, 45)));
    // Seconds apart, each frame is sought by itself. Closer together, one read supplies them all.
    for (const frames of [[60, 180, 300, 420], [100, 119, 121, 140]]) for (const layout of ["16:9", "source-aspect"] as const) {
      const iphone = new Set([frames[0]!, frames[2]!]), gap = layout === "16:9" ? 1 : 0;
      const sheet = await pixels(await extractFilmstrip(film, frames, 30, undefined, layout, iphone), 4 * 160 + 3 * gap);
      const cells = frames.map((_, i) => sheet.at(i * (160 + gap) + 80, 45)), wanted = await stills(frames, iphone), plain = await stills(frames, new Set());
      for (const [i, cell] of cells.entries()) {
        expect(Math.max(...cell.map((v, c) => Math.abs(v - wanted[i]![c]!))), `${layout} frame ${frames[i]}: ${cell}, still ${wanted[i]}`).toBeLessThanOrEqual(3);
      }
      expect(cells[0]![1]! - plain[0]![1]!).toBeGreaterThan(6);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60_000);

it("reads a recording's headers once for all its pictures, and again once the file has changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-headers-"));
  try {
    const file = join(dir, "camera.mp4");
    const film = (color: string) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=1280x720:r=30:d=1`,
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", file]);
    for (const color of ["red", "blue"]) {
      await film(color);
      const before = spawnStats.ffprobe;
      for (const time of [0.2, 0.4, 0.6]) await extractFrame(file, time, { width: 160 });
      expect(spawnStats.ffprobe - before, color).toBe(1);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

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
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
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
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", file]);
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
        "-vf", "drawbox=color=blue:t=fill:enable=gte(t\\,1)", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", ...clock, file]);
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
      "-vf", "setpts=PTS+0.5/TB", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-threads", "1", file]);
    const [r, , b] = (await pixels(await extractFrame(file, 0.1, { width: 32, fps: 24 }), 32)).at(16, 9);
    expect(r! - b!).toBeGreaterThan(100);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("gives the picture on screen in a long pause, and in a file without an index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-frame-"));
  try {
    const paused = join(dir, "paused.mp4"), stream = join(dir, "stream.ts"), long = join(dir, "long.ts");
    // A screen recorder writes nothing while the screen stands still, here red from 1 to 6 s, and then a key picture.
    const colours = (until: number) => `drawbox=color=red:t=fill:enable='between(t,0.99,${until}-0.01)',drawbox=color=blue:t=fill:enable='gte(t,${until}-0.01)'`;
    for (const [file, until, outOfOrder] of [[paused, 6, "2"], [long, 18, "0"]] as const) {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=green:s=320x180:r=30:d=${until + 2}`, "-vf", `${colours(until)},select='not(between(t,1.001,${until}-0.001))'`,
        "-fps_mode", "passthrough", "-force_key_frames", `${until}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-bf", outOfOrder, "-b_strategy", "0", "-threads", "1", file]);
    }
    // A stream is read from its next key picture on, here blue at 6 s.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=green:s=320x180:r=30:d=8", "-vf", colours(6),
      "-force_key_frames", "6", "-g", "300", "-sc_threshold", "0", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", stream]);
    const colour = async (file: string, t: number, fps?: number) => {
      const [r, g, b] = (await pixels(await extractFrame(file, t, { width: 32, fps }), 32)).at(16, 9);
      return r! > 100 ? "red" : b! > 100 ? "blue" : g! > 60 ? "green" : "none";
    };
    for (const file of [paused, stream]) {
      expect(await Promise.all([0.5, 1.5, 4, 5.9, 6.1].map(t => colour(file, t, 30)))).toEqual(["green", "red", "red", "red", "blue"]);
      expect(await colour(file, 4)).toBe("red");
    }
    // FFmpeg closes up a gap of over ten seconds in a stream.
    expect(await Promise.all([0.5, 1.5, 4, 17.9, 18.1].map(t => colour(long, t, 30)))).toEqual(["green", "red", "red", "red", "blue"]);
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
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-threads", "1", file]);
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
    expect(await drift(await renderTimelineFrame(project, timeline, range, dir, undefined, 640))).toBeLessThanOrEqual(6);
    expect(await drift(await extractFrame(file, 0.5, { width: 640, fps: 30 }))).toBeLessThanOrEqual(6);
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
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "60", "-bf", "2", "-threads", "1", file]);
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

it("strips PNG colour chunks and lifts iPhone HLG stills to sRGB while leaving video renders and other looks unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-iphone-still-"));
  try {
    const ffmpeg = resolveFfmpeg();
    const pngRgb = async (png: Buffer, width: number, x: number, y: number) => {
      const { stdout } = await runCapture(ffmpeg, ["-v", "error", "-f", "image2pipe", "-c:v", "png", "-i", "pipe:0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: png });
      const at = (y * width + x) * 3;
      return [stdout[at]!, stdout[at + 1]!, stdout[at + 2]!] as const;
    };
    const hlg = join(dir, "iphone.mkv");
    // 10-bit HLG 75% reference white neutral patch (Y=721 -> ~145 in Apple 1/1.96 movie codes, ~155 in sRGB).
    await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      "nullsrc=s=64x64:r=10:d=0.5,format=yuv420p10le,geq=lum=721:cb=512:cr=512," +
      "setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67",
      "-c:v", "ffv1", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc", hlg]);
    const sdr = join(dir, "sdr.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      "color=c=0x808080:s=64x64:r=10:d=0.5,format=rgb24,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p," +
      "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-threads", "1", sdr]);

    // Video-derived PNGs must not carry cICP/cHRM/gAMA/iCCP chunks that trigger gamma 2.4 decoding.
    const sdrPng = await extractFrame(sdr, 0.2, { width: 64, format: "png", fps: 10 });
    expect(["cICP", "cHRM", "gAMA", "iCCP"].filter(chunk => sdrPng.includes(chunk))).toEqual([]);
    const directPng = await extractFrame(hlg, 0.2, { width: 64, format: "png", fps: 10, hdr: "hlg", sdrLook: "iphone" });
    expect(["cICP", "cHRM", "gAMA", "iCCP"].filter(chunk => directPng.includes(chunk))).toEqual([]);

    // Expected sRGB lift of the 1/1.96 movie code (~145 -> ~155).
    const toSrgb = (code: number) => {
      const u = code / 255;
      const lin = u < 0.0516 ? u / 17.2 : u ** 1.96;
      return Math.round(255 * (lin <= 0.0031308 ? lin * 12.92 : 1.055 * lin ** (1 / 2.4) - 0.055));
    };
    const { stdout: movieRaw } = await runCapture(ffmpeg, ["-v", "error", "-i", hlg,
      "-vf", [...toneMapChain("hlg", false, "iphone"), "scale=in_color_matrix=bt709:out_range=pc"].join(","),
      "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]);
    const movieCode = movieRaw[0]!;
    const expectedSrgb = toSrgb(movieCode);
    expect(expectedSrgb - movieCode).toBeGreaterThanOrEqual(7);

    const directRgb = await pngRgb(directPng, 64, 32, 32);
    for (const ch of directRgb) expect(Math.abs(ch - expectedSrgb)).toBeLessThanOrEqual(3);

    const directJpeg = await extractFrame(hlg, 0.2, { width: 64, format: "jpeg", fps: 10, hdr: "hlg", sdrLook: "iphone" });
    const directJpegRgb = (await pixels(directJpeg, 64)).at(32, 32);
    for (const ch of directJpegRgb) expect(Math.abs(ch! - expectedSrgb)).toBeLessThanOrEqual(4);

    // A tone-mapped SDR proxy stays in 1/1.96 movie codes, and extracting a still with sdrLook:"iphone" matches direct.
    const tagged = join(dir, "iphone.mov");
    await runCapture(ffmpeg, ["-v", "error", "-i", hlg, "-c", "copy", "-movflags", "use_metadata_tags", "-metadata", "com.apple.quicktime.model=iPhone 15 Pro", tagged]);
    expect((await probeMedia(tagged)).color?.sdrLook).toBe("iphone");
    const proxy = join(dir, "proxy.mp4");
    await makeProxy(tagged, proxy, { height: 64, hwaccel: "none" });
    const proxyPng = await extractFrame(proxy, 0.2, { width: 64, format: "png", fps: 10, sdrLook: "iphone" });
    const proxyRgb = await pngRgb(proxyPng, 64, 32, 32);
    for (const ch of proxyRgb) expect(Math.abs(ch - expectedSrgb)).toBeLessThanOrEqual(4);
    const proxyJpeg = await extractFrame(proxy, 0.2, { width: 64, format: "jpeg", fps: 10, sdrLook: "iphone" });
    const proxyJpegRgb = (await pixels(proxyJpeg, 64)).at(32, 32);
    for (const ch of proxyJpegRgb) expect(Math.abs(ch! - expectedSrgb)).toBeLessThanOrEqual(4);

    // Other looks return no still-only lift.
    expect(stillLookFilters(undefined)).toEqual([]);
    expect(stillLookFilters("samsung")).toEqual([]);

    // Timeline still lifts only the iPhone clip; an overlaid SDR strip stays unchanged, and video renders stay in 1/1.96.
    const project = createProject("iPhone", { width: 64, height: 64, fps: 10 });
    project.media.push(
      { id: "cam", name: "cam", kind: "video", path: "iphone.mkv", duration: 0.5, width: 64, height: 64, fps: 10, hasAudio: false, hasAlpha: false, color: { hdr: "hlg", sdrLook: "iphone" } } as MediaAsset,
      { id: "sdr", name: "sdr", kind: "video", path: "sdr.mp4", duration: 0.5, width: 64, height: 64, fps: 10, hasAudio: false, hasAlpha: false } as MediaAsset,
    );
    const timeline = applyOps(emptyTimeline(project.id), [
      { op: "addTrack", track: { id: "t0", kind: "video", name: "T0", clips: [] } },
      { op: "addTrack", track: { id: "t1", kind: "video", name: "T1", clips: [] } },
      { op: "addClip", trackId: "t0", clip: { id: "c0", kind: "media", mediaId: "cam", sourceIn: 0, sourceOut: 0.5, timelineIn: 0 } },
      { op: "addClip", trackId: "t1", clip: { id: "c1", kind: "media", mediaId: "sdr", sourceIn: 0, sourceOut: 0.5, timelineIn: 0, transform: { scale: 0.5, x: 0.25, y: 0 } } },
    ]);
    const tlPng = await renderTimelineFrameFFmpeg(project, timeline, { start: 0.2, end: 0.3 }, dir, undefined, 64, { format: "png" });
    expect(["cICP", "cHRM", "gAMA", "iCCP"].filter(chunk => tlPng.includes(chunk))).toEqual([]);
    const leftCam = await pngRgb(tlPng, 64, 10, 32);
    const rightSdr = await pngRgb(tlPng, 64, 48, 32);
    for (const ch of leftCam) expect(Math.abs(ch - expectedSrgb)).toBeLessThanOrEqual(4);
    for (const ch of rightSdr) expect(Math.abs(ch - 128)).toBeLessThanOrEqual(4);

    // Video render keeps the unlifted 1/1.96 movie code.
    const camOnly = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 0.5 }]);
    const rendered = join(dir, "out.mp4");
    await renderRange(project, camOnly, { start: 0, end: 0.5 }, rendered, { mediaRoot: dir, quality: "delivery", hwaccel: "none" });
    const renderedPngNoLift = await extractFrame(rendered, 0.2, { width: 64, format: "png", fps: 10 });
    const renderedRgb = await pngRgb(renderedPngNoLift, 64, 32, 32);
    for (const ch of renderedRgb) expect(Math.abs(ch - movieCode)).toBeLessThanOrEqual(4);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60_000);
