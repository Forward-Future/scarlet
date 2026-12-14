import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip } from "@scarlet/timeline";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { nativePlan } from "./nativePlan.js";
import { renderRange } from "./render.js";

const width = 128, height = 72, fps = 30;
const frameBytes = width * height * 3 / 2;
let dir: string;

async function ff(...args: string[]) {
  const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...args]);
  return stdout;
}

beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-sphere-")); });
afterAll(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });

it.each([30, 24])("matches a whole 360° pan across independent sections at %i source fps", async sourceFps => {
  const file = `sphere-${sourceFps}.mp4`;
  await ff("-f", "lavfi", "-i", `testsrc2=s=256x128:r=${sourceFps}:d=2`,
    "-c:v", "libx264", "-qp", "0", "-bf", "0", path.join(dir, file));
  const project = createProject("Sphere", { width, height, fps });
  project.media = [{
    id: "sphere", kind: "video", name: "Panorama", path: file, width: 256, height: 128,
    projection: "equirectangular", fps: sourceFps, duration: 2, hasAudio: false, hasAlpha: false,
    previewClock: { frameRate: `${sourceFps}/1`, startPts: 0, videoStart: 0 },
  }];
  const timeline = emptyTimeline(project.id);
  const start = { yaw: 75, pitch: -15, roll: 0, fov: 95 };
  const finish = { yaw: -75, pitch: 17, roll: 10, fov: 55 };
  const clip = makeMediaClip("sphere", 0.25, 1.75, 3 / fps, {
    sphericalCamera: { ...start, keyframes: [
      { ...start, time: 0, ease: "easeInOut" },
      { ...finish, time: 1.25, ease: "linear" },
    ] },
  });
  timeline.tracks[0]!.clips = [clip];
  const render = async (first: number, end: number, singleFrame = false) => {
    const graph = await buildFilterGraph(project, timeline, { start: first / fps, end: end / fps }, {
      mediaRoot: dir, pictureOnly: true, singleFrame,
      directPicture: true, pictureSource: async () => { throw new Error("must read the panorama original"); },
    });
    try {
      expect(graph.directPicture).toBeUndefined();
      expect(graph.warnings).toEqual([]);
      const pixels = await ff(...graph.args, "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-");
      expect(pixels.length).toBe((end - first) * frameBytes);
      return pixels;
    } finally { await graph.cleanup(); }
  };
  const whole = await render(0, 48);
  const first = await render(0, 19);
  const middle = await render(19, 37);
  const last = await render(37, 48);
  expect(Buffer.concat([first, middle, last]).equals(whole)).toBe(true);
  for (const frame of [19, 20, 21, 22, 37]) {
    const single = await render(frame, frame + 1, true);
    expect(single.equals(whole.subarray(frame * frameBytes, (frame + 1) * frameBytes)), `frame ${frame}`).toBe(true);
  }
  const preset = { ...clip.sphericalCamera!, ...start, keyframes: undefined };
  clip.sphericalCamera = preset;
  const unmoving = await render(0, 48);
  expect(unmoving.subarray(3 * frameBytes, 4 * frameBytes).equals(whole.subarray(3 * frameBytes, 4 * frameBytes))).toBe(true);
  expect(unmoving.subarray(37 * frameBytes).equals(whole.subarray(37 * frameBytes))).toBe(false);
  expect(await nativePlan(project, timeline, {
    mediaRoot: dir, start: 0, count: 48, width, height, format: "jpeg",
  })).toBeUndefined();
});

it("exports all 60 frames of a 360° pan with a speed ramp", async () => {
  const file = "sphere-ramp.mp4";
  await ff("-f", "lavfi", "-i", `testsrc2=s=256x128:r=${fps}:d=3`,
    "-c:v", "libx264", "-qp", "0", "-bf", "0", path.join(dir, file));
  const project = createProject("Sphere", { width, height, fps });
  project.media = [{
    id: "sphere", kind: "video", name: "Panorama", path: file, width: 256, height: 128,
    projection: "equirectangular", fps, duration: 3, hasAudio: false, hasAlpha: false,
  }];
  const timeline = emptyTimeline(project.id);
  const camera = { yaw: -45, pitch: 0, roll: 0, fov: 90 };
  timeline.tracks[0]!.clips = [makeMediaClip("sphere", 0, 3, 0, {
    sphericalCamera: { ...camera, keyframes: [
      { ...camera, time: 0, ease: "linear" },
      { ...camera, yaw: 45, time: 2, ease: "linear" },
    ] },
    speedKeyframes: [
      { time: 0, speed: 1, ease: "linear" },
      { time: 2, speed: 2, ease: "linear" },
    ],
  })];
  const output = path.join(dir, "sphere-ramp-export.mp4");
  await renderRange(project, timeline, { start: 0, end: 2 }, output, {
    mediaRoot: dir, quality: "delivery", hwaccel: "off",
  });
  const { stdout } = await runCapture(resolveFfprobe(), ["-v", "error", "-count_frames", "-select_streams", "v:0",
    "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", output]);
  expect(Number(stdout.toString().trim())).toBe(60);
});
