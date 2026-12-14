import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, Transform } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { nativePlan } from "./nativePlan.js";
import { probeMedia } from "./probe.js";
import { segmentKey } from "./segmentKey.js";

let dir: string;
const fps = 29.970052;
const width = 64, height = 36;
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-picture-clock-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function fixture(rate: number, projectFps = fps) {
  const project = createProject("Clock", { width, height, fps: projectFps });
  const asset = { id: "a", name: "Video", kind: "video" as const, path: rate + ".mkv", hash: "source",
    width, height, fps: rate, hasAlpha: false, hasAudio: false,
    previewClock: { frameRate: Number.isInteger(rate) ? rate + "/1" : "30000/1001", startPts: 0, videoStart: 0 } };
  project.media.push(asset);
  const timeline = emptyTimeline(project.id);
  const clip = makeMediaClip(asset.id, 0.5, 8.5, 13 / fps);
  timeline.tracks[0]!.clips = [clip];
  const render = async (start: number, end: number, proxy?: { file: string; start: number }, singleFrame = false) => {
    const graph = await buildFilterGraph(project, timeline, { start: start / projectFps, end: end / projectFps }, {
      mediaRoot: dir, width, height, pictureOnly: true, singleFrame,
      pictureSource: proxy ? async () => proxy : undefined,
    });
    try {
      const pixels = await ff(...graph.args, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
      expect(pixels.length).toBe((end - start) * width * height * 1.5);
      return pixels;
    } finally { await graph.cleanup(); }
  };
  return { project, timeline, asset, clip, render };
}

it.each([24, 30, 60])("keeps the same pictures across independent sections at %i fps", async rate => {
  const { asset, render } = fixture(rate);
  const input = ["-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=${rate}:d=9`];
  await ff(...input, "-c:v", "ffv1", path.join(dir, asset.path));
  // Convert the uninterrupted source on its native clock before Matroska rounds timestamps.
  const expected = await ff(...input, "-vf", `trim=start=0.5:end=8.5,setpts=PTS-STARTPTS,fps=${fps}:eof_action=pass`,
    "-frames:v", "240", "-f", "rawvideo", "-");
  const whole = await render(0, 253);
  expect(whole.subarray(13 * width * height * 1.5).equals(expected)).toBe(true);
  const first = await render(0, 133);
  const middle = await render(133, 252);
  const last = await render(252, 253);
  expect(Buffer.concat([first, middle, last]).equals(whole)).toBe(true);
});

it("advances once per frame after a near-half-frame cut on a millisecond recording", async () => {
  const { asset, project, clip, render } = fixture(29.9700417);
  asset.path = "camera.mkv";
  delete project.media[0]!.previewClock;
  const source = path.join(dir, asset.path), copy = path.join(dir, "camera.mp4");
  // Give each frame its own shade. Both files retain the camera's alternating 33/34 ms timestamps.
  await ff("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=30000/1001:d=4,geq=lum=40+N:cb=128:cr=128`,
    "-c:v", "ffv1", source);
  await ff("-i", source, "-fps_mode", "passthrough", "-enc_time_base", "1:1000",
    "-c:v", "libx264", "-qp", "0", "-bf", "0", copy);
  Object.assign(clip, { sourceIn: 0, sourceOut: 3, timelineIn: 52.49137 / fps });
  const stride = width * height * 1.5;
  for (const proxy of [undefined, { file: copy, start: 0 }]) {
    const pixels = await render(0, 120, proxy);
    expect(pixels[52 * stride]).toBe(16);
    expect(Array.from({ length: 67 }, (_, i) => pixels[(53 + i) * stride])).toEqual(
      Array.from({ length: 67 }, (_, i) => 41 + i));
  }
});

it("keeps a real gap and covers the last visible tick without showing footage beyond the trim", async () => {
  const { asset, clip, render } = fixture(30000 / 1001);
  asset.path = "gap.mkv";
  await ff("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=30000/1001:d=3,geq=lum=40+N:cb=128:cr=128`,
    "-vf", "select='not(eq(n,10))'", "-fps_mode", "passthrough", "-c:v", "ffv1", path.join(dir, asset.path));
  Object.assign(clip, { sourceIn: 0, sourceOut: 2, timelineIn: 12.49 / fps });
  const pixels = await render(0, 75);
  const shades = (frames: number[]) => frames.map(i => pixels[i * width * height * 1.5]);
  expect(shades([21, 22, 23])).toEqual([49, 49, 51]);
  expect(shades([71, 72, 73])).toEqual([99, 99, 16]);
});

it.each([30, 30000 / 1001])("keeps an inset through the final picture at fractional cuts at %s fps", async rate => {
  const { project, timeline, asset } = fixture(rate);
  project.settings.fps = rate;
  delete project.media[0]!.previewClock;
  asset.path = `inset-${rate}.mp4`;
  await ff("-f", "lavfi", "-i", `color=c=white:s=${width}x${height}:r=${rate}:d=5`,
    "-c:v", "libx264", "-qp", "0", "-bf", "0", path.join(dir, asset.path));
  const transform = Transform.parse({ scale: 0.3, x: 0.3, y: 0.3 });
  const edges = [0, 10.131 / rate, 20.262 / rate, 30.393 / rate, 40 / rate];
  for (const moving of [false, true]) {
    timeline.tracks[0]!.clips = edges.slice(0, -1).map((start, i) => {
      const sourceIn = i * 1.276;
      return makeMediaClip(asset.id, sourceIn, sourceIn + edges[i + 1]! - start, start, {
        transform, ...(moving && { keyframes: [
          { time: 0, transform: { x: 0.3 }, ease: "linear" as const },
          { time: 0.1, transform: { x: 0.32 }, ease: "linear" as const },
        ] }),
      });
    });
    // The first frame of a section can be the last frame of a clip.
    for (const start of [0, 20]) {
      const graph = await buildFilterGraph(project, timeline, { start: start / rate, end: 42 / rate }, {
        mediaRoot: dir, width, height, pictureOnly: true,
      });
      try {
        const pixels = await ff(...graph.args, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
        const center = Array.from({ length: 42 - start }, (_, i) => pixels[i * width * height * 1.5 + 28 * width + 51]! > 180);
        expect(center, `moving=${moving}, start=${start}`).toEqual([...Array(40 - start).fill(true), false, false]);
      } finally { await graph.cleanup(); }
    }
  }
});

it("retires cached pictures only for reframed video with fractional trims or placements", () => {
  const { project, timeline, clip } = fixture(30);
  project.settings.fps = 30;
  const changes = () => {
    const key = (previousTrimTail: boolean) => segmentKey(project, timeline, { start: 0, end: 4 },
      { quality: "preview", pictureOnly: true, previousTrimTail });
    return key(true) !== key(false);
  };
  expect(changes()).toBe(false);
  clip.timelineIn = 0;
  clip.transform = Transform.parse({ scale: 0.3, x: 0.3, y: 0.3 });
  expect(changes()).toBe(false);
  clip.timelineIn = 0.007;
  expect(changes()).toBe(true);
  clip.timelineIn = 0;
  clip.sourceIn = 0.507;
  expect(changes()).toBe(true);
  clip.freezeFrame = true;
  expect(changes()).toBe(false);
});

it.each(["source", undefined])("retires only sections overlapping a visible graphic hold (hash %s)", hash => {
  const { project, timeline, clip } = fixture(30, 30);
  const end = 2 + 0.254 / 30;
  const asset = project.media[0]!;
  asset.hash = hash;
  asset.kind = "graphic";
  asset.graphic = { source: "title.html", holds: [{ start: 1, end }] };
  clip.timelineIn = clip.sourceIn = 0;
  clip.sourceOut = end;
  timeline.tracks[0]!.clips.push(makeMediaClip(asset.id, 3, 5, end));
  const changed = (start: number, end: number, assembled = false) => {
    const key = (previousGraphicHold: boolean) => segmentKey(project, timeline, { start, end },
      { quality: "preview", pictureOnly: true, previousGraphicHold, assembled });
    return key(true) !== key(false);
  };
  expect(changed(0, 4, true)).toBe(true);
  expect(changed(0, 1)).toBe(false);
  expect(changed(1, 2)).toBe(true);
  expect(changed(2, 3)).toBe(true); // The first tick belongs to the preceding graphic.
  expect(changed(3, 4)).toBe(false);
  timeline.tracks[0]!.hidden = true;
  expect(changed(1, 2)).toBe(false);
  timeline.tracks[0]!.hidden = false;
  clip.freezeFrame = true;
  expect(changed(1, 2)).toBe(false);
  clip.freezeFrame = false;
  asset.graphic.holds = [];
  expect(changed(1, 2)).toBe(false);
});

it("only retires affected section pictures at normal speed", () => {
  const { project, timeline, clip, asset } = fixture(29.9700417);
  const changed = (start: number) => {
    const key = (previousPlacement: boolean) => segmentKey(project, timeline, { start, end: 4 },
      { quality: "delivery", pictureOnly: true, previousPlacement });
    return key(true) !== key(false);
  };
  expect(changed(0)).toBe(false);
  clip.timelineIn = 12.49 / fps;
  expect(changed(0)).toBe(true);
  expect(changed(1)).toBe(false);
  clip.speed = 0.8;
  expect(changed(0)).toBe(false);
  clip.speed = 1;
  asset.fps = 24;
  expect(changed(0)).toBe(false);
});

it("keeps the same source picture when a finer preview clock places it half a millisecond earlier", async () => {
  const { asset, clip, render } = fixture(30000 / 1001);
  clip.sourceIn = 15 / asset.fps;
  clip.sourceOut = clip.sourceIn + 8;
  const source = path.join(dir, asset.path), proxy = path.join(dir, "copy.mp4");
  await ff("-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30000/1001:d=9`, "-c:v", "ffv1", source);
  await ff("-i", source, "-vf", "settb=1/16000,setpts=max(0\\,PTS-8)", "-fps_mode", "passthrough",
    "-enc_time_base", "1:16000", "-c:v", "libx264", "-qp", "0", "-bf", "0", proxy);
  const whole = await render(0, 253);
  // The section starts at source time 4.537864. The same picture is at 4.538 in the
  // recording and 4.5375 in the copy, so seeking directly there loses it only in the copy.
  const section = await render(134, 253, { file: proxy, start: 0 });
  expect(section.equals(whole.subarray(134 * width * height * 1.5))).toBe(true);
});

it("keeps a preview chunk's source origin and falls back if it starts too late", async () => {
  const { asset, render } = fixture(25);
  const source = path.join(dir, asset.path), proxy = path.join(dir, "chunk.mkv");
  await ff("-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=25:d=9`, "-c:v", "ffv1", source);
  await ff("-ss", "3", "-i", source, "-c:v", "ffv1", proxy);
  const expected = await render(133, 253);
  expect((await render(133, 253, { file: proxy, start: 3 })).equals(expected)).toBe(true);
  expect((await render(133, 253, { file: "missing", start: 5 })).equals(expected)).toBe(true);
});

it("reads a held screen and a bordered, shadowed inset from smaller copies on the same frames", async () => {
  const { project, timeline, asset, clip } = fixture(30000 / 1001);
  asset.path = "screen.mkv";
  asset.width = 256;
  asset.height = 144;
  const source = path.join(dir, asset.path), copy = path.join(dir, "screen.mp4");
  // Adjacent frames differ by at least 43 luma levels. Scaling and compositing
  // at different input sizes can round by a couple of levels on x86.
  const luma = (frame: number) => 40 + (43 * frame) % 160;
  await ff("-f", "lavfi", "-i", "nullsrc=s=256x144:r=30000/1001:d=3,geq=lum='40+mod(43*N,160)':cb=105:cr=122",
    "-c:v", "ffv1", source);
  await ff("-i", source, "-vf", "scale=128:72", "-fps_mode", "passthrough", "-enc_time_base", "1:1000",
    "-c:v", "libx264", "-qp", "0", "-bf", "0", copy);
  Object.assign(clip, { sourceIn: 0.754, sourceOut: 2.754, timelineIn: 0, freezeFrame: true });
  const inset = makeMediaClip(asset.id, 1.01, 2.51, 0, {
    transform: { x: 0.2, y: 0.2, scale: 0.5, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0,
      shadow: true, borderWidth: 8 },
    effects: [{ type: "saturation", enabled: true, params: { value: 0.5 } }],
  });
  timeline.tracks.push({ ...timeline.tracks[0]!, id: "inset", clips: [inset] });
  const draw = async (start?: number) => {
    const requests: number[][] = [];
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 30 / fps }, {
      mediaRoot: dir, width, height, pictureOnly: true, indexedInputs: true,
      pictureSource: start === undefined ? undefined : async (_, from, to, size) => {
        requests.push([from, to, size]);
        return { file: copy, start };
      },
    });
    try {
      const pixels = await ff(...graph.args, "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
      return { pixels, inputs: graph.inputs, requests };
    } finally { await graph.cleanup(); }
  };
  const full = await draw(), fast = await draw(0);
  expect(full.inputs).toEqual([source, source]);
  expect(fast.inputs).toEqual([copy, copy]);
  expect(fast.requests[0]).toEqual([0.754, 1.254, 36]);
  expect(fast.requests[1]?.[2]).toBe(18);
  const stride = width * height * 1.5;
  for (const { pixels } of [full, fast]) {
    expect(pixels.length).toBe(30 * stride);
    for (let i = 0; i < 30; i++) {
      // The screen holds the first frame at or after 0.754 s. The inset
      // starts at the first frame at or after 1.01 s and advances each tick.
      expect(Math.abs(pixels[i * stride + 4 * width + 4]! - luma(23)), `screen at frame ${i}`).toBeLessThanOrEqual(3);
      expect(Math.abs(pixels[i * stride + 25 * width + 44]! - luma(31 + i)), `inset at frame ${i}`).toBeLessThanOrEqual(3);
    }
  }
  // Check the entire composition, including the border, shadow and chroma.
  let largestDifference = 0;
  for (let i = 0; i < full.pixels.length; i++) {
    largestDifference = Math.max(largestDifference, Math.abs(full.pixels[i]! - fast.pixels[i]!));
  }
  expect(largestDifference).toBeLessThanOrEqual(3);

  timeline.tracks.pop();
  expect((await draw(0.2)).inputs).toEqual([source]);
  clip.sourceIn = 16 / asset.fps; // a rounding difference could hold the adjacent frame
  expect((await draw(0)).requests).toEqual([]);
  clip.sourceIn = 0.754;
  asset.previewClock.videoStart = 0.1;
  expect((await draw(0)).requests).toEqual([]);
});

it("retires only affected pictures and keeps the old fingerprint for interrupted jobs", () => {
  const { project, timeline, clip, asset } = fixture(30);
  const range = { start: 4 / fps, end: 182 / fps };
  const key = (old: boolean) => segmentKey(project, timeline, range,
    { quality: "delivery", pictureOnly: true, previousMix: old ? 5 : undefined });
  expect(key(false)).not.toBe(key(true));
  asset.previewClock.frameRate = "24/1";
  expect(key(false)).toBe(key(true));
  asset.previewClock.frameRate = "30/1";
  project.settings.fps = 30;
  clip.timelineIn = range.start;
  expect(key(false)).toBe(key(true));
  project.settings.fps = fps;
  clip.reverse = true;
  expect(key(false)).toBe(key(true));
});

it.each([[4, 1], [5, 1.23], [6, 0.97], [10, 1.01]])(
  "keeps every frame of a %i fps graphic at %f speed, including a section inside its last picture", async (rate, speed) => {
    const { project, timeline, asset, clip, render } = fixture(rate);
    Object.assign(asset, { kind: "graphic", hasAlpha: true, path: `card-${rate}.mov`, duration: 3 });
    Object.assign(clip, { timelineIn: 0.137, sourceIn: 0, sourceOut: 3, speed });
    // Different brightness on each source frame catches an animation restarting a tick late or early.
    await ff("-f", "lavfi", "-i", `color=white:s=${width}x${height}:r=${rate}:d=3,format=yuva444p,geq=lum=60+5*N:cb=128:cr=128:a=255`,
      "-c:v", "prores_ks", "-profile:v", "4444", path.join(dir, asset.path));
    const stop = Math.ceil((clip.timelineIn + 3 / speed - .001) * fps);
    const frame = width * height * 1.5;
    const whole = await render(0, stop + 2);
    const tail = await render(stop - 1, stop + 2);
    const middle = await render(19, stop);
    expect([...Array(stop - 5)].every((_, j) => whole[(j + 5) * frame]! > 45)).toBe(true);
    expect(whole[stop * frame]).toBe(whole[0]);
    expect(tail[0]).toBeGreaterThan(45);
    expect(tail.equals(whole.subarray((stop - 1) * frame))).toBe(true);
    expect(middle.equals(whole.subarray(19 * frame, stop * frame))).toBe(true);
    const key = (old: boolean) => segmentKey(project, timeline, { start: 19 / fps, end: stop / fps },
      { quality: "delivery", pictureOnly: true, previousMix: old ? 5 : undefined });
    expect(key(false)).not.toBe(key(true));
  });

it.each([
  { frames: 553, rate: 29.97045279246178, placement: 2, preview: 514, delivery: 254 },
  { frames: 444, rate: 29.970389737426583, placement: 16918, preview: 17308, delivery: 17238 },
])("keeps all $frames generated pictures despite a small ProRes timestamp drift", async ({ frames, rate, placement, preview, delivery }) => {
  const canvas = 29.970042086623245;
  const { asset, clip, project, timeline, render } = fixture(rate, canvas);
  const file = path.join(dir, `generated-${frames}.mov`);
  // The source picture at each section boundary is a fraction of a millisecond before the seek.
  // Different shades catch both a missing last frame and a section that starts one picture late.
  await ff("-f", "lavfi", "-i", `color=white:s=${width}x${height}:r=30000/1001,format=yuva444p,geq=lum='60+mod(N,150)':cb=128:cr=128:a=255`,
    "-frames:v", String(frames), "-vf", `settb=1/913367,setpts=round(N*913367/${rate})`,
    "-fps_mode", "passthrough", "-enc_time_base", "1:913367", "-video_track_timescale", "913367",
    "-c:v", "prores_ks", "-profile:v", "4444", file);
  const source = await probeMedia(file);
  delete project.media[0]!.previewClock;
  Object.assign(asset, { kind: "graphic", graphic: { source: "card.html" }, hasAlpha: true,
    path: path.basename(file), fps: source.fps, duration: source.duration });
  Object.assign(clip, { timelineIn: placement / canvas, sourceIn: 0, sourceOut: frames / source.fps });
  const end = placement + frames, stride = width * height * 1.5;
  const whole = await render(placement, end + 1);
  expect(whole[(frames - 1) * stride]).toBeGreaterThan(45);
  expect(whole[frames * stride]).toBe(16);
  for (const start of [preview, delivery, end - 1]) {
    const section = await render(start, end + 1);
    expect(section.equals(whole.subarray((start - placement) * stride)), `section at ${start}`).toBe(true);
    // The macOS worker can composite ProRes 4444 natively. Other platforms use the graph above.
    if (process.platform === "darwin") {
      const plan = await nativePlan(project, timeline, { start: start / canvas, count: end + 1 - start,
        mediaRoot: dir, width, height, format: "bgra" });
      expect(plan?.frames.map(f => f[0] && Math.round(f[0].time * source.fps))).toEqual(
        Array.from({ length: end + 1 - start }, (_, i) => start + i === end ? undefined : start + i - placement));
    }
  }
  const paused = await render(end - 1, end, undefined, true);
  expect(paused.equals(whole.subarray((frames - 1) * stride, frames * stride))).toBe(true);
  const range = { start: preview / canvas, end: end / canvas };
  const key = (old: boolean) => segmentKey(project, timeline, range,
    { quality: "preview", pictureOnly: true, previousMix: old ? 5 : undefined });
  expect(key(false)).not.toBe(key(true));
  // A genuine overrun must reveal the layer underneath, even on the very first tick after EOF.
  clip.sourceOut += 2 / canvas;
  const overrun = await render(placement, end + 2);
  expect(overrun[frames * stride]).toBe(16);
  expect(overrun[(frames + 1) * stride]).toBe(16);
  Object.assign(asset, { kind: "video" });
  clip.sourceOut = frames / source.fps;
  expect(key(false)).toBe(key(true));
});

it("keeps a transparent graphic through a fractional join both within and between rendered sections", async () => {
  const { asset, clip, render, timeline } = fixture(30);
  const split = 10.254 / fps;
  Object.assign(asset, { kind: "graphic", path: "held-join.mov", duration: 2, hasAlpha: true, previewClock: undefined,
    graphic: { source: "card.html", holds: [{ start: 0, end: 2 }] } });
  // The outgoing piece leaves a fraction of a frame in the next section.
  // Its last picture and the replacement are both visible over black.
  Object.assign(clip, { timelineIn: 0, sourceIn: .5, sourceOut: .5 + split });
  timeline.tracks[0]!.clips.push(makeMediaClip(asset.id, 1, 1 + 23 / fps - split, split));
  await ff("-f", "lavfi", "-i", `color=white@0.65:s=${width}x${height}:r=30:d=2,format=yuva444p`,
    "-c:v", "prores_ks", "-profile:v", "4444", path.join(dir, asset.path));
  const whole = await render(0, 25);
  const stride = width * height * 1.5;
  expect(whole[0]).toBeGreaterThan(100);
  expect(whole[0]).toBeLessThan(200);
  for (let i = 0; i < 23; i++) expect(whole[i * stride], `frame ${i}`).toBe(whole[0]);
  expect(whole[23 * stride]).toBe(16);
  const separate = Buffer.concat([await render(0, 10), await render(10, 25)]);
  expect(separate.equals(whole)).toBe(true);
});

it("preserves a graphic's transparent tail and never shows the next frame beyond a trim", async () => {
  const { asset, clip, render } = fixture(5);
  Object.assign(asset, { kind: "graphic", hasAlpha: true, path: "tail.mov", duration: 2 });
  Object.assign(clip, { timelineIn: 0, sourceIn: .15, sourceOut: 2, speed: .8 });
  await ff("-f", "lavfi", "-i", `color=white:s=${width}x${height}:r=5:d=2,format=yuva444p,geq=lum=200:cb=128:cr=128:a=255*lt(N\\,8)`,
    "-c:v", "prores_ks", "-profile:v", "4444", path.join(dir, asset.path));
  const frame = width * height * 1.5;
  const whole = await render(0, 75);
  expect(whole[51 * frame]).toBeGreaterThan(150);
  expect(whole[60 * frame]).toBe(whole[74 * frame]);
  expect((await render(60, 75)).equals(whole.subarray(60 * frame))).toBe(true);
  clip.sourceOut = 1.59;
  const last = Math.ceil(((clip.sourceOut - clip.sourceIn) / clip.speed - .001) * fps) - 1;
  const tail = await render(last, last + 2);
  expect(tail[0]).toBeGreaterThan(150);
  expect(tail[frame]).toBe(whole[74 * frame]);
});

it("never leaks the next scene frame past sourceOut on off-grid 23.976fps B-roll across section boundaries", async () => {
  const rate = 24000 / 1001;
  const project = createProject("BrollCut", { width, height, fps: 29.970035857375514 });
  const asset = {
    id: "broll", name: "Broll", kind: "video" as const, path: "broll-23976.mp4", hash: "broll",
    width, height, fps: rate, duration: 14.014, hasAlpha: false, hasAudio: false,
    previewClock: { frameRate: "24000/1001", startPts: 0, videoStart: 0 },
  };
  project.media.push(asset);
  const timeline = emptyTimeline(project.id);
  // Scene A = luma 180 for frames 0..320 (0..13.347s), Scene B = luma 60 from frame 321 (13.388375s) onward.
  await ff(
    "-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=24000/1001:d=14.014,geq=lum='if(lt(N,321),180,60)':cb=128:cr=128`,
    "-c:v", "libx264", "-qp", "0", "-bf", "0", path.join(dir, asset.path),
  );
  // Placed at a fractional frame (like an agent B-roll insert after earlier cuts), trimmed right before frame 321.
  const timelineIn = 889.0314;
  const sourceOut = 13.388;
  const clip = makeMediaClip(asset.id, 0, sourceOut, timelineIn);
  timeline.tracks[0]!.clips = [clip];
  const projFps = project.settings.fps;
  // Section starting mid-clip at frame 27000 (~900.8998s), spanning the clip exit at 902.4194s.
  const startFrame = 27000, endFrame = 27055;
  const renderSection = async (withClock: boolean, patch?: Partial<typeof clip>) => {
    if (!withClock) delete (asset as Partial<typeof asset>).previewClock;
    else asset.previewClock = { frameRate: "24000/1001", startPts: 0, videoStart: 0 };
    Object.assign(clip, { speed: 1, videoFadeOut: 0, transform: undefined, ...patch });
    const plan = await nativePlan(project, timeline, {
      start: startFrame / projFps, count: endFrame - startFrame, mediaRoot: dir, width, height, format: "bgra",
    });
    expect(plan).toBeDefined();
    const frames = plan!.frames.flatMap(group => group.map(layer => layer.seek
      ? Math.ceil(layer.time * rate - 1e-7) + layer.step! : Math.round(layer.time * rate)));
    expect(frames).toHaveLength(46);
    if (withClock) expect(Math.max(...frames)).toBe(320);
    else expect(plan!.frames[45]![0]!.sourceOut).toBe(sourceOut);
    const graph = await buildFilterGraph(project, timeline, { start: startFrame / projFps, end: endFrame / projFps }, {
      mediaRoot: dir, width, height, pictureOnly: true,
    });
    try {
      const pixels = await ff(...graph.args, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
      expect(pixels.length).toBe((endFrame - startFrame) * width * height * 1.5);
      return Array.from({ length: endFrame - startFrame }, (_, i) => pixels[i * width * height * 1.5]!);
    } finally { await graph.cleanup(); }
  };
  // 1. Plain off-grid video with verified previewClock: every active frame must be Scene A (~180), then black canvas (~16); NEVER Scene B (~60).
  const lumas = await renderSection(true);
  expect(lumas.slice(0, 46).every(l => l > 150)).toBe(true);
  expect(lumas.slice(46).every(l => l < 30)).toBe(true);
  // 2. Cropped & slightly retimed B-roll with verified previewClock: still never leaks Scene B.
  const cropped = await renderSection(true, { transform: { x: 0, y: 0, scale: 1.06, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0.05 } });
  expect(cropped.slice(0, 46).every(l => l > 150)).toBe(true);
  expect(cropped.slice(46).every(l => l < 30)).toBe(true);
  // 3. Fallback without previewClock: trim=end still prevents reading frame 321 past sourceOut.
  const unclocked = await renderSection(false);
  expect(unclocked.slice(0, 46).every(l => l > 150)).toBe(true);
  expect(unclocked.slice(46).every(l => l < 30)).toBe(true);
  // 4. Segment cache key changes from legacy placement for off-grid video now using sectionPictureClock.
  asset.previewClock = { frameRate: "24000/1001", startPts: 0, videoStart: 0 };
  Object.assign(clip, { speed: 1, videoFadeOut: 0, transform: undefined });
  const key = (previousMix?: 5) => segmentKey(project, timeline, { start: startFrame / projFps, end: endFrame / projFps },
    { quality: "preview", pictureOnly: true, previousMix });
  expect(key()).not.toBe(key(5));
});

it("never leaks the frame before sourceIn when a clip starts right on a scene cut", async () => {
  const rate = 24000 / 1001;
  const project = createProject("BrollStart", { width, height, fps: 29.970035857375514 });
  const asset = {
    id: "broll-in", name: "BrollIn", kind: "video" as const, path: "broll-start.mp4", hash: "broll-in",
    width, height, fps: rate, duration: 4, hasAlpha: false, hasAudio: false,
    previewClock: { frameRate: "24000/1001", startPts: 0, videoStart: 0 },
  };
  project.media.push(asset);
  const timeline = emptyTimeline(project.id);
  // Scene A = luma 60 for frames 0..47, Scene B = luma 180 from frame 48 (2.002s) onward.
  await ff(
    "-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=24000/1001:d=4,geq=lum='if(lt(N,48),60,180)':cb=128:cr=128`,
    "-c:v", "libx264", "-qp", "0", "-bf", "0", path.join(dir, asset.path),
  );
  const clip = makeMediaClip(asset.id, 48 / rate, 3.5, 10.001);
  timeline.tracks[0]!.clips = [clip];
  const projFps = project.settings.fps;
  const startFrame = 295, endFrame = 315;
  const plan = await nativePlan(project, timeline, {
    start: startFrame / projFps, count: endFrame - startFrame, mediaRoot: dir, width, height, format: "bgra",
  });
  expect(plan).toBeDefined();
  expect(Math.min(...plan!.frames.flatMap(group => group.map(layer => Math.round(layer.time * rate))))).toBe(48);
  const graph = await buildFilterGraph(project, timeline, { start: startFrame / projFps, end: endFrame / projFps }, {
    mediaRoot: dir, width, height, pictureOnly: true,
  });
  try {
    const pixels = await ff(...graph.args, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
    const lumas = Array.from({ length: endFrame - startFrame }, (_, i) => pixels[i * width * height * 1.5]!);
    // Every visible frame is either black canvas (< 30) before clip start or Scene B (> 150); NEVER Scene A (~60).
    expect(lumas.every(l => l < 30 || l > 150)).toBe(true);
    expect(lumas.some(l => l > 150)).toBe(true);
  } finally { await graph.cleanup(); }
});
