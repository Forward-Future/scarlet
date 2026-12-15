import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Grade } from "@scarlet/timeline";
import * as exec from "./exec.js";
import { renderTimelineFrameFFmpeg, renderTimelineFramesFFmpeg } from "./frame.js";

let root: string;
const project = createProject("Picture comparisons", { width: 1280, height: 720, fps: 24 });
const range = { start: 15 / 24, end: 16 / 24 };
const png = { format: "png" } as const;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-color-frames-"));
  await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", join(root, "camera.mp4")]);
  await exec.ffmpegMajor(); // Version discovery is a separate process on the first use of the renderer.
  project.media.push({ id: "camera", path: "camera.mp4", name: "Camera", kind: "video",
    width: 1280, height: 720, fps: 24, duration: 2, hasAlpha: false });
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

function look(grades: Grade[] = [], sourceIn = .25) {
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip("camera", sourceIn, 2, 0, {
    effects: grades.map(params => ({ type: "grade", enabled: true, params })),
  })];
  return timeline;
}

it("shares the exact input seek, with byte-identical original, primary, selective and layered PNGs", async () => {
  const primary: Grade = { exposure: .4, contrast: 1.1, saturation: 1.08, shadowRolloff: .84 };
  const masked: Grade = { warmth: -.25, mask: { box: [.1, .15, .75, .85], feather: .3 } };
  const looks = [look(), look([primary]), look([masked]), look([primary, masked])];
  const reference = [];
  for (const timeline of looks) reference.push(await renderTimelineFrameFFmpeg(project, timeline, range, root, undefined, 640, png));
  expect(new Set(reference.map(picture => picture.toString("base64"))).size).toBe(looks.length);
  const calls = exec.spawnStats.ffmpeg;
  const result = await renderTimelineFramesFFmpeg(project, looks, range, root, undefined, 640, png);
  expect(exec.spawnStats.ffmpeg - calls).toBe(1);
  expect(result?.map((frame, i) => frame.equals(reference[i]!))).toEqual([true, true, true, true]);
});

it("declines different seeks of the same recording without starting a batch", async () => {
  const calls = exec.spawnStats.ffmpeg;
  expect(await renderTimelineFramesFFmpeg(project, [look(), look([], .5)], range, root, undefined, 640, png)).toBeUndefined();
  expect(await renderTimelineFramesFFmpeg(project, [look(), look()], range, root, undefined, 1280, png)).toBeUndefined();
  expect(exec.spawnStats.ffmpeg).toBe(calls);
});

it("allows ordinary rendering after a batch failure and propagates cancellation", async () => {
  const looks = [look(), look([{ saturation: .9 }])];
  const abort = new AbortController();
  const spy = vi.spyOn(exec, "runCapture").mockRejectedValueOnce(new Error("Encoder unavailable"));
  try {
    expect(await renderTimelineFramesFFmpeg(project, looks, range, root, undefined, 640, png)).toBeUndefined();
    expect((await renderTimelineFrameFFmpeg(project, looks[0]!, range, root, undefined, 640, png)).length).toBeGreaterThan(0);
    spy.mockImplementationOnce(async () => { abort.abort(); throw new exec.AbortError(); });
    await expect(renderTimelineFramesFFmpeg(project, looks, range, root, abort.signal, 640, png)).rejects.toMatchObject({ name: "AbortError" });
    expect(spy).toHaveBeenCalledTimes(3);
  } finally { spy.mockRestore(); }
});
