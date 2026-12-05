import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { segmentKey } from "./segmentKey.js";

let dir: string;
const fps = 29.970052;
const width = 64, height = 36;
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-picture-clock-")); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function fixture(rate: number) {
  const project = createProject("Clock", { width, height, fps });
  const asset = { id: "a", name: "Video", kind: "video" as const, path: rate + ".mkv", hash: "source",
    width, height, fps: rate, hasAlpha: false, hasAudio: false,
    previewClock: { frameRate: Number.isInteger(rate) ? rate + "/1" : "30000/1001", startPts: 0, videoStart: 0 } };
  project.media.push(asset);
  const timeline = emptyTimeline(project.id);
  const clip = makeMediaClip(asset.id, 0.5, 8.5, 13 / fps);
  timeline.tracks[0]!.clips = [clip];
  const render = async (start: number, end: number, proxy?: { file: string; start: number }) => {
    const graph = await buildFilterGraph(project, timeline, { start: start / fps, end: end / fps }, {
      mediaRoot: dir, width, height, pictureOnly: true,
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
