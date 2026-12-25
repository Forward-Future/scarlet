import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { applyOps, createProject, emptyTimeline, makeMediaClip, type Timeline, type TimeRange } from "@scarlet/timeline";
import { closeCaptionBrowsers, hasChrome, renderFullCached, resolveFfmpeg, resolveFfprobe, runCapture } from "./index.js";
import * as render from "./render.js";
import { assembleSegments } from "./segments.js";

afterAll(() => closeCaptionBrowsers());

it("repairs only H.264 sections with a missing picture and refuses a second bad copy", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-missing-picture-"));
  const output = path.join(dir, "export.mp4"), source = path.join(dir, "picture.mp4");
  const project = createProject("Missing picture", { width: 160, height: 90, fps: 30 });
  project.media.push({ id: "cam", kind: "video", name: "Camera", path: source, hash: "camera", hasAudio: false,
    hasAlpha: false, duration: 3, fps: 30, width: 160, height: 90 });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip("cam", 0, 3, 0)];
  const encode = vi.spyOn(render, "renderRange");
  try {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=30:d=1",
      "-c:v", "libx264", "-bf", "0", "-g", "28", "-movflags", "+faststart", source]);
    // Keep all 30 samples and their times. Replace the last one, just after a keyframe, with one 26-byte SEI.
    const good = await fs.readFile(source), bad = Buffer.from(good);
    const last = bad.indexOf("stsz") + 16 + 29 * 4;
    const at = bad.length - bad.readUInt32BE(last);
    expect(bad.readUInt32BE(last)).toBeGreaterThan(30);
    bad.writeUInt32BE(30, last);
    Buffer.concat([Buffer.from([0, 0, 0, 26, 6, 5, 22]), Buffer.alloc(22, 42), Buffer.from([128])]).copy(bad, at);
    const attempts: number[] = [];
    let alwaysBad = false;
    encode.mockImplementation(async (_project, _timeline, range, file) => {
      attempts.push(range.start);
      await fs.writeFile(file, alwaysBad || attempts.length === 2 ? bad : good);
      return { warnings: [] } as render.RenderResult;
    });
    const run = () => renderFullCached(project, timeline, path.join(dir, "cache"), output, {
      quality: "delivery", mediaRoot: dir, segmentSeconds: 1, exportRange: { start: 0, end: 3 },
      videoEncoder: { name: "h264_videotoolbox", cacheKey: "test", args: [], pixelFormat: "yuv420p" },
    });
    const fresh = await run();
    expect(attempts).toEqual([0, 1, 2, 1]);
    expect(fresh.warnings).toContainEqual(expect.stringContaining("frames were missing"));
    const [first, middle, third] = fresh.segments.map(s => s.file);
    await fs.writeFile(middle!, bad);
    // The FFmpeg assembly path must reject the same damaged section before remuxing.
    await expect(assembleSegments([middle!], output, { checkAvc: true })).rejects.toThrow("missing a picture");
    attempts.length = 0;
    const repaired = await run();
    expect(attempts).toEqual([1]);
    expect(repaired.segments.map(s => s.cached)).toEqual([true, false, true]);
    expect((await decoded(output)).video).toHaveLength(90);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-xerror", "-i", output, "-f", "null", "-"]);
    const previous = await fs.readFile(output);
    await fs.writeFile(middle!, bad);
    alwaysBad = true;
    await expect(run()).rejects.toThrow("missing a picture");
    expect(attempts).toEqual([1, 1]);
    await expect(fs.stat(middle!)).rejects.toMatchObject({ code: "ENOENT" });
    for (const file of [first!, third!]) expect(await fs.readFile(file)).toEqual(good);
    expect(await fs.readFile(output)).toEqual(previous);
    if (process.platform === "win32") return;
    // With no encoder fixed, one that drops the picture each time gives way to the next, which renders every section.
    const nvenc = path.join(dir, "ffmpeg-nvenc");
    await fs.writeFile(nvenc, `#!/bin/sh\ncase " $* " in *" -encoders "*) echo ' V....D h264_nvenc NVIDIA'; exit 0;; *" h264_nvenc "*) exit 0;; esac\nexec '${resolveFfmpeg()}' "$@"\n`, { mode: 0o755 });
    const tried: string[] = [];
    encode.mockImplementation(async (_project, _timeline, range, file, options) => {
      const { name } = options.videoEncoder!;
      tried.push(`${name} ${range.start}`);
      await fs.writeFile(file, name === "h264_nvenc" && range.start === 1 ? bad : good);
      return { warnings: [] } as render.RenderResult;
    });
    const switched = await renderFullCached(project, timeline, path.join(dir, "cache-auto"), output, {
      quality: "delivery", mediaRoot: dir, segmentSeconds: 1, exportRange: { start: 0, end: 3 }, hwaccel: "auto", ffmpegPath: nvenc,
    });
    expect(tried).toEqual(["h264_nvenc 0", "h264_nvenc 1", "h264_nvenc 2", "h264_nvenc 1", "libx264 0", "libx264 1", "libx264 2"]);
    expect(switched.encoder).toBe("libx264");
    expect(switched.warnings).toContainEqual(expect.stringContaining("h264_nvenc could not encode this export"));
    expect((await decoded(output)).video).toHaveLength(90);
  } finally {
    encode.mockRestore();
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 60_000);

/** Hash every decoded frame and block of samples, including their presentation times. */
async function decoded(file: string) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-map", "0:v", "-map", "0:a",
    "-fps_mode:v", "passthrough", "-f", "framemd5", "-"]);
  const lines = stdout.toString().split("\n");
  return { video: lines.filter(line => line.startsWith("0,")), audio: lines.filter(line => line.startsWith("1,")) };
}

/** The middle cut switches from 440 to 880 Hz. The next clip starts back at 440 Hz, at double speed.
 * Count positive crossings on either side of both joins to check that the pitch and placement survive. */
async function checkJoins(file: string, fps: number, firstFrame: number) {
  const rate = 48000;
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", String(rate), "-f", "s16le", "-"]);
  const pcm = new Int16Array(stdout.buffer, stdout.byteOffset, stdout.length / 2);
  const frequency = (frame: number, offset: number) => {
    const start = Math.round(((frame - firstFrame) / fps + offset) * rate);
    let crossings = 0;
    for (let i = start; i < start + rate / 10; i++) if (pcm[i]! <= 0 && pcm[i + 1]! > 0) crossings++;
    return 10 * crossings;
  };
  for (const [frame, before, after] of [[360, 440, 880], [850, 880, 440]] as const) {
    expect(Math.abs(frequency(frame, -0.11) - before)).toBeLessThan(25);
    expect(Math.abs(frequency(frame, 0.01) - after)).toBeLessThan(25);
  }
}

it("keeps picture and sound across a middle cut, captioned dissolve, speed change and partial export at 29.97 fps", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-fractional-reuse-"));
  try {
    const fps = 30000 / 1001, t = (frame: number) => frame / fps;
    const project = createProject("Fractional cut", { width: 160, height: 90, fps });
    const source = path.join(dir, "camera.mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30000/1001:duration=32",
      "-f", "lavfi", "-i", "aevalsrc='0.1*sin(2*PI*t*if(lt(t,12.5),440,880))':s=48000:d=32", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", source]);
    project.media.push({ id: "cam", kind: "video", name: "Camera", path: source, hash: "fractional", hasAudio: true,
      hasAlpha: false, duration: 32, fps, width: 160, height: 90 });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [
      makeMediaClip("cam", 0, t(880), 0),
      makeMediaClip("cam", t(120), t(900), t(880), { speed: 2, transitionIn: { type: "dissolve", duration: t(20), direction: "left" } }),
    ];
    // The dissolve and the caption's opening animation both straddle the section boundary at the speed change.
    timeline.tracks.push({ id: "captions", name: "Captions", kind: "caption", hidden: false, muted: false, clips: [{
      id: "cue", kind: "caption", enabled: true, timelineIn: t(878), timelineOut: t(925), text: "Moving words",
      style: { animation: "pop", highlightColor: "#FACC15" },
      words: [{ text: "Moving", start: t(878), end: t(900) }, { text: "words", start: t(900), end: t(925) }],
    }] });
    const cut = applyOps(timeline, [{ op: "rippleDelete", start: t(360), end: t(390) }]);
    const render = (edit: Timeline, name: string, cache: string, exportRange?: TimeRange) =>
      renderFullCached(project, edit, path.join(dir, cache), path.join(dir, name + ".mp4"), {
        mediaRoot: dir, hwaccel: "none", quality: "delivery", exportRange, extraArgs: ["-crf", "0"],
        captionRenderer: hasChrome() ? "chrome" : "drawtext",
      });
    await render(timeline, "original", "warm");
    const reused = await render(cut, "cut", "warm");
    expect(reused.segments.map(s => [Math.round(s.range.start * fps), s.cached])).toEqual([
      [0, true], [300, false], [569, true], [850, true],
    ]);
    const full = await decoded(reused.output);
    expect(full.video).toHaveLength(1240);
    expect(full.audio.length).toBeGreaterThan(0);
    await checkJoins(reused.output, fps, 0);
    expect(full).toEqual(await decoded((await render(cut, "fresh", "cold")).output));

    // Trim inside the first and last sections of this range. The entire section between them is reusable.
    const range = { start: t(330), end: t(990) };
    const window = await render(cut, "part", "warm", range);
    expect(window.segments.map(s => s.cached)).toEqual([false, true, false]);
    const part = await decoded(window.output);
    expect(part.video).toHaveLength(660);
    await checkJoins(window.output, fps, 330);
    expect(part).toEqual(await decoded((await render(cut, "fresh-part", "cold-part", range)).output));
    const hash = (line: string) => line.split(",").at(-1);
    expect(part.video.map(hash)).toEqual(full.video.slice(330, 990).map(hash));
    const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries", "stream=duration", "-of", "json", window.output]);
    const durations = JSON.parse(stdout.toString()).streams.map((s: { duration: string }) => Number(s.duration));
    expect(durations).toHaveLength(2);
    for (const duration of durations) expect(Math.abs(duration - t(660))).toBeLessThan(1 / project.settings.sampleRate);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 120_000);
