import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { resolveFfmpeg, runCapture, spawnStats } from "./exec.js";
import { UNLABELLED_SHEET, audition, contactSheet, loggedFrame, movieFaults, packSheet, pictureActivity, qualityEvents, reviewWindow, sampleTimes, screenFrames, watchClip } from "./inspection.js";
import { soundPicture } from "./soundPicture.js";
import { extractFrame } from "./frame.js";
import { forgetCudaFormats, isStoredAsShown, storedAsShown } from "./probe.js";

// A machine without CUDA teaches each test's formats to skip it: every test starts as a fresh engine would.
beforeEach(() => forgetCudaFormats());

it.each([
  ["on a line of its own", "frame:170  pts:2866667 pts_time:2.866667"],
  ["after the start of an error", "[h264 @ 0x13e65b460] frame:170  pts:2866667 pts_time:2.866667"],
  ["after an error whose line hasn't ended", "[h264 @ 000001a60840e180] error while decoding MB 14 5frame:170  pts:2866667 pts_time:2.866667"],
])("reads a frame's time %s", (_, line) => {
  expect(loggedFrame(line)).toEqual({ index: 170, microseconds: 2_866_667 });
});

it("selects the same original VFR frames and preserves their labels when reusing decoded inspection pictures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-sheet-"));
  try {
    const file = join(dir, "anamorphic.mkv");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-vf", "select='not(mod(n,3))+gte(t,1)',setsar=4/3", "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", file]);
    // Before 6.1 FFmpeg can't keep the pictures with their own times, so after one attempt the recording is read twice.
    const [, major, minor] = /version\s+n?(\d+)\.(\d+)/i.exec(await exec.ffmpegVersion()) ?? [];
    const reads = Number(major) < 6 || Number(major) === 6 && Number(minor) < 1 ? 3 : 2;
    for (const mode of ["activity", "scene"] as const) {
      const opts = { origin: 3.25, fps: 30, count: 6, mode };
      const range = { start: .32, end: 1.83 };
      const original = await contactSheet(file, range, opts);
      const decodes = spawnStats.ffmpeg;
      const retained = await contactSheet(file, range, { ...opts, sourceWidth: 1280 });
      expect(spawnStats.ffmpeg - decodes).toBe(reads);
      expect(retained.timestamps.length).toBeGreaterThan(2);
      expect(retained).toEqual(original);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("draws HD footage in its own colours on every kind of sheet, whether the file names them or not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-sheet-colour-"));
  try {
    for (const label of ["bt709", "unknown"]) {
      const file = join(dir, `${label}.mkv`), green = [69, 204, 43];
      // A frame a second, for more than the two minutes a sheet is read through for.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=0x45cc2b:s=1280x720:r=1:d=130,format=gbrp," +
        `scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=${label}`, "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=130",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-threads", "2", "-c:a", "pcm_s16le", file]);
      const opts = { origin: 0, fps: 1, count: 3 }, range = { start: 0, end: 10 };
      const sheets = {
        "read through": await contactSheet(file, range, { ...opts, mode: "uniform" }),
        "a long window": await contactSheet(file, { start: 0, end: 130 }, { ...opts, mode: "uniform" }),
        "its pictures kept": await contactSheet(file, range, { ...opts, mode: "activity", sourceWidth: 1280 }),
        "a review": await reviewWindow(file, range, { ...opts, tempDir: dir }),
      };
      for (const [name, { jpeg }] of Object.entries(sheets)) {
        const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0",
          "-vf", "crop=2:2:160:90", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], { stdin: Buffer.from(jpeg, "base64") });
        const got = [...stdout.subarray(0, 3)];
        expect(Math.max(...got.map((v, i) => Math.abs(v - green[i]!))), `${label}, ${name}: ${got}`).toBeLessThanOrEqual(6);
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("can count a faint change that the default activity threshold leaves out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-faint-"));
  try {
    // The whole picture brightens at 0.5 s by exactly the default threshold, which counts only larger steps.
    const file = join(dir, "faint.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=0x606060:s=320x180:r=25:d=1",
      "-vf", "format=yuv420p,geq=lum='p(X,Y)+20*gte(T,0.5)':cb='p(X,Y)':cr='p(X,Y)'", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-threads", "1", file]);
    const opts = { origin: 0, fps: 25, count: 6, mode: "activity" as const };
    await expect(pictureActivity(file, { start: 0, end: 1 }, { ...opts, maxFrames: 4 })).rejects.toThrow("Too many pictures");
    expect((await contactSheet(file, { start: 0, end: 1 }, opts)).changedFrames).toBe(0);
    expect((await contactSheet(file, { start: 0, end: 1 }, { ...opts, activityThreshold: 22 })).changedFrames).toBe(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("finds the same frames and motion when the original decodes on the GPU, or falls back to the CPU without one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-gpu-sheet-"));
  try {
    const file = join(dir, "moving.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
    for (const mode of ["uniform", "activity", "scene"] as const) {
      const opts = { origin: 0, fps: 30, count: 6, mode, sourceWidth: 1280 };
      const range = { start: .2, end: 1.7 };
      const cpu = await contactSheet(file, range, opts);
      // A machine without CUDA can't run this decoder, and the sheet comes from the CPU instead.
      const gpu = await contactSheet(file, range, { ...opts, decoder: "cuda" });
      expect({ timestamps: gpu.timestamps, columns: gpu.columns, changedFrames: gpu.changedFrames })
        .toEqual({ timestamps: cpu.timestamps, columns: cpu.columns, changedFrames: cpu.changedFrames });
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("says why a frame, a sheet and a motion measure were decoded on the CPU when the GPU could not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-gpu-reason-"));
  const capture = exec.runCapture;
  // Every machine fails the same way here: the hardware read is refused and the CPU read runs.
  const refuse = vi.spyOn(exec, "runCapture").mockImplementation((bin, args, opts) => args.includes("-hwaccel")
    ? Promise.reject(new exec.FfmpegError("ffmpeg exited with code 1", bin, args, 1, "[h264 @ 0x1] Cannot load nvcuda.dll\n[vist#0:0/h264 @ 0x2] Error initializing a decoder\nError opening output files: Operation not permitted\n"))
    : capture(bin, args, opts));
  try {
    const file = join(dir, "moving.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
    const reasons: string[] = [];
    const onFallback = (reason: string) => { reasons.push(reason); };
    const range = { start: .2, end: 1.7 };
    const sheet = { origin: 0, fps: 30, count: 6, mode: "uniform" as const };
    expect((await extractFrame(file, 1.2, { width: 160, decoder: "cuda", onFallback })).equals(await extractFrame(file, 1.2, { width: 160, onFallback }))).toBe(true);
    // CUDA failed on this format and the CPU read it, so the sheet doesn't try CUDA again.
    expect(await contactSheet(file, range, { ...sheet, decoder: "cuda", onFallback })).toEqual(await contactSheet(file, range, { ...sheet, onFallback }));
    expect(await pictureActivity(file, range, { origin: 0, fps: 30, decoder: "videotoolbox", onFallback }))
      .toEqual(await pictureActivity(file, range, { origin: 0, fps: 30, onFallback }));
    // One line each, and nothing from the reads that never asked for the GPU.
    expect(reasons).toEqual([
      "cuda could not decode this frame ([h264] Cannot load nvcuda.dll; Error opening output files: Operation not permitted); decoded it on the CPU.",
      "videotoolbox could not decode this window ([h264] Cannot load nvcuda.dll; Error opening output files: Operation not permitted); decoded it on the CPU.",
    ]);
  } finally {
    refuse.mockRestore();
    forgetCudaFormats();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads a window twice when its pictures cannot be kept from the first read, and says why", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-two-reads-"));
  const capture = exec.runCapture;
  // Only the read that keeps the pictures writes them out as a NUT stream.
  const refuse = vi.spyOn(exec, "runCapture").mockImplementation((bin, args, opts) => args.includes("nut") && args.includes("pipe:1")
    ? Promise.reject(new exec.FfmpegError("ffmpeg exited with code 1", bin, args, 1, "Incompatible pixel format 'gbrp' for codec 'rawvideo'\n"))
    : capture(bin, args, opts));
  try {
    const file = join(dir, "moving.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
    const reasons: string[] = [];
    const opts = { origin: 0, fps: 30, count: 6, mode: "scene" as const };
    const range = { start: .2, end: 1.7 };
    expect(await contactSheet(file, range, { ...opts, sourceWidth: 1280, onFallback: reason => reasons.push(reason) })).toEqual(await contactSheet(file, range, opts));
    expect(reasons).toEqual(["This window's pictures could not be kept from one read (Incompatible pixel format 'gbrp' for codec 'rawvideo'); read it twice."]);
  } finally {
    refuse.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

// Six frames across 102–320 s of a screen recording were refused at two minutes (2026-11-30). Read through, a 4K
// original's 218 s took 51 s: a long window goes to each of its frames instead.
it("goes straight to each evenly spaced frame of a long window, on the clock the editor sees, and keeps a frame two targets share once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-long-sheet-"));
  try {
    // A screen recording that holds still from 60 s to 100 s: no frames between.
    const file = join(dir, "screen.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=140",
      "-vf", "select='lt(t,60.05)+gte(t,100)'", "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", file]);
    const opts = { origin: 5, fps: 10, count: 7, mode: "uniform" as const };
    // A window of up to two minutes is read through as before, and picks its frames by the same rule: the first shown
    // at or after each target. 0, 29.975, 59.95, 89.925 and 119.9 s: 89.925 shows the picture at 100 s.
    const through = await contactSheet(file, { start: 0, end: 120 }, { ...opts, count: 5 });
    expect(through.timestamps).toEqual([0, 30, 60, 100, 119.9].map(t => expect.closeTo(5 + t, 6)));
    const decodes = spawnStats.ffmpeg;
    const sheet = await contactSheet(file, { start: 0, end: 140 }, opts);
    // 0, 23.32, 46.63, 69.95, 93.27, 116.58 and 139.9 s: 69.95 and 93.27 both show the picture at 100 s.
    expect(sheet.timestamps).toEqual([0, 23.4, 46.7, 100, 116.6, 139.9].map(t => expect.closeTo(5 + t, 6)));
    expect(sheet.columns).toBe(3);
    // A read of each target and one to lay out the sheet.
    expect(spawnStats.ffmpeg - decodes).toBe(8);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("reads what is on screen while a recording stands still, and at any moment of a file without an index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-still-reads-"));
  try {
    const seen = (rgb: Buffer) => rgb[0]! > 128 ? "r" : rgb[2]! > 128 ? "b" : ".";
    /** The colour of each picture of a movie or a sheet's first, `fps` a second. */
    const colours = async (input: string[], stdin?: Buffer, filter = "") => {
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...input, "-an", "-vf", filter + "scale=1:1,format=rgb24", "-f", "rawvideo", "-"], { stdin });
      return Array.from({ length: stdout.length / 3 }, (_, i) => seen(stdout.subarray(i * 3))).join("");
    };
    // Red, then blue with a click at 6 s. One recording writes no picture from 1 s until then, nor from 7 s on. The other
    // is a stream, read from its next key picture on.
    for (const [name, pictures] of [["still.mp4", "select='not(between(t,1.001,5.999)+gt(t,7.001))'"], ["camera.ts", "null"]] as const) {
      const file = join(dir, name), window = { start: 3, end: 7 }, sheet = { origin: 10, fps: 30, count: 4 };
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=red:s=320x180:r=30:d=9", "-f", "lavfi", "-i", "aevalsrc='if(between(t,6,6.05),0.8*sin(2*PI*1000*t),0)':s=48000:d=9",
        "-vf", `drawbox=color=blue:t=fill:enable='gte(t,5.999)',${pictures}`, "-fps_mode", "passthrough", "-force_key_frames", "6", "-g", "300", "-sc_threshold", "0",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
      const frames = async (range: { start: number; end: number }) => {
        const all: string[] = [];
        await screenFrames(file, range, { fps: 2, width: 32, height: 18 }, (_, rgb) => { all.push(seen(rgb)); });
        return all.join("");
      };
      expect(await frames(window), name).toBe("rrrrrrbb");
      expect(await pictureActivity(file, window, { origin: 0, fps: 30 }), name).toMatchObject({ changedFrames: 1, lastChangeAt: expect.closeTo(6, 1) });
      const { mp4 } = await watchClip(file, window, { origin: 3, clock: "source", tempDir: dir }), clip = join(dir, "watch.mp4");
      await writeFile(clip, mp4);
      expect(await colours(["-i", clip], undefined, "crop=40:40:200:120,"), name).toBe("rrrrrrbb");
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", clip, "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"]);
      expect(Array.from({ length: stdout.length / 2 }, (_, i) => Math.abs(stdout.readInt16LE(i * 2))).findIndex(level => level > 6000) / 48000, name).toBeCloseTo(3, 1);
      if (name === "camera.ts") {
        const { timestamps } = await contactSheet(file, { start: 3, end: 5 }, { ...sheet, mode: "uniform" });
        expect(timestamps).toEqual([0, 2 / 3, 4 / 3, 2 - 1 / 30].map(t => expect.closeTo(13 + t, 1)));
        continue;
      }
      // No picture starts in these windows, the second at the recording's end. The one on screen is there all the same.
      for (const [start, end, colour] of [[3, 5, "r"], [8, 9, "b"]] as const) {
        expect(await frames({ start, end })).toBe(colour.repeat(2 * (end - start)));
        for (const mode of ["uniform", "activity", "scene"] as const) {
          const { timestamps, columns, changedFrames, jpeg } = await contactSheet(file, { start, end }, { ...sheet, mode });
          expect({ timestamps, columns, changedFrames }).toEqual({ timestamps: [10 + start], columns: 1, changedFrames: mode === "activity" ? 0 : undefined });
          expect(await colours(["-f", "mjpeg", "-i", "pipe:0"], Buffer.from(jpeg, "base64"), "crop=40:40:140:60,")).toBe(colour);
        }
      }
      // One that a picture does start in begins with it, as it always has.
      expect((await contactSheet(file, window, { ...sheet, mode: "uniform" })).timestamps[0]).toBeCloseTo(16, 2);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("goes straight to each frame of a long window in a file without an index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-long-stream-"));
  try {
    // A key picture every 10 s.
    const file = join(dir, "camera.mts");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=130", "-g", "100", "-keyint_min", "100", "-sc_threshold", "0",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
    const { timestamps } = await contactSheet(file, { start: 3, end: 127 }, { origin: 0, fps: 10, count: 5, mode: "uniform" });
    expect(timestamps).toEqual([0, 30.975, 61.95, 92.925, 123.9].map(t => expect.closeTo(3 + Math.ceil(t * 10 - 0.02) / 10, 1)));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// The tools write a cut's time to the millisecond, and Matroska stores its pictures' own times so: the time asked for
// can be a hair later than the picture it means.
it("shows the pictures right before and at a point of interest whose time is rounded", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-rounded-sheet-"));
  try {
    for (const name of ["cut.mp4", "cut.mkv"]) {
      const file = join(dir, name);
      // Red for 74 pictures, up to the cut at 2.466667 s, then blue.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x90:r=30:d=125", "-vf", "drawbox=color=red:t=fill:enable='lt(n,74)'",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
      // A short window is read through, and one over two minutes goes straight to each of its pictures.
      for (const range of [{ start: 1.467, end: 3.467 }, { start: 1.467, end: 124 }]) {
        const { timestamps } = await contactSheet(file, range, { origin: 0, fps: 30, count: 6, mode: "uniform", focus: 2.467 });
        expect(timestamps, `${name} to ${range.end}`).toEqual(expect.arrayContaining([expect.closeTo(73 / 30, 2), expect.closeTo(74 / 30, 2)]));
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// FFmpeg writes one line in several pieces, and another thread's words can land between them.
it("reads a picture's time where other words run into it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-run-on-"));
  const capture = exec.runCapture;
  let runOn = false;
  const spy = vi.spyOn(exec, "runCapture").mockImplementation(async (bin, args, opts) => {
    const result = await capture(bin, args, opts);
    return runOn ? { ...result, stderr: result.stderr.replace(/\[Parsed_showinfo[^\]]*\] (?=n:)/g, "[Parsed_freezedetect_3 @ 0x1] freeze_s").replace(/^frame:/gm, "[h264 @ 0x1] $&") } : result;
  });
  try {
    const file = join(dir, "moving.mp4");
    await capture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=25:d=2", "-f", "lavfi", "-i", "anullsrc", "-vf",
      "drawbox=x=100:y=60:w=60:h=60:color=white:t=fill:enable='between(n,20,22)',negate=enable='gte(n,35)'", "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-t", "2", file]);
    const range = { start: 0, end: 2 }, opts = { origin: 0, fps: 25, count: 6 };
    const read = () => Promise.all([contactSheet(file, range, { ...opts, mode: "activity" }), contactSheet(file, range, { ...opts, mode: "scene" }),
      reviewWindow(file, range, { ...opts, tempDir: dir })]);
    const expected = await read();
    expect(expected[0].changedFrames).toBe(3);
    runOn = true;
    expect(await read()).toEqual(expected);
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});

it("spreads a sheet's frames evenly, and around scene changes and a point of interest when it has them", () => {
  const near = (times: number[]) => times.map(t => expect.closeTo(t, 9));
  // Uniform: the first and last frame and evenly between, never more frames than the window holds. One is the first.
  expect(sampleTimes(1, 10, 4, [])).toEqual(near([0, 0.3, 0.6, 0.9]));
  expect(sampleTimes(10, 10, 1, [])).toEqual([0]);
  expect(sampleTimes(0.2, 10, 6, [])).toEqual(near([0, 0.1]));
  expect(sampleTimes(0.05, 10, 6, [])).toEqual([0]);
  // Scene changes: both ends, then the changes, then the middle of the widest gap left.
  expect(sampleTimes(10, 10, 4, [2, 6])).toEqual([0, 2, 6, 9.9]);
  expect(sampleTimes(10, 10, 5, [2, 6])).toEqual([0, 2, 4, 6, 9.9]);
  expect(sampleTimes(10, 10, 2, [5])).toEqual([0, 9.9]);
  // More changes than places keeps an even share of them.
  expect(sampleTimes(10, 10, 4, [1, 2, 3, 4, 5, 6])).toEqual([0, 1, 4, 9.9]);
  // A point of interest brings the frame before it and the frame on it, then the gaps fill.
  expect(sampleTimes(10, 10, 4, [], 5)).toEqual([0, 4.9, 5, 9.9]);
  expect(sampleTimes(10, 10, 6, [5], 5)).toEqual(near([0, 2.45, 4.9, 5, 7.45, 9.9]));
  // One outside the window is clamped onto an end, and adds no frame of its own.
  for (const focus of [50, -3]) expect(sampleTimes(10, 10, 4, [], focus)).toEqual(near([0, 2.475, 4.95, 9.9]));
  // A window too short to fill stops when no gap is wider than a frame and a half.
  expect(sampleTimes(0.2, 10, 6, [], 0.1)).toEqual(near([0, 0.1]));
});

it("reads a whole movie's frames, black and still pictures, including one that lasts to the end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-movie-"));
  try {
    const file = join(dir, "movie.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=25:d=0.2", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=1",
      "-filter_complex", "[1:v]tpad=stop_mode=clone:stop_duration=1[moving];[0:v][moving]concat=n=2[v]",
      "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p", file]);
    const { frames, black, frozen } = await movieFaults(file, 2.2);
    expect(frames).toBe(55);
    expect(black).toEqual([{ start: 0, end: expect.closeTo(0.2, 2) }]);
    expect(frozen).toEqual([{ start: expect.closeTo(1.16, 1), end: 2.2 }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("finds a black stretch, a frozen picture and a jump in level, on the clock the editor sees", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-quality-"));
  try {
    // One second of black and silence, one of a moving picture with a tone, then the picture holds still to the end.
    const file = join(dir, "events.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x180:r=25:d=1", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=1",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-filter_complex",
      "[1:v]tpad=stop_mode=clone:stop_duration=1[moving];[0:v][moving]concat=n=2[v];[2:a]volume='if(lt(t,1),0,1)':eval=frame[a]",
      "-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-f", "matroska", file]);
    const events = await qualityEvents(file, { start: 0, end: 3 }, 100);
    const black = events.find(event => event.kind === "black")!;
    expect(black.start).toBeCloseTo(100, 1);
    expect(black.end).toBeCloseTo(101, 1);
    // A freeze still running when the window ends is closed at the window's end.
    const freeze = events.filter(event => event.kind === "freeze").at(-1)!;
    expect(freeze.start).toBeGreaterThan(101.9);
    expect(freeze.end).toBeCloseTo(103, 1);
    // The tone starts inside one 80 ms window, so the step up can span that window and the next.
    const rise = events.filter(event => event.kind === "level-rise");
    expect(rise.length).toBeGreaterThan(0);
    for (const step of rise) {
      expect(Math.abs(step.start - 101)).toBeLessThan(0.1);
      expect(step.end).toBe(step.start);
      expect(step.deltaDb).toBeGreaterThanOrEqual(12);
    }
    expect(events.some(event => event.kind === "level-drop")).toBe(false);
    const range = { start: 0.12, end: 2.84 };
    const options = { fps: 25, count: 6, focus: 101, origin: 100, mode: "uniform" as const };
    const expected = { ...await contactSheet(file, range, options), events: await qualityEvents(file, range, 100), wav: await audition(file, range) };
    const decodes = spawnStats.ffmpeg;
    expect(await reviewWindow(file, range, { ...options, includeAudio: true, tempDir: dir })).toEqual(expected);
    expect(spawnStats.ffmpeg - decodes).toBe(1);
    // A microphone that stops before the picture ends gets silence in the audition. The level reading
    // still uses only the actual samples in the last partial bucket.
    const short = join(dir, "short-audio.mkv");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-c:v", "copy", "-af", "atrim=end=1.72", "-c:a", "pcm_s16le", short]);
    const observed = await reviewWindow(short, range, { ...options, includeAudio: true, tempDir: dir });
    expect(observed.wav).toEqual(await audition(short, range));
    expect(Buffer.from(observed.wav!, "base64").subarray(-1024)).toEqual(Buffer.alloc(1024));
    expect(observed.events).toEqual(await qualityEvents(short, range, 100));
    expect(observed.events.some(event => event.kind === "level-drop")).toBe(true);
    // The moving, level second on its own has nothing to report.
    expect(await qualityEvents(file, { start: 1.1, end: 1.9 }, 100)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("packs frames it is handed into one labelled sheet, three to a row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-pack-"));
  try {
    const file = join(dir, "moving.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
    const times = [0.1, 0.3, 0.5, 0.7];
    const frames = await Promise.all(times.map(t => extractFrame(file, t, { width: 320 })));
    const four = await packSheet(frames, times, false);
    expect([four.timestamps, four.columns]).toEqual([times, 3]);
    // Two rows of 320x204 cells with a 2-pixel gap between them.
    expect(jpegSize(Buffer.from(four.jpeg, "base64"))).toEqual({ width: 3 * 320 + 4, height: 2 * 204 + 2 });
    const two = await packSheet(frames.slice(0, 2), times.slice(0, 2), false);
    expect(two.columns).toBe(2);
    expect(jpegSize(Buffer.from(two.jpeg, "base64"))).toEqual({ width: 2 * 320 + 2, height: 204 });
    await expect(packSheet([Buffer.from("not a picture")], [0], false)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** Width and height from a baseline JPEG’s frame header. */
function jpegSize(jpeg: Buffer) {
  for (let at = 2; at + 9 < jpeg.length;) {
    const marker = jpeg[at + 1]!;
    if (marker === 0xc0 || marker === 0xc2) return { width: jpeg.readUInt16BE(at + 7), height: jpeg.readUInt16BE(at + 5) };
    at += 2 + jpeg.readUInt16BE(at + 2);
  }
}

it("grabs the same frame size when the original decodes on the GPU, or on the CPU without one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-gpu-frame-"));
  try {
    const file = join(dir, "moving.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
    const cpu = await extractFrame(file, 1.2, { width: 320 });
    const gpu = await extractFrame(file, 1.2, { width: 320, decoder: "cuda" });
    expect(jpegSize(gpu)).toEqual(jpegSize(cpu));
    expect(jpegSize(cpu)).toEqual({ width: 320, height: 180 });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("counts a file as stored as shown only when its frames need no turning", () => {
  const video = { isStillImage: false, displayMatrix: false };
  for (const rotation of [0, 360, -360]) expect(storedAsShown({ ...video, rotation })).toBe(true);
  for (const rotation of [90, -90, 180, 270]) expect(storedAsShown({ ...video, rotation })).toBe(false);
  // A vertical flip alone reads as no rotation, and a photo keeps its turn in its own tag.
  expect(storedAsShown({ ...video, rotation: 0, displayMatrix: true })).toBe(false);
  expect(storedAsShown({ ...video, rotation: 0, isStillImage: true })).toBe(false);
});

it("keeps a file whose frames need turning on the CPU when the GPU is asked for, so it comes out turned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-gpu-rotated-"));
  try {
    const upright = join(dir, "upright.mp4"), rotated = join(dir, "rotated.mp4"), flipped = join(dir, "flipped.mp4"), photo = join(dir, "photo.png");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", upright]);
    // A phone's portrait video: the same landscape stream, with a note to show it turned. Then one with a flip alone.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-display_rotation", "90", "-i", upright, "-c", "copy", rotated]);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-display_vflip", "-i", upright, "-c", "copy", flipped]);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", upright, "-frames:v", "1", "-update", "1", photo]);
    expect(await isStoredAsShown(upright)).toBe(true);
    for (const file of [rotated, flipped, photo]) expect(await isStoredAsShown(file)).toBe(false);

    // One CPU decode and the same picture, with CUDA or without: frames kept on the GPU would come out unturned,
    // and a machine without CUDA would spend a failed GPU attempt first.
    const runs = async <T>(job: () => Promise<T>) => {
      const before = spawnStats.ffmpeg;
      return { result: await job(), ffmpeg: spawnStats.ffmpeg - before };
    };
    const cpu = await extractFrame(rotated, 1.2, { width: 320 });
    expect(jpegSize(cpu)).toEqual({ width: 320, height: 568 });
    expect(await runs(() => extractFrame(rotated, 1.2, { width: 320, decoder: "cuda" }))).toEqual({ result: cpu, ffmpeg: 1 });
    const still = await extractFrame(photo, 0, { width: 320 });
    expect(await runs(() => extractFrame(photo, 0, { width: 320, decoder: "cuda" }))).toEqual({ result: still, ffmpeg: 1 });

    for (const mode of ["uniform", "activity"] as const) {
      const opts = { origin: 0, fps: 30, count: 6, mode, sourceWidth: 1280 };
      const range = { start: .2, end: 1.7 };
      const plain = await runs(() => contactSheet(rotated, range, opts));
      expect(await runs(() => contactSheet(rotated, range, { ...opts, decoder: "cuda" }))).toEqual(plain);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// A shell script stands in for an FFmpeg built without libfreetype: real FFmpeg on PATH, refusing drawtext.
it.skipIf(process.platform === "win32")("draws sheets without time labels and says why when FFmpeg can't draw text, and refuses pictures that need text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-no-text-"));
  try {
    const file = join(dir, "clip.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=2", "-f", "lavfi", "-i", "sine=d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-c:a", "aac", file]);
    const opts = { origin: 0, fps: 25, count: 4, mode: "uniform" as const };
    const labelled = await contactSheet(file, { start: 0, end: 2 }, opts);
    expect(labelled).not.toHaveProperty("note");
    const bin = join(dir, "ffmpeg-no-text");
    await writeFile(bin, [
      "#!/bin/sh",
      "for a; do",
      "  if [ \"$a\" = -filters ]; then ffmpeg \"$@\" | grep -v ' drawtext '; exit 0; fi",
      "  case \"$a\" in *drawtext*) echo \"No such filter: 'drawtext'\" >&2; exit 8;; esac",
      "done",
      "exec ffmpeg \"$@\"",
    ].join("\n") + "\n", { mode: 0o755 });
    vi.stubEnv("SCARLET_FFMPEG", bin);
    const sheet = await contactSheet(file, { start: 0, end: 2 }, opts);
    expect(sheet).toMatchObject({ timestamps: labelled.timestamps, columns: labelled.columns, note: UNLABELLED_SHEET });
    expect(sheet.jpeg).not.toBe(labelled.jpeg);
    const tile = (await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-frames:v", "1", "-vf", "scale=320:180", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])).stdout;
    expect(await packSheet([tile], [0], true)).toMatchObject({ timestamps: [0], note: UNLABELLED_SHEET });
    expect(await reviewWindow(file, { start: 0, end: 1 }, { origin: 0, fps: 25, count: 3, tempDir: dir })).toMatchObject({ note: UNLABELLED_SHEET });
    // A grid can't be read without its percents, and a sound picture without its words: each says why, with no path.
    const grid = extractFrame(file, 0.5, { width: 320, grid: { width: 320, height: 180 } });
    await expect(grid).rejects.toBeInstanceOf(exec.MissingFilterError);
    await expect(grid).rejects.toThrow(/^This copy of FFmpeg can’t draw text, so Scarlet can’t label the grid’s lines/);
    expect((await extractFrame(file, 0.5, { width: 320 })).subarray(0, 2)).toEqual(Buffer.from([255, 216]));
    const sound = soundPicture(file, { range: { start: 0, end: 1 } });
    await expect(sound).rejects.toBeInstanceOf(exec.MissingFilterError);
    await expect(sound).rejects.not.toThrow(dir);
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it("streams screenFrames with async callbacks and yields to the event loop during heavy per-frame work", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-screen-yield-"));
  try {
    const file = join(dir, "clip.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=20:d=1",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", file]);
    const indices: number[] = [];
    let timerFiredBeforeEnd = false;
    let done = false;
    const timer = setTimeout(() => { if (!done) timerFiredBeforeEnd = true; }, 5);
    const count = await screenFrames(file, { start: 0, end: 1 }, { fps: 20, width: 64, height: 36 }, async (index, rgb) => {
      expect(rgb.length).toBe(64 * 36 * 3);
      indices.push(index);
      // Simulate ~3 ms of synchronous CPU work per frame; without yielding across frames, 20 frames would stall 60+ ms.
      const until = performance.now() + 3;
      while (performance.now() < until) { /* busy */ }
    });
    done = true;
    clearTimeout(timer);
    expect(count).toBe(20);
    expect(indices).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(timerFiredBeforeEnd).toBe(true);

    // Aborting mid-frame waits for the active async onFrame to settle before rejecting, preventing cleanup races.
    const ac = new AbortController();
    let inFlightDone = false;
    let settledBeforeReject = false;
    await screenFrames(file, { start: 0, end: 1 }, { fps: 20, width: 64, height: 36, signal: ac.signal }, async index => {
      if (index === 0) {
        ac.abort();
        await new Promise(resolve => setTimeout(resolve, 40));
        inFlightDone = true;
      }
    }).catch(() => { settledBeforeReject = inFlightDone; });
    expect(settledBeforeReject).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("stops a stuck hardware sheet read and retries the same pictures once on the CPU", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-stalled-sheet-"));
  const file = join(dir, "clip.mp4");
  const capture = exec.runCapture;
  const spy = vi.spyOn(exec, "runCapture");
  try {
    await capture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=2",
      "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", file]);
    const opts = { origin: 0, fps: 25, count: 2, mode: "uniform" as const };
    const range = { start: 0, end: 1.6 };
    const expected = await contactSheet(file, range, opts);
    const reasons: string[] = [];
    let deadline: number | undefined;
    spy.mockClear().mockImplementation((bin, args, options) => {
      if (!args.includes("-hwaccel")) return capture(bin, args, options);
      deadline = options?.hardwareTimeoutMs;
      // A real child that opens its pipes and then hangs. The second timer is only a safety net for a broken test.
      return capture(process.execPath, ["-e", "setTimeout(() => process.exit(1), 3000)", "--", "-hwaccel", "videotoolbox"],
        { ...options, hardwareTimeoutMs: 150 });
    });
    const actual = await contactSheet(file, range, { ...opts, decoder: "videotoolbox", onFallback: reason => reasons.push(reason) });
    expect(actual).toEqual(expected);
    expect(deadline).toBeGreaterThan(15_000);
    expect(reasons).toEqual([expect.stringContaining("timed out")]);
    expect(spy.mock.calls.filter(([, args]) => args.includes(file))).toHaveLength(2);
  } finally {
    spy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
});
