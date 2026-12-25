import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProject, makeMediaClip, timelineFromKeepRanges, Transform, Transition } from "@scarlet/timeline";
import * as ffmpegExec from "./exec.js";
import { buildFilterGraph, probeMedia, probeToAssetFields, renderFullCached, renderRange, resolveFfmpeg, resolveFfprobe, runCapture } from "./index.js";

const IDENTITY = Transform.parse({});

it("keeps the export canvas when the source changes dimensions halfway through a constant-rate AVC stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-changing-avc-"));
  try {
    const ffmpeg = resolveFfmpeg(), fps = 5;
    const picture = async (size: string) => (await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      `testsrc2=s=${size}:r=${fps}:d=1,setparams=range=tv:colorspace=bt709`, "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-threads", "1", "-f", "h264", "pipe:1"])).stdout;
    const source = join(dir, "changing.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-r", String(fps), "-f", "h264", "-i", "pipe:0", "-c:v", "copy", source],
      { stdin: Buffer.concat([await picture("320x180"), await picture("256x144")]) });
    const frameSizes = async (file: string): Promise<number[][]> => {
      const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=width,height", "-of", "json", file]);
      const result = JSON.parse(stdout.toString()) as { frames: { width: number; height: number }[] };
      return result.frames.map(frame => [frame.width, frame.height]);
    };
    const meta = await probeMedia(source);
    expect(meta).toMatchObject({ width: 320, height: 180, fps, videoFrameCount: 10, videoDuration: 2, videoBFrames: 0 });
    expect(await frameSizes(source)).toEqual([...Array(5).fill([320, 180]), ...Array(5).fill([256, 144])]);
    const project = createProject("Changing camera format", { width: 320, height: 180, fps });
    project.media.push({ id: "cam", name: "Recording", kind: "video", path: source, ...probeToAssetFields(meta) });
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 2 }]);
    const output = join(dir, "out.mp4");
    const result = await renderFullCached(project, timeline, join(dir, "cache"), output,
      { mediaRoot: dir, quality: "delivery", hwaccel: "none", segmentSeconds: 1 });
    expect(result.encoder).toBe("libx264");
    expect(await frameSizes(output)).toEqual(Array(10).fill([320, 180]));

    // Run the real FFmpeg driver-neutral checks on machines with no hardware encoder.
    const run = ffmpegExec.runFfmpeg;
    const worker = vi.spyOn(ffmpegExec, "runFfmpeg").mockImplementation((actual, options) => {
      const args = [...actual];
      const device = args.indexOf("-hwaccel");
      if (device >= 0) args.splice(device, 4);
      args[args.indexOf("-c:v") + 1] = "libx264";
      args[args.indexOf("-pix_fmt") + 1] = "yuv420p";
      return run(args, options);
    });
    try {
      const direct = await renderRange(project, timeline, { start: 1, end: 2 }, output, {
        mediaRoot: dir, quality: "delivery", pictureOnly: true, hwaccel: "videotoolbox",
        videoEncoder: { name: "h264_videotoolbox", cacheKey: "test", args: ["-crf", "0"], pixelFormat: "yuv420p" },
      });
      expect(worker.mock.calls.some(([args]) => args.includes("-hwaccel_output_format"))).toBe(true);
      expect(direct.args).toContain("[vout]");
      expect(await frameSizes(output)).toEqual(Array(5).fill([320, 180]));
    } finally { worker.mockRestore(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it.each([["the same shape", "160x90", 0], ["another shape", "90x160", 1]])("goes on without losing, adding or moving a picture when a recording changes to %s inside a section", async (_, second, sides) => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-changing-inside-"));
  try {
    const fps = 25, ffmpeg = resolveFfmpeg();
    // Picture n of the recording has brightness 40 + 4n. It changes its size after 25 pictures.
    const part = async (size: string, from: number) => (await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      `nullsrc=s=${size}:r=${fps}:d=1,format=yuv420p,geq=lum='40+4*(N+${from})':cb=128:cr=128`, "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-qp", "4", "-f", "h264", "pipe:1"])).stdout;
    const source = join(dir, "resized.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-r", String(fps), "-f", "h264", "-i", "pipe:0", "-c:v", "copy", source], { stdin: Buffer.concat([await part("320x180", 0), await part(second, 25)]) });
    for (const [width, height] of [[320, 180], [480, 270]] as const) for (const look of [{}, { effects: [{ type: "grade", params: { saturation: 0 }, enabled: true }] }, { transform: { ...IDENTITY, cropLeft: 0.25 } }]) {
      const project = createProject("Resized window", { width, height, fps });
      project.media.push({ id: "cam", name: "Recording", kind: "video", path: source, ...probeToAssetFields(await probeMedia(source)) });
      const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 2 }]);
      Object.assign(timeline.tracks[0]!.clips[0]!, look);
      const graph = await buildFilterGraph(project, timeline, { start: 0.4, end: 1.6 }, { mediaRoot: dir, pictureOnly: true });
      try {
        const { stdout } = await runCapture(ffmpeg, ["-v", "error", ...graph.args, "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"]);
        const size = width * height * 1.5, at = (n: number, x: number) => stdout[n * size + (height / 2) * width + x]!;
        const shown = Array.from({ length: stdout.length / size }, (_, n) => Math.round((at(n, width / 2) - 40) / 4));
        expect([width, look, shown]).toEqual([width, look, Array.from({ length: 30 }, (_, n) => 10 + n)]);
        // A plain picture is fitted by its own shape, as it is when a section starts with it.
        if (sides && width !== 320 && !Object.keys(look).length) expect([at(14, 8) > 60, at(15, 8)]).toEqual([true, 16]);
      } finally { await graph.cleanup(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60_000);

it("draws a transition the quick way on a recording that fills the frame, and in its own shape on one that has changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-changing-transition-"));
  try {
    const fps = 25, ffmpeg = resolveFfmpeg(), width = 640, height = 360;
    const part = async (size: string) => (await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      `color=0xc0c0c0:s=${size}:r=${fps}:d=2,format=yuv420p`, "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-qp", "4", "-f", "h264", "pipe:1"])).stdout;
    const source = join(dir, "resized.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-r", String(fps), "-f", "h264", "-i", "pipe:0", "-c:v", "copy", source], { stdin: Buffer.concat([await part("640x360"), await part("180x320")]) });
    const project = createProject("Resized window", { width, height, fps });
    project.media.push({ id: "cam", name: "Recording", kind: "video", path: source, ...probeToAssetFields(await probeMedia(source)) });
    for (const look of [{ type: "blur" }, { type: "whip" }, { type: "spin" }, { type: "wipe" }, { type: "zoom", direction: "out" }, { type: "zoom", direction: "in" }] as const) for (const changed of [false, true]) {
      const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 2 }]), from = changed ? 2.2 : 0.2;
      const next = makeMediaClip("cam", from + 0.8, from + 1.6, 0.8);
      next.transitionIn = Transition.parse({ ...look, duration: 0.4 });
      timeline.tracks[0]!.clips = [makeMediaClip("cam", from, from + 0.8, 0), next];
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1.6 }, { mediaRoot: dir, pictureOnly: true });
      try {
        // Nothing but a few pixels goes through a formula, and what is blurred is smaller than the frame.
        const recipe = (await readFile(graph.filterArgs.at(-1)!, "utf-8")).split(";");
        for (const line of recipe.filter(line => line.includes("geq="))) expect(line, look.type).toMatch(/\]crop=w=(?:16|640):/);
        for (const line of recipe.filter(line => line.includes("gblur="))) expect(line, look.type).toMatch(/\]scale=[^,]*:flags=area,/);
        const { stdout } = await runCapture(ffmpeg, ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
        expect(stdout.length).toBe(40 * width * height);
        // An upright picture in the middle, a fifth of the frame wide, with nothing beside it. Stretched, it would fill the frame.
        const at = (n: number, x: number) => stdout[n * width * height + (height / 2) * width + x]!;
        const travels = look.type === "whip" || look.type === "spin";
        for (let n = 0; n < 40; n++) if (!travels || n < 15 || n > 31) expect([n, at(n, 40) > 100, at(n, 600) > 100], look.type).toEqual([n, !changed, !changed]);
      } finally { await graph.cleanup(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);

// FFmpeg sets each file's steps up for one size. While it waits for another file it can read on, and it then took a size this
// recording has only later: 2 to 6 in 100 of these transitions came out too narrow on a busy Windows computer (2026-12-19).
// A section that changes right after its first picture is set up for the wrong size every time.
it("draws each picture of a transition in its own shape, whatever size FFmpeg expects", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-changing-section-"));
  try {
    const fps = 25, ffmpeg = resolveFfmpeg(), width = 640, height = 360, changes = 26;
    const part = async (size: string, frames: number) => (await runCapture(ffmpeg, ["-v", "error", "-f", "lavfi", "-i",
      `color=0xc0c0c0:s=${size}:r=${fps},format=yuv420p`, "-frames:v", String(frames), "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-qp", "4", "-f", "h264", "pipe:1"])).stdout;
    const source = join(dir, "resized.mp4");
    await runCapture(ffmpeg, ["-v", "error", "-r", String(fps), "-f", "h264", "-i", "pipe:0", "-c:v", "copy", source],
      { stdin: Buffer.concat([await part("640x360", changes), await part("180x320", 50)]) });
    const project = createProject("Resized window", { width, height, fps });
    project.media.push({ id: "cam", name: "Recording", kind: "video", path: source, ...probeToAssetFields(await probeMedia(source)) });
    for (const look of [{ type: "dissolve" }, { type: "blur" }, { type: "whip" }, { type: "spin" }, { type: "wipe" }, { type: "zoom", direction: "out" }, { type: "zoom", direction: "in" }] as const) {
      // The second clip, and what is left of the first beside it, start one picture before the change.
      const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 2 }]), cut = 20, from = (changes - 1 - cut) / fps;
      const next = makeMediaClip("cam", from + cut / fps, from + 2 * cut / fps, cut / fps);
      next.transitionIn = Transition.parse({ ...look, duration: 0.4 });
      timeline.tracks[0]!.clips = [makeMediaClip("cam", from, from + cut / fps, 0), next];
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: 2 * cut / fps }, { mediaRoot: dir, pictureOnly: true });
      try {
        const { stdout } = await runCapture(ffmpeg, ["-v", "error", ...graph.args, "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
        expect(stdout.length).toBe(2 * cut * width * height);
        const at = (n: number, x: number) => stdout[n * width * height + (height / 2) * width + x]!;
        const travels = look.type === "whip" || look.type === "spin";
        for (let n = 0; n < 2 * cut; n++) if (!travels || n < 15 || n > 31) {
          const wide = n <= cut;
          expect([n, at(n, 40) > 100, at(n, 320) > 100, at(n, 600) > 100], look.type).toEqual([n, wide, true, wide]);
        }
      } finally { await graph.cleanup(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);
