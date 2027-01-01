import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Clip, type Timeline } from "@scarlet/timeline";
import { consecutiveFrameRuns, renderConsecutiveFramesFFmpeg } from "./consecutiveFrames.js";
import * as exec from "./exec.js";
import { renderTimelineFrameFFmpeg } from "./frame.js";
import { probeMedia } from "./probe.js";

let root: string;
const none = Array(12).fill(undefined);
const project = createProject("Pictures in a row", { width: 640, height: 360, fps: 30 });
const frames = (first: number, count: number) => Array.from({ length: count }, (_, i) => ({ start: (first + i) / 30, end: (first + i + 1) / 30 }));
/** The pictures of these frames that were drawn, each held against the one drawn by itself. */
const same = async (timeline: Timeline, ranges: ReturnType<typeof frames>, pictures: Array<Buffer | undefined>) => (await Promise.all(ranges.map(async (range, i) =>
  !pictures[i] || pictures[i].equals(await renderTimelineFrameFFmpeg(project, timeline, range, root, undefined, 320))))).every(Boolean);
const cut = (...clips: Clip[]) => { const timeline = emptyTimeline(project.id); timeline.tracks[0]!.clips = clips; return timeline; };
const camera = (options = {}) => cut(makeMediaClip("camera", 0.5, 3, 0, options));
const together = (timeline: Timeline, ranges: ReturnType<typeof frames>, signal?: AbortSignal) => renderConsecutiveFramesFFmpeg(project, timeline, ranges, root, signal, 320);

async function add(id: string, file: string, rate: number, ...encode: string[]) {
  await exec.runCapture(exec.resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `testsrc2=s=640x360:r=${rate}:d=3`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "1", "-g", "300", "-bf", "2", ...encode, join(root, file)]);
  const { fps, duration, previewClock } = await probeMedia(join(root, file));
  project.media.push({ id, path: file, name: id, kind: "video", width: 640, height: 360, fps, duration, previewClock, hasAlpha: false, hasAudio: false });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-frames-in-a-row-"));
  await add("camera", "camera.mp4", 30);
  await add("film", "film.mp4", 24);
  await add("uneven", "uneven.mp4", 30, "-vf", "setpts='(N/30+0.012*sin(N))/TB'", "-fps_mode", "passthrough");
  // Each has a key picture in the middle of a page, and stores it ahead of some that are shown before it.
  const keyed = (extra: string) => ["-preset", "veryfast", "-x264-params", `keyint=30:min-keyint=30:scenecut=0:bframes=3:${extra}`];
  await add("closed", "closed.mp4", 30, ...keyed("open-gop=0"));
  await add("open", "open.mp4", 30, ...keyed("open-gop=1"));
  await add("refreshed", "refreshed.mp4", 30, ...keyed("intra-refresh=1"));
  // What the renderer asks of FFmpeg once, on its first picture, is asked here.
  await renderTimelineFrameFFmpeg(project, camera(), frames(0, 1)[0]!, root, undefined, 320);
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

it.each([
  ["between two key pictures", () => camera(), 0],
  ["to the last picture of the recording", () => camera(), 63],
  ["of a recording at another frame rate", () => cut(makeMediaClip("film", 0.5, 3, 0)), 7],
  ["of a sped-up clip as it fades in", () => camera({ speed: 1.5, videoFadeIn: 0.5 }), 5],
  ["of a graded clip as it zooms", () => camera({ effects: [{ type: "grade", enabled: true, params: { exposure: 0.4, warmth: 0.2 } }],
    keyframes: [{ time: 0, scale: 1, ease: "linear" }, { time: 2, scale: 1.4, ease: "linear" }] }), 12],
] as const)("draws a page with one read, each picture byte for byte: %s", async (_, edit, first) => {
  const timeline = edit(), ranges = frames(first, 12), before = exec.spawnStats.ffmpeg;
  const pictures = await together(timeline, ranges);
  expect(exec.spawnStats.ffmpeg - before).toBe(1);
  expect(pictures.filter(Boolean)).toHaveLength(12);
  expect(await same(timeline, ranges, pictures)).toBe(true);
});

it.each(["closed", "open", "refreshed"])("reads again from the next key picture, and leaves out what could begin at either: %s", async id => {
  const timeline = cut(makeMediaClip(id, 0.5, 3, 0)), ranges = frames(8, 12), before = exec.spawnStats.ffmpeg;
  const pictures = await together(timeline, ranges);
  expect(exec.spawnStats.ffmpeg - before).toBe(2);
  // A recording that recovers after its key picture isn't whole there, and those are left out as well.
  expect(pictures[0]).toBeTruthy();
  if (id === "closed") expect(pictures[11]).toBeTruthy();
  expect(pictures).toContain(undefined);
  expect(await same(timeline, ranges, pictures)).toBe(true);
});

it("finds the frames in a row of one recording, and splits them at a cut", () => {
  const joined = cut(makeMediaClip("camera", 0, 1, 0), makeMediaClip("camera", 2, 3, 1));
  expect(consecutiveFrameRuns(project, joined, frames(3, 12))).toEqual([[0, 11]]);
  expect(consecutiveFrameRuns(project, joined, frames(24, 12))).toEqual([[0, 5], [6, 11]]);
  // Two pictures before the cut are drawn by themselves.
  expect(consecutiveFrameRuns(project, joined, frames(28, 12))).toEqual([[2, 11]]);
  // Moments apart, the same moment twice and a page's frames out of order aren't a row.
  expect(consecutiveFrameRuns(project, joined, [0, 5, 10, 15].flatMap(first => frames(first, 1)))).toEqual([]);
  expect(consecutiveFrameRuns(project, joined, [3, 3, 3, 3].flatMap(first => frames(first, 1)))).toEqual([]);
  expect(consecutiveFrameRuns(project, joined, frames(3, 4).reverse())).toEqual([]);
  expect(consecutiveFrameRuns(project, joined, frames(3, 20))).toEqual([[0, 11], [12, 19]]);
});

it("leaves what shows more than one moving recording to be drawn frame by frame", () => {
  const over = (clip: Clip, hidden = false) => { const timeline = camera(); timeline.tracks.push({ ...timeline.tracks[0]!, id: "over", hidden, clips: [clip] }); return timeline; };
  expect(consecutiveFrameRuns(project, over({ id: "card", kind: "color", color: "#202020", enabled: true, timelineIn: 0, timelineOut: 2, opacity: 1 }), frames(3, 12))).toEqual([]);
  expect(consecutiveFrameRuns(project, over(makeMediaClip("film", 0, 1, 0)), frames(3, 12))).toEqual([]);
  expect(consecutiveFrameRuns(project, over(makeMediaClip("film", 0, 1, 0), true), frames(3, 12))).toEqual([[0, 11]]);
  for (const options of [{ reverse: true }, { freezeFrame: true }, { speedKeyframes: [{ time: 0, speed: 1 }, { time: 1, speed: 2 }] }]) {
    expect(consecutiveFrameRuns(project, camera(options), frames(3, 12))).toEqual([]);
  }
  expect(consecutiveFrameRuns(project, emptyTimeline(project.id), frames(3, 12))).toEqual([]);
});

it("starts no shared read for an uneven recording, or across a cut", async () => {
  const before = exec.spawnStats.ffmpeg;
  expect(await together(cut(makeMediaClip("uneven", 0.5, 3, 0)), frames(3, 12))).toEqual(none);
  expect(await together(cut(makeMediaClip("camera", 2, 3, 0), makeMediaClip("camera", 0, 1, 1)), frames(24, 12))).toEqual(none);
  expect(exec.spawnStats.ffmpeg).toBe(before);
});

it("gives nothing when a look or the read fails, complains or leaves a picture out, and stops when it is called off", async () => {
  const run = exec.runCapture, spy = vi.spyOn(exec, "runCapture"), abort = new AbortController();
  /** Stand in for the shared read, or for the look at the key pictures before it. */
  const instead = (of: "read" | "look", answer: typeof run) => spy.mockImplementation((...args) =>
    (of === "read" ? args[1].at(-1)!.endsWith("picture.jpg") : args[1].includes("-read_intervals")) ? answer(...args) : run(...args));
  const drawn = async (signal?: AbortSignal) => (await together(camera(), frames(0, 12), signal)).filter(Boolean).length;
  instead("read", run);
  expect(await drawn()).toBe(12);
  instead("look", async () => { throw new Error("FFprobe unavailable"); });
  expect(await drawn()).toBe(0);
  instead("look", async (...args) => ({ ...await run(...args), stdout: Buffer.from("N/A,N/A,K__\n") }));
  expect(await drawn()).toBe(0);
  instead("read", async () => { throw new Error("Decoder unavailable"); });
  expect(await drawn()).toBe(0);
  instead("read", async (...args) => ({ ...await run(...args), stderr: "error while decoding MB 3 4" }));
  expect(await drawn()).toBe(0);
  instead("read", async (...args) => { const done = await run(...args); await rm(args[1].at(-1)!); return done; });
  expect(await drawn()).toBe(0);
  instead("read", async (_bin, _args, options) => { expect(options?.signal).toBe(abort.signal); abort.abort(); throw new exec.AbortError(); });
  await expect(drawn(abort.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("takes a damaged recording's pictures one by one", async () => {
  const bytes = await readFile(join(root, "camera.mp4"));
  for (let i = 0; i < 40; i++) bytes[Math.floor(bytes.length * (0.2 + i * 0.015))]! ^= 0x5a;
  await writeFile(join(root, "damaged.mp4"), bytes);
  project.media.push({ ...project.media[0]!, id: "damaged", path: "damaged.mp4" });
  expect(await together(cut(makeMediaClip("damaged", 0.5, 3, 0)), frames(20, 12))).toEqual(none);
});
