import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it as vitestIt } from "vitest";
import { partedIt } from "../../../test/parts";
import { clipEnd, createProject, emptyTimeline, makeMediaClip, sourceOffsetAt, Transform, type MediaAsset, type MediaClip } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { screenFrames } from "./inspection.js";
import { nativePlan } from "./nativePlan.js";
import { parseRate, probeMedia, probeToAssetFields } from "./probe.js";
import { makeProxy } from "./proxy.js";
import { segmentKey } from "./segmentKey.js";

/** A full run spreads this file's tests over pictureClock.part*.test.ts. */
const it = partedIt(vitestIt);

let dir: string;
const fps = 29.970052;
const width = 64, height = 36;
/** These small files stand in for HD recordings. Without a label players read files of their size as BT.601. */
const hd = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709";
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
  const input = ["-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=${rate}:d=9,${hd}`];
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
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-bf", "0", copy);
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
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-bf", "0", path.join(dir, asset.path));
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

it("retires only sections where a clip could run out of pictures before its last frame", () => {
  const { project, timeline, asset } = fixture(30, 30);
  asset.path = "camera.mp4";
  project.media.push({ id: "photo", name: "Photo", kind: "image", path: "photo.png", hash: "photo" });
  const track = timeline.tracks[0]!;
  /** Which sections of three seconds get another name when one clip gives way to the next at frame `cut`. */
  const changed = (first: Partial<MediaClip>, cut = 135.35, next = cut, assembled = false) => {
    const clip = makeMediaClip(asset.id, 1, 30, 0, first);
    clip.sourceOut = clip.sourceIn + (clip.freezeFrame ? cut / 30 : sourceOffsetAt(clip, cut / 30));
    track.clips = [clip, makeMediaClip(asset.id, 20, 20 + (270 - next) / 30, next / 30)];
    return (assembled ? [[0, 9]] : [[0, 3], [3, 6], [6, 9]]).map(([start, end]) => {
      const key = (previousHeldEnd: boolean) => segmentKey(project, timeline, { start: start!, end: end! },
        { quality: "preview", pictureOnly: true, previousHeldEnd, assembled });
      return key(true) !== key(false);
    });
  };
  const none = [false, false, false], cut = [false, true, false];
  // Ordinary steady footage keeps every section, wherever its cuts fall, and reframed too.
  expect(changed({})).toEqual(none);
  const reframed = { sourceIn: 1.017, transform: Transform.parse({ scale: 1.02 }) };
  expect(changed(reframed)).toEqual(none);
  const colour = { effects: [{ type: "saturation", params: { value: 1.2 }, enabled: true }] };
  expect(changed(colour)).toEqual(none);
  // A section can start so near a cut that its first clip has no picture left that begins before its end.
  const zoom = { sourceIn: 1.017, keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 6, transform: { scale: 1.2 }, ease: "linear" as const }] };
  expect(changed(zoom)).toEqual(none);
  expect(changed(zoom, 180.35)).toEqual([false, false, true]);
  expect(changed({ ...zoom, sourceIn: 1 }, 180.35)).toEqual(none);
  expect(changed({ sourceIn: 1.017 }, 180.35)).toEqual(none);
  // One that only begins at the end of a section still opens with the picture after its start.
  expect(changed({ ...zoom, speed: 0.3, sourceIn: 1.04, timelineIn: 89 / 30 }, 46.35, 135.35)).toEqual(none);
  // Nor do the pictures of a coloured take run out that is read from between two of them. They are counted from its start.
  expect(changed({ ...colour, sourceIn: 1.017 })).toEqual(none);
  const ramp = { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 4.5, speed: 2, ease: "linear" as const }] };
  for (const first of [ramp, { freezeFrame: true }, { mediaId: "photo" }]) {
    expect(changed(first)).toEqual(cut);
    expect(changed(first, 135)).toEqual(none);
    // A whole export is named before it is divided into sections.
    expect(changed(first, 135.35, 135.35, true)).toEqual([true]);
  }
  // Read from between two pictures, a ramp or a slowed clip played backwards could show the picture after its end.
  const back = { reverse: true, sourceIn: 1.017 };
  for (const first of [{ ...ramp, sourceIn: 1.017 }, { ...back, speed: 0.4 }]) expect(changed(first, 135)).toEqual([true, true, false]);
  // At its own speed one couldn't on whole frames, where the pictures it reads are as many as its frames. Its first section
  // could be drawn in one pass with its end, and was then read from there.
  expect(changed(back)).toEqual([true, true, false]);
  expect(changed(back, 135)).toEqual(none);
  // A photo alone over a gap is drawn for whole frames, as before.
  expect(changed({ mediaId: "photo" }, 135.35, 140)).toEqual(none);
  // The same goes for a moving graphic. One of Scarlet's own holds its last picture itself, until it is moved, faded or coloured.
  Object.assign(asset, { kind: "graphic", path: "title.mov", duration: 60 });
  expect(changed({})).toEqual(none);
  expect(changed({ sourceIn: 1.017 })).toEqual(cut);
  expect(changed(back)).toEqual([true, true, false]);
  const { previewClock } = asset;
  Object.assign(asset, { graphic: { source: "title.html" }, previewClock: undefined });
  expect(changed({ sourceIn: 1.017 })).toEqual(none);
  expect(changed({ ...zoom, sourceIn: 1 })).toEqual(cut);
  expect(changed({ ...zoom, sourceIn: 1 }, 135)).toEqual(none);
  Object.assign(asset, { kind: "video", path: "camera.mp4", graphic: undefined, previewClock });
  // The pictures of a recording at an unsteady rate can't be counted. Read from between two of them, a clip can be one
  // short on whole frames too, as the last section is here once the cut before it falls between two frames.
  Object.assign(asset, { previewClock: undefined });
  expect(changed({}, 135)).toEqual(none);
  expect(changed({ sourceIn: 1.017 }, 135)).toEqual([true, true, false]);
  expect(changed({})).toEqual([false, true, true]);
  // One of them can be missing as well, which is more than a reframed clip was held for.
  expect(changed(reframed, 135)).toEqual([true, true, false]);
  track.hidden = true;
  expect(changed({})).toEqual(none);
});

it("retires a preview section that was only wrong in the pass it was drawn in", () => {
  const { project, timeline, asset } = fixture(30, 30);
  asset.path = "camera.mp4";
  project.media.push({ id: "photo", name: "Photo", kind: "image", path: "photo.png", hash: "photo" });
  /** Which sections of three seconds get another name when a clip runs from one frame to another. */
  const changed = (quality: "preview" | "delivery", from: number, to: number, first: Partial<MediaClip> & { card?: boolean }, starts = [0, 3, 6]) => {
    const { card, sourceIn = 1 + 0.35 / 30, ...change } = first;
    const clip = card ? { id: "card", kind: "color" as const, timelineIn: from / 30, timelineOut: to / 30, color: "#d6d6d6", opacity: 1, enabled: true }
      : makeMediaClip(asset.id, sourceIn, sourceIn + (to - from) / 30, from / 30, change);
    timeline.tracks[0]!.clips = [clip, makeMediaClip(asset.id, 5, 5 + (1500 - to) / 30, to / 30)];
    return starts.map(start => {
      const key = (previousHeldEnd: boolean) => segmentKey(project, timeline, { start, end: start + 3 }, { quality, pictureOnly: true, previousHeldEnd });
      return key(true) !== key(false);
    });
  };
  // Begun before the clip, a pass over both sections left frame 135 empty. One begun at the second section drew it, as
  // an export does, which draws them one by one. Read from between two pictures, a coloured take's are counted now.
  const colour = { sourceIn: 1, effects: [{ type: "saturation", params: { value: 1.2 }, enabled: true }] };
  expect(changed("preview", 45.35, 135.35, colour)).toEqual([false, true, false]);
  expect(changed("delivery", 45.35, 135.35, colour)).toEqual([false, false, false]);
  for (const [to, still] of [[135.6, { mediaId: "photo" }], [135.6, { freezeFrame: true }], [135.3, { card: true }]] as const) {
    expect(changed("preview", 45.3, to, still)).toEqual([false, true, false]);
    expect(changed("delivery", 45.3, to, still)).toEqual([false, false, false]);
  }
  // No pass is over 40 seconds.
  expect(changed("preview", 45.35, 1110.35, colour, [36])).toEqual([true]);
  expect(changed("preview", 45.35, 1200.35, colour, [39])).toEqual([false]);
  // A clip played backwards is read from where the pass ends, and there it opened with the picture after its end.
  const back = { reverse: true };
  expect(changed("preview", 45, 135.35, { ...back, sourceIn: 10 - 90.35 / 30 })).toEqual([true, true, false]);
  expect(changed("delivery", 45, 135.35, { ...back, sourceIn: 10 - 90.35 / 30 })).toEqual([false, true, false]);
  expect(changed("preview", 45.35, 200.35, back)).toEqual([true, false, true]);
  // Nothing was wrong with one on whole frames, or with untouched footage, however it was drawn.
  for (const [from, to, change] of [[45, 135, colour], [45, 135, { mediaId: "photo" }], [45.35, 135.6, {}]] as const) {
    expect(changed("preview", from, to, { ...change, sourceIn: 1 })).toEqual([false, false, false]);
  }
  // Nor with the middle of a clip from a file that starts late, which had a picture to spare there.
  asset.previewClock.videoStart = 0.013;
  expect(changed("preview", 45.35, 200.35, {})).toEqual([true, false, true]);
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
  // Both say where their colours are sampled, as H.264 always does: from 9.1, FFmpeg converts a picture by that.
  await ff("-f", "lavfi", "-i", `testsrc2=s=${width}x${height}:r=30000/1001:d=9`, "-c:v", "ffv1", "-chroma_sample_location", "left", source);
  await ff("-i", source, "-vf", "settb=1/16000,setpts=max(0\\,PTS-8)", "-fps_mode", "passthrough",
    "-enc_time_base", "1:16000", "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-bf", "0", proxy);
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
  await ff("-f", "lavfi", "-i", "nullsrc=s=256x144:r=30000/1001:d=3,geq=lum='40+mod(43*N,160)':cb=105:cr=122," + hd,
    "-c:v", "ffv1", source);
  await ff("-i", source, "-vf", "scale=128:72", "-fps_mode", "passthrough", "-enc_time_base", "1:1000",
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-bf", "0", copy);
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
      // starts at the one on screen at 1.01 s and advances each tick.
      expect(Math.abs(pixels[i * stride + 4 * width + 4]! - luma(23)), `screen at frame ${i}`).toBeLessThanOrEqual(3);
      expect(Math.abs(pixels[i * stride + 25 * width + 44]! - luma(30 + i)), `inset at frame ${i}`).toBeLessThanOrEqual(3);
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
      "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", path.join(dir, asset.path));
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
  await ff("-f", "lavfi", "-i", `color=white:s=${width}x${height}:r=30000/1001,format=yuva444p,geq=lum='60+mod(N,150)':cb=128:cr=128:a=255,${hd}`,
    "-frames:v", String(frames), "-vf", `settb=1/913367,setpts=round(N*913367/${rate})`,
    "-fps_mode", "passthrough", "-enc_time_base", "1:913367", "-video_track_timescale", "913367",
    "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", file);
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
    "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", path.join(dir, asset.path));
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
    "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", path.join(dir, asset.path));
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
    "-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=24000/1001:d=14.014,geq=lum='if(lt(N,321),180,60)':cb=128:cr=128,${hd}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-bf", "0", path.join(dir, asset.path),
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

it.each([
  { look: "plain", late: 7 },
  { look: "zoomed", late: 7, change: { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 0.98, transform: { scale: 1.1 }, ease: "linear" as const }] } },
  { look: "reversed", late: 0, change: { reverse: true } },
  { look: "slowed", late: 0, change: { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 1.2, speed: 0.4, ease: "linear" as const }] } },
  { look: "coloured", late: 0, change: { effects: [{ type: "saturation", params: { value: 1.2 }, enabled: true }] }, counted: true },
  // A transparent animation is cut the same way. One in a WebM with sound starts late too.
  { look: "transparent", late: 7, kind: "graphic" as const },
  { look: "reversed transparent", late: 0, kind: "graphic" as const, change: { reverse: true } },
])("never shows the scene after the stretch a $look clip takes from between two pictures ($late ms late)", async ({ look, late, kind = "video", change, counted = false }) => {
  const { project, timeline, asset, clip, render } = fixture(30, 30);
  asset.path = `scenes-${look}.mkv`;
  const file = path.join(dir, asset.path);
  // The next scene starts with picture 45, at 1.5 s and what the file begins late. Scarlet's scene reader says 1.5.
  await ff("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=30:d=4,geq=lum='if(lt(N,45),180,60)':cb=128:cr=128`,
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=4", "-vf", `settb=1/1000,setpts=PTS+${late}`, "-fps_mode", "passthrough",
    "-enc_time_base", "1:1000", "-c:v", "ffv1", "-c:a", "pcm_s16le", file);
  const probe = await probeMedia(file);
  Object.assign(asset, probeToAssetFields(probe), { kind, previewClock: probe.previewClock });
  expect(asset.previewClock.videoStart).toBeCloseTo(late / 1000, 6);
  // Counted from the first picture it reads, its length reaches picture 45.
  Object.assign(clip, { sourceIn: 0.52, sourceOut: 1.5, timelineIn: 10 / 30, ...change });
  const end = Math.ceil((clipEnd(clip) - 0.001) * 30);
  // The last section starts so near the clip's end that no picture of the file begins in what is left of it.
  for (const start of [0, 20, end - 1]) {
    const pixels = await render(start, 60);
    const seen = Array.from({ length: 60 - start }, (_, i) => pixels[i * width * height * 1.5]!).map(l => l > 150 ? "a" : l > 40 ? "B" : ".").join("");
    expect(seen).toBe((".".repeat(10) + "a".repeat(end - 10) + ".".repeat(60 - end)).slice(start));
    const key = (previousHeldEnd: boolean) => segmentKey(project, timeline, { start: start / 30, end: 2 }, { quality: "preview", pictureOnly: true, previousHeldEnd });
    expect(key(true) === key(false)).toBe(counted);
  }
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
    "-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=24000/1001:d=4,geq=lum='if(lt(N,48),60,180)':cb=128:cr=128,${hd}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-bf", "0", path.join(dir, asset.path),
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

/** Every picture carries its number: sixteens on the left half, ones on the right. */
const numbered = (seconds: number, pictures = "", rate = "30") => ["-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=${rate}:d=${seconds}`, "-vf",
  `${pictures}geq=lum='40+12*if(lt(X,W/2),floor(mod(N,240)/16),mod(N,16))':cb=128:cr=128`, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p"];
/** The number on every picture drawn, and -1 where nothing covers the canvas. */
const numbers = (pixels: Buffer) => Array.from({ length: pixels.length / (width * height * 1.5) }, (_, i) => {
  const at = (x: number) => Math.round((pixels[i * width * height * 1.5 + 18 * width + x]! - 40) / 12);
  return at(8) < 0 ? -1 : 16 * at(8) + at(56);
});
/** A project with one recording, as its import saves it, and one clip of it. The project can take the recording's rate. */
async function recordedAt(projectFps: number | undefined, name: string, ...encode: string[]) {
  const file = path.join(dir, name);
  await ff(...encode, "-y", file);
  const probe = await probeMedia(file), { size, mtimeMs, ctimeMs } = await fs.stat(file), made = fixture(30, projectFps ?? probe.fps);
  Object.assign(made.asset, probeToAssetFields(probe), { path: name, previewClock: probe.previewClock, fingerprintStamp: { size, mtimeMs, ctimeMs } });
  return { ...made, file, seen: async (...args: Parameters<typeof made.render>) => numbers(await made.render(...args)) };
}
const recorded = (name: string, ...encode: string[]) => recordedAt(30, name, ...encode);
const zoom = { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 2, transform: { scale: 1.2 }, ease: "linear" as const }] };
/** Pictures stored out of order, as in most recordings. A lossless one has none. */
const x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-qp", "1", "-bf", "2", "-b_strategy", "0"];

/** A recording whose picture comes some milliseconds after its sound, as FFmpeg's own Matroska files and many cameras' do. */
const afterSound = (late: number, sound: string) => ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=1.6", ...numbered(1.5, `settb=1/1000,setpts=PTS+${late},`), "-enc_time_base:v", "1:1000", "-c:a", sound, ...x264];
it.each([["mp4", 21, "aac"], ["mkv", 21, "flac"], ["mp4", 50, "aac"]] as const)("plays no picture from past the cut of an opening take, in an .%s file whose picture comes %i ms after its sound", async (type, late, sound) => {
  const { asset, clip, seen } = await recorded(`after-sound-${late}.${type}`, ...afterSound(late, sound)), wrong: string[] = [];
  expect(asset.previewClock.videoStart).toBeCloseTo(late / 1000, 3);
  // Cut on a picture, whose time Scarlet gives in whole milliseconds, and between two.
  for (const [look, change] of Object.entries({ "as it is": {}, zoomed: zoom, "at half speed": { speed: 0.5 }, backwards: { reverse: true } })) for (const cut of [12, 13, 14, 14.5]) {
    Object.assign(clip, { sourceIn: 0, sourceOut: Math.round(late + cut * 1000 / 30) / 1000, timelineIn: 0, speed: 1, keyframes: undefined, reverse: false, ...change });
    const all = await seen(0, Math.ceil((clipEnd(clip) - 0.001) * 30 - 1e-6)), last = look === "backwards" ? all[0] : all.at(-1);
    if (last !== Math.ceil(cut) - 1 || all.includes(-1)) wrong.push(`${look}, cut at picture ${cut}: ${all.join(" ")}`);
  }
  expect(wrong).toEqual([]);
});

it("shows such a take up to its cut where a picture lasts longer than a frame", async () => {
  const { clip, seen } = await recordedAt(60, "after-sound-60.mp4", ...afterSound(21, "aac")), wrong: string[] = [];
  for (const speed of [1, 0.5]) for (const frames of [24, 25, 26, 27]) {
    Object.assign(clip, { sourceIn: 0, sourceOut: frames * speed / 60, timelineIn: 0, speed });
    const all = await seen(0, frames);
    if (all.at(-1) !== Math.ceil((frames * speed / 60 - 0.021) * 30) - 1) wrong.push(`${frames} frames at speed ${speed}: ${all.join(" ")}`);
  }
  expect(wrong).toEqual([]);
});

// A screen recorder writes nothing while the screen stands still, here from 1 to 6 s, and a key picture once it moves.
// With pictures stored out of order, that one is stored as if it came right after the pause began.
const paused = [...numbered(8, "select='not(between(t,1.001,5.999))',"), "-force_key_frames", "6", ...x264];
const shown = (t: number) => t < 6 - 1e-6 ? Math.min(30, Math.floor(t * 30 + 1e-6)) : 31 + Math.floor((t - 6) * 30 + 1e-6);
/** The frames that show another picture than the one on screen `at` that time of the clip. A picture can come a frame
 * early or late where its own time falls between two frames. */
const wrong = (seen: number[], start: number, at: (t: number) => number) => seen.flatMap((n, i) => {
  const near = [-1, 0, 1].map(d => shown(at((start + i + d) / 30)));
  return n >= Math.min(...near) && n <= Math.max(...near) ? [] : [`frame ${start + i}: ${n} for ${near[1]}`];
});

it.each([
  { look: "a clip inside it", from: 2, to: 4, at: (t: number) => 2 + t },
  { look: "a clip that ends in it", from: 0, to: 3, at: (t: number) => t },
  { look: "a clip that begins in it", from: 4.5, to: 7, at: (t: number) => 4.5 + t },
  { look: "a clip twice as fast", from: 2, to: 7, change: { speed: 2 }, at: (t: number) => 2 + 2 * t },
  { look: "a slowed clip", from: 5.5, to: 6.5, change: { speed: 0.5 }, at: (t: number) => 5.5 + t / 2 },
  { look: "a clip played backwards", from: 4.5, to: 6.5, change: { reverse: true }, at: (t: number) => 6.5 - 1 / 30 - t },
  { look: "a clip that changes speed", from: 5, to: 7.25, change: { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" as const }, { time: 1.5, speed: 2, ease: "linear" as const }] }, at: (t: number) => 5 + t + t * t / 3 },
  { look: "a zoomed clip", from: 4.5, to: 6.5, change: zoom, at: (t: number) => 4.5 + t },
  { look: "a held frame", from: 4, to: 6, change: { freezeFrame: true }, at: () => 4 },
])("holds the picture on screen while a recording stands still, in $look", async ({ from, to, change, at }) => {
  const { clip, seen } = await recorded("still.mp4", ...paused);
  Object.assign(clip, { sourceIn: from, sourceOut: to, timelineIn: 0, ...change });
  const frames = Math.round(clipEnd(clip) * 30);
  for (const start of [0, 17]) expect(wrong(await seen(start, frames), start, at)).toEqual([]);
  expect(await seen(17, 18, undefined, true)).toEqual([shown(at(17 / 30))]);
});

it("moves evenly from a cut half way between two frames, in a recording that stands still elsewhere", async () => {
  const { clip, seen } = await recorded("still.mp4", ...paused);
  for (const [change, step, at] of [[{}, 1, t => 6.2 + t], [zoom, 1, t => 6.2 + t], [{ speed: 2 }, 2, t => 6.2 + 2 * t], [{ reverse: true }, -1, t => 7.8 - 1 / 30 - t]] as [Partial<MediaClip>, number, (t: number) => number][]) {
    Object.assign(clip, { sourceIn: 6.2, sourceOut: 7.8, timelineIn: 0.05, speed: 1, keyframes: undefined, reverse: false, ...change });
    const [first, second, ...all] = await seen(0, Math.ceil(clipEnd(clip) * 30 - 1e-6));
    expect([first, second]).toEqual([-1, -1]);
    // Its first or its last picture can stay for a frame more.
    const steps = all.slice(1).map((n, i) => n - all[i]!).slice(1, -1);
    expect(steps, JSON.stringify(change)).toEqual(steps.map(() => step));
    expect(wrong(all, 2, t => at(t - 0.05))).toEqual([]);
  }
  // Every other picture of one twice as fast comes half way as well, at a time that Matroska rounds up or down.
  const fast = await recorded("fast.mkv", ...numbered(8, "fps=60,select='not(between(t,1.001,5.999))',"), "-force_key_frames", "6", ...x264);
  Object.assign(fast.clip, { sourceIn: 5.5, sourceOut: 7.8, timelineIn: 0 });
  expect(await fast.seen(0, 69)).toEqual(Array.from({ length: 69 }, (_, i) => i < 15 ? 60 : 61 + 2 * (i - 15)));
});

it.each([
  // Matroska has its recorder's word for the rate, pauses or not.
  ["that promises every picture", "still.mkv", paused, undefined],
  ["from Windows, that does too", "still.wmv", [...numbered(8, "select='not(between(t,1.001,5.999))',"), "-force_key_frames", "6", "-c:v", "wmv2", "-q:v", "2", "-g", "60"], undefined],
  ["that leaves pictures empty", "still.avi", [...numbered(8, "select='not(between(t,1.001,5.999))',"), "-force_key_frames", "6", "-c:v", "mpeg4", "-q:v", "2", "-g", "60"], undefined],
  // It gives no time to the pictures that are stored out of order.
  ["that says no time for some pictures", "still-order.avi", [...numbered(8, "select='not(between(t,1.001,5.999))',"), "-force_key_frames", "6", "-c:v", "mpeg4", "-q:v", "2", "-bf", "2", "-g", "60"], undefined],
  // A browser gives no rate. An import from before that was noticed saved a clock of a thousand pictures a second.
  ["from a browser", "still.webm", [...numbered(8, "settb=1/1000,setpts='PTS+mod(N*7,17)',select='not(between(t,1.02,5.99))',"), "-enc_time_base", "1:1000",
    "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-crf", "4", "-b:v", "4M", "-g", "60"], { fps: 1000, previewClock: { frameRate: "0/0", startPts: 0, videoStart: 0 } }],
] as const)("holds the picture on screen in a recording %s, and in its preview copy", async (_, name, encode, saved) => {
  const { project, timeline, clip, asset, file, seen } = await recorded(name, ...encode);
  if (saved) {
    // The muxer here always writes a rate. Make room of the element that holds it.
    const data = await fs.readFile(file), rate = data.indexOf("23e383", "hex"), length = data[rate + 3]! & 0x7f;
    data.fill(0, rate + 2, rate + 4 + length).set([0xec, 0x80 | (length + 2)], rate);
    await fs.writeFile(file, data);
    const probe = await probeMedia(file), { size, mtimeMs, ctimeMs } = await fs.stat(file);
    expect(probe.fps).toBe(1000);
    Object.assign(asset, saved, { fingerprintStamp: { size, mtimeMs, ctimeMs } });
  } else expect(asset).toMatchObject({ fps: 30, previewClock: { frameRate: "30/1" } });
  const copy = path.join(dir, `${name}-copy.mp4`), cut = path.join(dir, `${name}-cut.mp4`);
  await makeProxy(file, copy, { height });
  // A copy made before used to stop where a still part began.
  await ff("-i", copy, "-t", "1.02", "-c", "copy", "-y", cut);
  for (const proxy of [undefined, { file: copy, start: 0 }, { file: cut, start: 0 }]) {
    if (proxy?.file === cut && saved) continue; // The engine makes these again.
    for (const [from, to, change] of [[2, 4, {}], [4, 5, { freezeFrame: true }], [0.95, 2, {}], [4.5, 7, zoom], [5, 7, { speed: 2 }]] as const) {
      Object.assign(clip, { sourceIn: from, sourceOut: to, timelineIn: 0, speed: 1, keyframes: undefined, freezeFrame: false }, change);
      const frames = Math.round(clipEnd(clip) * 30), speed = clip.freezeFrame ? 0 : clip.speed;
      expect(wrong(await seen(0, frames, proxy), 0, t => from + t * speed), `${path.basename(proxy?.file ?? file)} from ${from} s`).toEqual([]);
    }
  }
  // A file that was downloaded has no stamp on its record.
  Object.assign(asset, { fingerprintStamp: undefined });
  Object.assign(clip, { sourceIn: 2, sourceOut: 4, timelineIn: 0, speed: 1 });
  expect(wrong(await seen(0, 60), 0, t => 2 + t)).toEqual([]);
  // Its copy tells where it stands still, so the original stays closed.
  const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true, pictureSource: async () => ({ file: copy, start: 0 }) });
  await graph.cleanup();
  expect(graph.inputs).toEqual([copy]);
});

it("keeps every picture of a recording whose still parts brought down the rate that its file gives", async () => {
  // Matroska takes the average of a movie that is copied into it.
  const movie = path.join(dir, "average.mp4");
  await ff(...paused, "-y", movie);
  const { clip, asset, file, seen } = await recorded("average.mkv", "-i", movie, "-c", "copy");
  expect(asset).toMatchObject({ fps: 11.375, previewClock: { frameRate: "91/8" } });
  const copy = path.join(dir, "average-copy.mp4"), part = path.join(dir, "average-part.mp4");
  await makeProxy(file, copy, { height });
  await makeProxy(file, part, { height, range: { start: 4, end: 8 } });
  for (const proxy of [undefined, { file: copy, start: 0 }, { file: part, start: 4 }]) {
    for (const [from, to] of [[4.5, 7], [6.2, 7.8]] as const) {
      Object.assign(clip, { sourceIn: from, sourceOut: to, timelineIn: 0 });
      const all = await seen(0, Math.round((to - from) * 30), proxy), what = `${path.basename(proxy?.file ?? file)} from ${from} s`;
      expect(wrong(all, 0, t => from + t), what).toEqual([]);
      expect(new Set(all).size, what).toBe(shown(to - 0.01) - shown(from) + 1);
    }
  }
});

it("reads footage that is never still as it always has", async () => {
  const plain = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "30"], source = (rate: number) => ["-f", "lavfi", "-i", `color=gray:s=${width}x${height}:r=${rate}:d=8`];
  /** All of a graph that says when a picture shows. Before FFmpeg 7 a layer waits beside the picture until its time, rather than being
   * switched on. FFmpeg 7 itself is told once more when a held picture comes (`timedHolds`). */
  const timing = (graph: string) => graph.replace(/,setpts='if\(N,PREV_OUTPTS[^']*'/g, "").replace(/x='if\((gte\(t,[^()]*\)\*lt\(t,[^()]*\)),(.*?),W\)':(y='[^']*':eof_action=pass)/g, "x='$2':$3:enable='$1'")
    .match(/\b(settb|setpts|trim|tpad|fps|loop|reverse|overlay)\b(=('[^']*'|[^',;[\]])*)?/g);
  /** What it reads. That a recording may change its size on the way says nothing of the time, nor which kinds of file FFmpeg may open. */
  const reads = (args: string[]) => args.slice(0, args.findIndex(arg => arg.includes("filter_complex")))
    .filter((arg, i, all) => arg !== "-reinit_filter:v" && all[i - 1] !== "-reinit_filter:v").map(arg => path.basename(arg).replace("jpeg_mpf,", ""));
  // The hash of what each edit of a file reads and when its pictures show, and that of the names its sections had, which
  // the version before gave. It read these the same, but for a hair that puts a picture half way between two frames on the
  // later one, and a quarter of a picture later in a Matroska file, which rounds their times. Paused in a clip played
  // backwards, it took the picture before the one on screen.
  for (const [name, encode, ...expected] of [
    ["steady.mp4", [...source(30), ...plain], "f949a5ed4ef49a5674c7a3b558026285bc394ba5f84e876a6ab9bd6f6ce656ca", "a49d98e3f542011bbb6325ad38c6d47b667ebfbb26a7cda14dda64812227d954"],
    ["steady.mov", [...source(60), ...plain], "44415bf8cda78dd68a4d3435aaa702d86a7c7247fefe9a76bd5aa89d2173fb81", "b36ae6581e882bb843d72f9dabeb4d106fe29ac5d1278bc4ec5f992f5e632748"],
    ["steady.mkv", [...source(30), ...plain], "667b7c4516c388d8fa48fbe940e76153fd3d08eb695d5f3d5d3b4d9fd953c9af", "a49d98e3f542011bbb6325ad38c6d47b667ebfbb26a7cda14dda64812227d954"],
    // A phone's pictures come a little early and late.
    ["phone.mp4", [...source(30), "-vf", "settb=1/600,setpts='round(N*600/29.98)+mod(N*7,3)'", "-fps_mode", "passthrough", "-enc_time_base", "1:600", "-video_track_timescale", "600", ...plain], "c92048df8c1ea88598a1ee8927ddeb9294409be080daecbe44e5815e46afb012", "850ac1bb9772bec9bf34b16ed83fc575a6434dc2afe46d684c95c864d348f943"],
  ] as const) {
    const { project, timeline, clip, asset } = await recorded(name, ...encode);
    expect(!!asset.previewClock).toBe(name !== "phone.mp4");
    // One FFmpeg can take a file's last picture for longer than another does.
    Object.assign(asset, { duration: 8 }, name === "phone.mp4" ? { fps: 29.98 } : {});
    const text: unknown[] = [], names: string[] = [];
    for (const change of [{}, zoom, { reverse: true }, { speed: 1.5 }, { speed: 0.5 }, { freezeFrame: true }]) {
      timeline.tracks[0]!.clips = [{ ...clip, sourceIn: 2.015, sourceOut: 5.015, timelineIn: 0, ...change }];
      for (const [start, end, singleFrame] of [[0, 1], [0.7, 1.4], [0.5, 0.5 + 1 / 30, true]] as const) {
        const graph = await buildFilterGraph(project, timeline, { start, end }, { mediaRoot: dir, pictureOnly: true, singleFrame });
        await graph.cleanup();
        const key = (previous: { previousOnScreen?: boolean; previousClipSound?: boolean; previousColors?: boolean }) => segmentKey(project, timeline, { start, end }, { quality: "delivery", pictureOnly: true, ...previous });
        expect(key({}) === key({ previousOnScreen: true })).toBe(name !== "phone.mp4");
        text.push(reads(graph.args), timing(graph.graph));
        names.push(key({ previousClipSound: true, previousColors: true }));
      }
    }
    expect([name, ...[text, names].map(list => createHash("sha256").update(JSON.stringify(list)).digest("hex"))]).toEqual([name, ...expected]);
  }
});

const steady = [...x264, "-g", "60", "-keyint_min", "60", "-sc_threshold", "0"];
it.each([
  ["stream.ts", "", ...steady],
  // One that was copied from a file with whole milliseconds has a third of its pictures a little early.
  ["rounded.ts", "settb=1/1000,", ...steady, "-enc_time_base", "1:1000"],
  ["tape.mpg", "", "-c:v", "mpeg2video", "-q:v", "2", "-bf", "2", "-g", "15", "-f", "vob"],
])("shows the picture of the moment asked for from a file without an index, in %s", async (name, pictures, ...codec) => {
  const { clip, seen } = await recorded(name, ...numbered(6, pictures), ...codec);
  const run = (first: number, count: number) => Array.from({ length: count }, (_, i) => first + i);
  Object.assign(clip, { sourceIn: 3, sourceOut: 5, timelineIn: 0 });
  expect(await seen(0, 60)).toEqual(run(90, 60));
  for (const frame of [20, 21, 22]) expect(await seen(frame, frame + 1, undefined, true)).toEqual([90 + frame]);
  Object.assign(clip, { reverse: true });
  expect(await seen(0, 60)).toEqual(run(90, 60).reverse());
  // Uncut, each section of the preview is read from its own start.
  Object.assign(clip, { sourceIn: 0, sourceOut: 6, reverse: false });
  expect([...await seen(0, 65), ...await seen(65, 130), ...await seen(130, 180)]).toEqual(run(0, 180));
});

it.each(["0", "2"])("keeps a stream's pictures in time once it has stood still for more than ten seconds, with %s stored out of order", async outOfOrder => {
  // Its sound goes on, so nothing is wrong with its clock. From 13 s on, its pictures are the ones from 6 s on above.
  const { clip, file, seen } = await recorded(`long-${outOfOrder}.ts`, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono:d=15", ...numbered(15, "select='not(between(t,1.001,12.999))',"),
    "-force_key_frames", "13", ...x264, "-bf", outOfOrder, "-c:a", "aac");
  const copy = path.join(dir, `long-${outOfOrder}-copy.mp4`), at = (t: number) => t < 13 - 1e-6 ? Math.min(t, 5.9) : t - 7;
  await makeProxy(file, copy, { height, range: { start: 8, end: 15 } });
  for (const [from, to, proxy] of [[0, 15], [4, 8], [12, 14.5], [13.5, 14.5], [12, 14.5, { file: copy, start: 8 }]] as const) {
    Object.assign(clip, { sourceIn: from, sourceOut: to, timelineIn: 0 });
    const frames = Math.round((to - from) * 30), what = `${path.basename(proxy?.file ?? file)} from ${from} s`;
    expect(wrong(await seen(0, frames, proxy), 0, t => at(from + t)), what).toEqual([]);
    expect(wrong(await seen(frames - 1, frames, proxy, true), frames - 1, t => at(from + t)), what).toEqual([]);
  }
});

it("ends on a recording's last picture when its sound runs on a moment longer, and leaves a real gap", async () => {
  for (const [type, sound, change, before, last] of [["mp4", 3.09, {}, 89, 89], ["mp4", 3.2, zoom, 89, 89], ["mp4", 3.2, { speed: 0.5 }, 89, 89], ["mp4", 3.1, { reverse: true }, 61, 60], ["mp4", 4, {}, -1, -1],
    ["mkv", 3.09, zoom, 89, 89]] as const) {
    const { asset, clip, seen } = await recorded(`outlasted-${sound}.${type}`, "-f", "lavfi", "-i", `anullsrc=r=48000:cl=mono:d=${sound}`, ...numbered(3), ...x264, "-c:a", "aac");
    expect(asset.previewClock).toBeDefined();
    // A file that was downloaded has no stamp on its record.
    if (type === "mkv") Object.assign(asset, { fingerprintStamp: undefined });
    Object.assign(clip, { sourceIn: 2, sourceOut: sound, timelineIn: 0, ...change });
    const frames = Math.floor(clipEnd(clip) * 30), all = await seen(0, frames);
    expect(all.slice(-2)).toEqual([before, last]);
    // The last section can hold nothing but what is past the last picture.
    expect(await seen(frames - 1, frames)).toEqual([last]);
    expect(await seen(frames - 1, frames, undefined, true)).toEqual([last]);
  }
});

const leaving = "select='not(between(t,1.001,1.999))',", webm = ["-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-crf", "4", "-b:v", "4M", "-c:a", "libopus"];
// A camera can give twice the rate that its pictures come at, which on record is an uneven one.
const doubled = ["-bsf:v", "h264_metadata=tick_rate=120"];
it.each([
  // A recorder only says when it wrote its last picture, not that the screen stood still from then on.
  ["holds a recorder's", "end.mkv", 6, "", 89], ["holds a recorder's", "end-paused.mkv", 6, leaving, 60], ["holds a recorder's", "end-short.mkv", 3.4, "", 89], ["holds a browser's", "end.webm", 6, "", 89],
  // A camera's stream leaves no picture out. Where it has none, the clip has none.
  ["doesn't hold a stream's", "end.ts", 6, "", -1], ["doesn't hold a stream's", "end-paused.ts", 6, leaving, -1], ["doesn't hold a stream's", "end-doubled.ts", 6, "", -1],
] as const)("%s last picture to the end of its file, wherever a section starts, in %s", async (_, name, sound, left, after) => {
  const { clip, asset, file, seen } = await recorded(name, "-f", "lavfi", "-i", `anullsrc=r=48000:cl=mono:d=${sound}`, ...numbered(3, left), ...(/webm$/.test(name) ? webm : [...x264, ...(/doubled/.test(name) ? doubled : []), "-c:a", "aac"]));
  expect(!asset.previewClock).toBe(/doubled/.test(name));
  const copy = path.join(dir, `${name}-copy.mp4`), frames = Math.floor(asset.duration! * 30 - 1);
  await makeProxy(file, copy, { height });
  Object.assign(clip, { sourceIn: 0, sourceOut: asset.duration, timelineIn: 0 });
  for (const proxy of [undefined, { file: copy, start: 0 }]) {
    for (const start of [0, 60, 88, 90, 95, 125].filter(frame => frame < frames)) {
      const what = `${path.basename(proxy?.file ?? file)} from frame ${start}`;
      // The last picture is at 3 s, or a little after where the sound of a file comes first.
      expect(new Set((await seen(start, frames, proxy)).slice(Math.max(0, 92 - start))), what).toEqual(new Set([after]));
    }
    expect(await seen(frames - 1, frames, proxy, true)).toEqual([after]);
  }
  // In a fast clip that picture can be over before the frame nearest to it.
  Object.assign(clip, { sourceIn: 0.14, speed: 8 });
  expect((await seen(0, Math.floor(clipEnd(clip) * 30))).at(-1)).toBe(after);
  // What is read of it, here twice a second, ends there too. The part of a half second before that can count as one.
  let read = 0;
  await screenFrames(file, { start: 1.25, end: 5.25 }, { fps: 2, width, height }, () => { read++; });
  expect(after < 0 ? [3, 4] : [Math.ceil((Math.min(5.25, asset.duration!) - 1.25) * 2)]).toContain(read);
});

it("gives a new name only to the sections that can show another picture, and keeps a queued job's", () => {
  const renamed = (record: Partial<MediaAsset>, sourceIn: number, sourceOut: number, change: Partial<MediaClip> = {}, hidden = false) => {
    const { project, timeline, asset, clip } = fixture(30, 30);
    Object.assign(asset, { path: "camera.mp4", duration: 10, hasAudio: true }, record);
    Object.assign(clip, { sourceIn, sourceOut, timelineIn: 0, ...change });
    timeline.tracks[0]!.hidden = hidden;
    return (["preview", "delivery"] as const).map(quality => {
      const key = (previous: { previousOnScreen?: boolean; previousClipSound?: boolean }) => segmentKey(project, timeline, { start: 0, end: 1 }, { quality, pictureOnly: true, ...previous });
      expect(key({ previousClipSound: true })).toBe(key({ previousClipSound: true, previousOnScreen: true }));
      return key({}) !== key({ previousOnScreen: true });
    });
  };
  const uneven = { previewClock: undefined, fps: 29.98 }, late = (videoStart: number) => ({ previewClock: { frameRate: "30/1", startPts: 0, videoStart } });
  // Matroska gives the average of a movie that was copied into it, and comes no closer to 59.94 than this.
  const average = { previewClock: { frameRate: "91/8", startPts: 0, videoStart: 0 }, fps: 11.375 };
  const ntsc = { path: "screen.mkv", previewClock: { frameRate: "19001/317", startPts: 0, videoStart: 0 }, fps: 19001 / 317 };
  // A recording that leaves pictures out, and one without an index, wherever it is cut into.
  for (const record of [uneven, { ...uneven, fps: 11.375 }, { previewClock: { frameRate: "0/0", startPts: 0, videoStart: 0 }, fps: 1000 }, { ...average, path: "copied.mkv" }, { path: "camera.ts" }, { path: "DISC.MPG" }]) {
    expect(renamed(record, 2, 3)).toEqual([true, true]);
    expect(renamed(record, 2, 3, { freezeFrame: true })).toEqual([true, true]);
    expect(renamed(record, 2, 3, {}, true)).toEqual([false, false]);
  }
  // Only what plays the moment before a camera's first picture, or the one after its last.
  expect([renamed(late(0.04), 0, 1), renamed(late(0.04), 0.5, 1.5), renamed(late(0.5), 0, 1)]).toEqual([[true, true], [false, false], [false, false]]);
  // Nothing on record says whether a recording's picture lasts as long as its sound.
  expect([renamed({ duration: 10.08 }, 9.08, 10.08), renamed({ duration: 10.08 }, 8, 9), renamed({}, 9, 10), renamed({ duration: 10.08, hasAudio: false }, 9.08, 10.08)])
    .toEqual([[true, true], [false, false], [true, true], [false, false]]);
  const held = { freezeFrame: true };
  expect([renamed({}, 9.9, 10, held), renamed({}, 9.7, 9.8, held), renamed(late(0.04), 0, 1, held), renamed({ hasAudio: false }, 9.9, 10, held)])
    .toEqual([[true, true], [false, false], [false, false], [false, false]]);
  // Every other file, and an older import that says nothing or gives a camera's own rate.
  for (const record of [{}, average, { ...average, path: "camera.avi" }, ntsc, { path: "screen.mkv" }, { previewClock: undefined }, { previewClock: undefined, fps: 30000 / 1001 }, { previewClock: undefined, fps: undefined }]) {
    expect(renamed(record, 2, 3)).toEqual([false, false]);
  }
});

/** A grade that leaves the pictures as they are. */
const grade = { effects: [{ id: "grade", type: "colorAdjust", enabled: true, params: { brightness: 0 } }] };
/** What is done to a clip, and how many pictures it goes on by in a picture's time. */
const looks: [look: string, change: Partial<MediaClip>, speed: number][] = [
  ["as it is", {}, 1],
  ["zoomed", zoom, 1],
  ["cropped", { transform: Transform.parse({ scale: 1.1 }) }, 1],
  ["graded", grade, 1],
  ["twice as fast", { speed: 2 }, 2],
  ["twice as fast and zoomed", { speed: 2, ...zoom }, 2],
  ["twice as fast and graded", { speed: 2, ...grade }, 2],
  ["twice as fast and masked", { speed: 2, mask: { shape: "circle", radius: 2, feather: 0, invert: false } as MediaClip["mask"] }, 2],
  ["twice as fast and backwards", { speed: 2, reverse: true }, -2],
  ["at half speed", { speed: 0.5 }, 0.5],
  ["backwards", { reverse: true }, -1],
  ["held", { freezeFrame: true }, 0],
];
/** The frames of a clip that show another picture than they should, drawn in one piece, in sections and one by one. */
async function offBeat(seen: Awaited<ReturnType<typeof recorded>>["seen"], at: (frame: number) => number, still = at) {
  const wrong = (what: string, start: number, pictures: number[], at: (frame: number) => number) => {
    const off = pictures.flatMap((n, i) => n === at(start + i) % 240 ? [] : [`${start + i}: ${n} for ${at(start + i) % 240}`]);
    return off.length ? [`${what}: ${off.length} of ${pictures.length} (${off.slice(0, 3).join(", ")})`] : [];
  };
  const found = [...wrong("in one piece", 0, await seen(0, 90), at),
    ...wrong("in sections", 0, [...await seen(0, 37), ...await seen(37, 74), ...await seen(74, 90)], at)];
  for (const frame of [0, 1, 20, 89]) found.push(...wrong("paused", frame, await seen(frame, frame + 1, undefined, true), still));
  return found;
}
/** A recording of numbered pictures, with the times that its name says: exact ones, the whole milliseconds that a movie
 * keeps when it is copied from Matroska, or those with every picture a millisecond after the sound. */
async function taken(name: string, rate: string, projectFps?: number, pictures = 480) {
  const file = `${rate.split("/")[0]}-${pictures}-${name}`, encode = [...numbered(pictures / parseRate(rate), "", rate), ...steady];
  if (!/^(copied|late)/.test(name)) return recordedAt(projectFps, file, ...encode);
  const from = path.join(dir, `${file}.mkv`);
  await ff(...encode, "-y", from);
  return recordedAt(projectFps, file, "-i", from, ...(name.startsWith("late") ? ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-map", "0:v", "-map", "1:a",
    "-bsf:v", "setts=pts=PTS+1:dts=DTS+1", "-c:a", "aac", "-shortest"] : []), "-c:v", "copy");
}
/** A clip that has nothing done to it. */
const plain = { timelineIn: 0, speed: 1, transform: undefined, keyframes: undefined, mask: undefined, reverse: false, freezeFrame: false, effects: [] };
it.each([
  // [the recording, its rate, the project's rate, where the project has another]
  ["exact.mp4", "30", undefined],
  // Half of one of its pictures is no whole tick of its clock.
  ["exact.mp4", "30000/1001", undefined],
  ["exact.mkv", "30", undefined],
  ["exact.mkv", "30000/1001", undefined],
  // Matroska comes no closer to this rate than 19001/317.
  ["exact.mkv", "60000/1001", 60000 / 1001],
  // Every other picture comes half way between two frames.
  ["exact.mp4", "60000/1001", 30000 / 1001],
  ["exact.mkv", "60000/1001", 30000 / 1001],
  // A movie that was copied from a file with whole milliseconds keeps them, on a finer clock of its own.
  ["copied.mp4", "30000/1001", undefined],
  ["copied.mp4", "60000/1001", undefined],
  ["copied.mp4", "24", 24],
  // One whose pictures all come a millisecond after the sound.
  ["late.mp4", "30000/1001", undefined],
  ["late.mp4", "60000/1001", 30000 / 1001],
] as const)("plays %s at %s pictures a second evenly from the picture it is cut on, in one piece, in sections and paused, in a project at %s", async (name, rate, projectFps) => {
  const { project, clip, seen, file } = await taken(name, rate, projectFps);
  if (name === "late.mp4") expect((await probeMedia(file)).videoStart).toBeCloseTo(0.001, 6);
  const { fps } = project.settings, inFrame = Math.round(parseRate(rate) / fps), found: string[] = [];
  for (const [look, change, speed] of looks) {
    Object.assign(clip, { sourceIn: 47 / fps, sourceOut: (47 + 90 * (change.speed ?? 1)) / fps }, plain, change);
    // A frame shows the last picture that comes before the middle between it and the next, and paused the one at its own time.
    const from = (gone: number) => speed < 0 ? (47 - 90 * speed) * inFrame - 1 - gone : 47 * inFrame + gone, step = Math.abs(speed) * inFrame;
    const off = await offBeat(seen, i => from(step && Math.ceil((i + 0.5) * step) - 1), i => from(Math.floor(i * step)));
    found.push(...off.map(line => `${look}, ${line}`));
  }
  expect(found).toEqual([]);
});

it.each([
  ["exact.mp4", "30", undefined],
  ["exact.mp4", "24000/1001", undefined],
  ["exact.mkv", "30", undefined],
  ["copied.mp4", "30000/1001", undefined],
  // At another rate than the project's, a clip is counted from its first picture on.
  ["exact.mp4", "30", 60],
  ["copied.mp4", "30", 60],
] as const)("shows the pictures that a clip of %s at %s a second was cut on by their times in whole milliseconds, playing and paused, in a project at %s", async (name, rate, projectFps) => {
  // Scarlet gives a picture's time so. One is a moment after the picture and the next a moment before it.
  const { project, clip, seen } = await taken(name, rate, projectFps), { fps } = project.settings, own = parseRate(rate), found: string[] = [];
  // From a picture a movie rounded down up to another, and from one it rounded up to one it rounded down.
  for (const [cut, pictures] of [[46, 24], [47, 23]] as const) for (const look of ["as it is", "zoomed", "graded", "twice as fast and zoomed", "backwards", "held"]) {
    const [, change, speed] = looks.find(([name]) => name === look)!, step = Math.abs(speed) * own / fps, frames = Math.round(pictures * fps / own);
    const sourceIn = Math.round(cut / own * 1000) / 1000, end = cut + pictures * Math.abs(speed || 1);
    Object.assign(clip, { sourceIn, sourceOut: sourceIn + (end - cut) / own }, plain, change);
    const at = (gone: number) => speed < 0 ? end - 1 - gone : cut + gone, shows = await seen(0, frames);
    const right = shows.map((_, i) => at(step && Math.ceil((i + 0.5) * step) - 1));
    if (shows.join() !== right.join()) found.push(`${look} from ${cut}: ${shows.slice(0, 3)} to ${shows.at(-1)} for ${right.slice(0, 3)} to ${right.at(-1)}`);
    for (const frame of [0, 7]) {
      const [paused] = await seen(frame, frame + 1, undefined, true);
      if (paused !== at(Math.floor(frame * step))) found.push(`${look} from ${cut}, paused on frame ${frame}: ${paused} for ${at(Math.floor(frame * step))}`);
    }
  }
  expect(found).toEqual([]);
});

it.each([["60", 30000 / 1001], ["60000/1001", 30000 / 1001], ["30", undefined]] as const)(
  "plays a recording at %s a second evenly up to its end, in a movie that keeps whole milliseconds, in a project at %s", async (rate, projectFps) => {
    const { project, clip, asset, seen } = await taken("copied.mp4", rate, projectFps, 400), { fps } = project.settings, own = parseRate(rate);
    expect(asset.previewClock).toBeUndefined();
    for (const change of [{}, zoom, grade]) {
      // Up to its last pictures, and all of them.
      for (const left of [6, 0]) {
        const cut = 400 - left - 90 * Math.round(own / fps);
        Object.assign(clip, { sourceIn: cut / own, sourceOut: Math.min(asset.duration!, cut / own + 90 / fps) }, plain, change);
        for (const [start, end] of [[0, 89], [60, 89]] as const) {
          const shows = await seen(start, end), steps = shows.slice(1).map((n, i) => (n - shows[i]! + 240) % 240);
          expect([...new Set(steps)]).toEqual([Math.round(own / fps)]);
        }
      }
    }
  });

it("plays a movie that keeps whole milliseconds backwards evenly in a project at another rate, wherever a section starts", async () => {
  const { project, clip, seen } = await taken("copied.mp4", "30", 30000 / 1001), { fps } = project.settings, shows: number[] = [];
  Object.assign(clip, { sourceIn: 20 / fps, sourceOut: 168 / fps }, plain, { reverse: true });
  for (const start of [0, 37, 74, 111]) shows.push(...await seen(start, start + 37));
  expect(shows).toEqual(Array.from({ length: 148 }, (_, i) => 168 - i));
});

it.each([["exact.mp4", "30", 30, true], ["exact.mp4", "60", 30, true], ["copied.mp4", "30", 30000 / 1001, false]] as const)(
  "names a section by the pictures it shows, not by where a cut left its take, in %s at %s in %s", async (name, rate, fps, same) => {
    const { project, timeline, clip, seen } = await taken(name, rate, fps), shows: [string, number[]][] = [];
    const section = async (start: number, end: number) => shows.push([
      segmentKey(project, timeline, { start: start / fps, end: end / fps }, { quality: "preview", pictureOnly: true }), await seen(start, end)]);
    Object.assign(clip, { sourceIn: 10 / fps, sourceOut: 160 / fps, timelineIn: 0 });
    await section(90, 120);
    // Thirteen frames are cut out of the take, and what comes after is looked at again.
    timeline.tracks[0]!.clips = [{ ...clip, sourceOut: 40 / fps }, { ...clip, id: "rest", sourceIn: 53 / fps, timelineIn: 30 / fps }];
    await section(77, 107);
    const [before, after] = shows as [[string, number[]], [string, number[]]];
    // At a rate that doesn't fit, the rest of the take counts from its own first picture, and here falls one further on.
    expect([after[0] === before[0], after[1]]).toEqual([same, before[1].map(n => same ? n : n + 1)]);
  });

it("starts on the picture at the cut in a recording whose rate comes to a hair from its project's", async () => {
  // As a camera's does whose file gives its length to a millisecond.
  const { project, clip, asset, seen } = await taken("copied.mp4", "30000/1001", 30000 / 1001, 1211), { fps } = project.settings;
  expect(asset.previewClock).toBeUndefined();
  expect(asset.fps).not.toBe(fps);
  expect(Math.abs(asset.fps! / fps - 1)).toBeLessThan(1e-6);
  for (const change of [{}, grade]) {
    Object.assign(clip, { sourceIn: 47.2 / fps, sourceOut: 107.2 / fps }, plain, change);
    expect(await seen(0, 60)).toEqual(Array.from({ length: 60 }, (_, i) => 47 + i));
    expect(await seen(0, 1, undefined, true)).toEqual([47]);
  }
});

it.each([[1, undefined], [1, 30000 / 1001], [3, undefined], [3, 30000 / 1001],
  // A project made for another of the same camera's recordings.
  [1, 30000 / 1001 * (1 + 3.5e-6)], [1, 30000 / 1001 * (1 - 3e-5)]] as const)("plays a long recording evenly whose last picture came %i pictures late, wherever it is cut, and pauses on the picture it plays, in a project at %s", async (late, projectFps) => {
  // Its average rate is a hair under its own. In a project that took the average the two are that far apart by the end.
  const loop = path.join(dir, "loop.mkv"), rate = 30000 / 1001;
  await ff(...numbered(240 / rate, "", "30000/1001"), "-c:v", "libx264", "-preset", "ultrafast", "-qp", "1", "-bf", "0", "-g", "30", "-keyint_min", "30", "-sc_threshold", "0", "-y", loop);
  const { project, clip, asset, seen } = await recordedAt(projectFps, `long-${late}.mp4`, "-stream_loop", "149", "-i", loop, "-c", "copy", "-bsf:v", `setts=ts='TS+if(eq(N,35999),${Math.floor(late * 1000 / rate)},0)'`);
  const { fps } = project.settings, found: string[] = [];
  expect(asset.fps! / rate - 1).toBeCloseTo(-late / 36000, 6);
  expect(asset.previewClock).toBeUndefined();
  for (const cut of [300, 12000, 27000, 35850, 35910]) {
    Object.assign(clip, { sourceIn: cut / fps, sourceOut: (cut + 90) / fps, timelineIn: 0 });
    // The one before the last picture stays up until that comes.
    const off = await offBeat(seen, frame => {
      const beat = Math.floor((cut + frame) / fps * rate + 0.5);
      return beat < 35999 + late ? Math.min(beat, 35998) : 35999;
    });
    found.push(...off.map(line => `from ${cut}, ${line}`));
  }
  expect(found).toEqual([]);
});

it("finds the pictures of neighbouring pieces that are read at once, in a movie that keeps whole milliseconds", async () => {
  const from = path.join(dir, "pieces.mkv");
  await ff(...numbered(4), "-s", "1920x1080", "-c:v", "libx264", "-preset", "ultrafast", "-g", "60", "-y", from);
  const { project, timeline, asset } = await recordedAt(30, "pieces.mp4", "-i", from, "-c", "copy");
  expect(asset.previewClock).toBeDefined();
  Object.assign(asset, { originalPlaybackType: 'video/mp4; codecs="avc1"' });
  // Each begins on a picture whose time was rounded down.
  const pieces = [16, 31, 46, 61], length = 12;
  timeline.tracks[0]!.clips = pieces.map((at, i) => makeMediaClip(asset.id, at / 30, (at + length) / 30, i * length / 30));
  for (const [first, last] of [[0, 48], [5, 30]] as const) {
    const graph = await buildFilterGraph(project, timeline, { start: first / 30, end: last / 30 }, { mediaRoot: dir, width, height, pictureOnly: true, indexedInputs: true });
    try {
      expect(graph.inputs).toHaveLength(1);
      expect(numbers(await ff(...graph.args, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-")))
        .toEqual(pieces.flatMap(at => Array.from({ length }, (_, i) => at + i)).slice(first, last));
    } finally { await graph.cleanup(); }
  }
});

it.each([
  // Matroska comes no closer to 59.94 than this.
  ["at double speed in Matroska", 19001 / 317, 60000 / 1001, { path: "a.mkv" }, { speed: 2 }, "921b8061d1aa920a"],
  ["in Matroska at twice the project's rate", 19001 / 317, 30000 / 1001, { path: "a.mkv" }, {}, "97434c4b8b65b3e0"],
  ["with a grade at another rate", 24, 30, {}, grade, "20018ce267c81a06"],
  ["with a grade at double speed", 30, 30, {}, { speed: 2, ...grade }, "1cd56193800bffd6"],
  ["whose picture starts a moment late", 24, 30, { previewClock: { frameRate: "24/1", startPts: 0, videoStart: 0.001 } }, { speed: 2 }, "3acb10de287152d9"],
  ["with no clock on record", 29.969, 29.969, { previewClock: undefined }, { speed: 2 }, "deb01839aa5e0b52"],
] as const)("keeps the names that an export was queued with for a clip %s", (_, rate, projectFps, record, change, name) => {
  const { project, timeline, asset, clip } = fixture(rate, projectFps);
  Object.assign(asset, { path: "a.mp4", previewClock: { frameRate: String(rate), startPts: 0, videoStart: 0 } }, record);
  Object.assign(clip, { sourceIn: 47 / projectFps, sourceOut: 300 / projectFps, timelineIn: 0 }, change);
  const names = [[0, 37], [37, 74]].map(([start, end]) => segmentKey(project, timeline, { start: start! / projectFps, end: end! / projectFps },
    { quality: "delivery", pictureOnly: true, previousClipSound: true, previousColors: true }));
  expect(createHash("sha256").update(names.join()).digest("hex").slice(0, 16)).toBe(name);
});

it("doesn't take a section for one that was drawn of a clip that begins elsewhere, when a recording has no clock on record", async () => {
  // Its last picture stays up for longer, so it averages a hair under its own rate.
  const from = path.join(dir, "slow-end.mkv");
  await ff(...numbered(10, "", "24"), ...steady, "-y", from);
  const { project, timeline, clip, asset, seen } = await recordedAt(30, "slow-end.mp4", "-i", from, "-c", "copy", "-bsf:v", "setts=pts=PTS:dts=DTS:duration=if(eq(N\\,239)\\,60\\,42)");
  expect(asset.previewClock).toBeUndefined();
  const sections = [], start = 61 / 30;
  // Both show the same part of it, but the pictures of one are counted from a cut before that.
  for (const timelineIn of [0, start]) {
    Object.assign(clip, { sourceIn: 0.51 + timelineIn, sourceOut: 7, timelineIn });
    sections.push({ pictures: await seen(61, 160), name: segmentKey(project, timeline, { start, end: 160 / 30 }, { quality: "preview", pictureOnly: true }) });
  }
  expect(sections[0]!.pictures).not.toEqual(sections[1]!.pictures);
  expect(sections[0]!.name).not.toBe(sections[1]!.name);
});

it("plays a long Matroska recording evenly at double speed, wherever it is cut", async () => {
  // Minutes in, what the file makes of the rate is more than a hair from the project's.
  const loop = path.join(dir, "loop60.mkv"), rate = 60000 / 1001;
  await ff(...numbered(240 / rate, "", "60000/1001"), ...steady, "-bf", "0", "-y", loop);
  const { clip, seen } = await recordedAt(rate, "long.mkv", "-stream_loop", "74", "-i", loop, "-c", "copy", "-bsf:v", "setts=ts='round(N*1001/60)'");
  const found: string[] = [];
  for (const cut of [300, 17000]) for (const [look, change] of [["as it is", {}], ["graded", grade], ["zoomed", zoom]] as const) {
    Object.assign(clip, { sourceIn: cut / rate, sourceOut: (cut + 180) / rate, timelineIn: 0, speed: 2, keyframes: undefined, effects: [] }, change);
    found.push(...(await offBeat(seen, frame => cut + 2 * frame)).map(line => `from ${cut}, ${look}, ${line}`));
  }
  expect(found).toEqual([]);
});

it.each([
  // [the recording's rate, where the clip is cut: between two of its pictures, as most cuts are]
  ["30", 1.51],
  ["60", 1.51],
  ["30000/1001", 1.5],
  ["24000/1001", 1.5],
] as const)("fades a clip in and out that is cut between two pictures of a recording at %s a second", async (rate, sourceIn) => {
  const { clip, render } = await recordedAt(30, `white-${rate.split("/")[0]}.mp4`, "-f", "lavfi", "-i", `color=white:s=${width}x${height}:r=${rate}:d=6`, ...steady, "-pix_fmt", "yuv420p");
  const light = async (...range: [number, number]) => {
    const pixels = await render(...range), size = width * height * 1.5;
    return Array.from({ length: pixels.length / size }, (_, i) => (pixels[(i + 0.5) * size - size / 6]! - 16) / 219);
  };
  const found: string[] = [];
  for (const [videoFadeIn, videoFadeOut] of [[0.4, 0], [0, 0.4], [0.4, 0.4]] as const) {
    Object.assign(clip, { sourceIn, sourceOut: sourceIn + 3, timelineIn: 0, videoFadeIn, videoFadeOut });
    for (const [what, frames] of [["in one piece", await light(0, 90)], ["in sections", [...await light(0, 37), ...await light(37, 74), ...await light(74, 90)]]] as const) {
      expect(frames).toHaveLength(90);
      // Each picture has the light of its own time, up to a picture before the frame's.
      const off = frames.flatMap((is, i) => {
        const at = i / 30, should = Math.min(1, videoFadeIn ? at / videoFadeIn : 1, videoFadeOut ? (3 - at) / videoFadeOut : 1);
        return Math.abs(is - should) > 0.13 ? [`${i}: ${is.toFixed(2)} for ${should.toFixed(2)}`] : [];
      });
      if (off.length) found.push(`in ${videoFadeIn}, out ${videoFadeOut}, ${what}: ${off.length} of 90 (${off.slice(0, 3).join(", ")})`);
    }
  }
  expect(found).toEqual([]);
});
