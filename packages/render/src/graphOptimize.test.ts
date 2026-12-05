import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, makeMediaClip, type MediaClip, type Timeline } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph, type GraphOptions } from "./graph.js";
import { collectCanvasCovers } from "./graphOptimize.js";
import { probeMedia } from "./probe.js";
import { renderRange, snapRange } from "./render.js";

let dir: string;
const fps = 29.970052;
const range = snapRange({ start: 0, end: 1 }, fps);
const project = createProject("Layered recording", { width: 64, height: 36, fps, aspect: "custom" });
const file = (id: string) => path.join(dir, id + ".mkv");
const ffmpeg = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet covers "));
  for (const id of ["under", "over", "short"]) {
    // In the short recording only sound lasts all three seconds. The container length cannot prove coverage.
    const source = id === "under" ? "color=c=blue:" : "testsrc2=";
    await ffmpeg("-f", "lavfi", "-i", `${source}s=64x36:r=30:d=${id === "short" ? 0.4 : 3}`, "-f", "lavfi", "-i", "sine=d=3:r=48000",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", file(id));
    const probe = await probeMedia(file(id));
    expect(probe.videoDuration).toBeUndefined();
    project.media.push({ id, kind: "video", name: id, path: file(id), width: 64, height: 36, duration: probe.duration,
      fps: probe.fps, hasAlpha: false, hasAudio: true, previewClock: probe.previewClock });
  }
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function edit(top: Partial<MediaClip> = {}): Timeline {
  return {
    version: "draft", parent: null, projectId: project.id, name: "Edit", background: "#000000", markers: [],
    tracks: ["under", "over"].map(id => ({
      id, kind: "video", name: id, muted: false, hidden: false,
      clips: [makeMediaClip(id, 0.013, 2.013, 0, { id, ...(id === "over" ? top : {}) })],
    })),
  };
}

const graph = (timeline: Timeline, opts?: Partial<GraphOptions>) => buildFilterGraph(project, timeline, range, {
  mediaRoot: dir, tempDir: dir, pictureOnly: true, verifyCoverEdges: true, ...opts,
});
const raw = ["-pix_fmt", "yuv420p", "-f", "rawvideo", "-"];

it("avoids probing originals to check whether an inset or fade can hide the screen", async () => {
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  for (const changes of [
    { transform: { x: 0, y: 0, scale: 0.4, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } },
    { opacity: 0.4 }, { videoFadeIn: 0.5 }, { freezeFrame: true },
  ]) {
    const covers = await collectCanvasCovers(edit(changes), range, media, 64, 36, fps, () => [],
      async () => { throw new Error("unexpected original read"); });
    expect(covers).toEqual([]);
  }
});

it("skips the matching hidden picture, checks just the two edges and preserves every decoded pixel", async () => {
  const full = await graph(edit(), { verifyCoverEdges: false });
  const fast = await graph(edit());
  try {
    expect(full.inputs).toEqual([file("under"), file("over")]);
    expect(fast.inputs).toEqual([file("over")]);
    expect(await fast.coversComplete!()).toBe(false);
    const expected = await ffmpeg(...full.args, ...raw);
    expect(expected.length).toBe(30 * 64 * 36 * 1.5);
    expect((await ffmpeg(...fast.args, ...raw)).equals(expected)).toBe(true);
    expect(await fast.coversComplete!()).toBe(true);
    const records = await fs.readFile(path.join(path.dirname(fast.scriptPath), "cover-0.txt"), "utf8");
    expect(records.match(/^frame:/gm)).toHaveLength(2);
  } finally { await full.cleanup(); await fast.cleanup(); }
});

it("checks the top camera once when it hides two matching layers", async () => {
  const timeline = edit();
  timeline.tracks.splice(1, 0, {
    id: "middle", kind: "video", name: "middle", muted: false, hidden: false,
    clips: [makeMediaClip("under", 0.25, 2.25, 0)],
  });
  const fast = await graph(timeline);
  try {
    expect(fast.inputs).toEqual([file("over")]);
    await ffmpeg(...fast.args, ...raw);
    expect(await fast.coversComplete!()).toBe(true);
  } finally { await fast.cleanup(); }
});

it("checks exact enabled ticks even when an edge lies almost a full frame from its picture", async () => {
  // At 4 fps the last enabled frame is 0.75, just under a whole frame before the window ends at 0.999.
  // At 25 fps a cut just past the first frame (including the compositor's slack) starts on frame 1.
  for (const [rate, start] of [[4, 0], [25, 0.00101]] as const) {
    const timeline = edit();
    for (const track of timeline.tracks) track.clips = [makeMediaClip(track.id, 0, 1 - start, start)];
    const build = (verifyCoverEdges: boolean) => buildFilterGraph(project, timeline, { start: 0, end: 1 }, {
      mediaRoot: dir, pictureOnly: true, fps: rate, verifyCoverEdges,
    });
    const full = await build(false);
    const fast = await build(true);
    try {
      expect(fast.inputs).toEqual([file("over")]);
      const expected = await ffmpeg(...full.args, ...raw);
      expect((await ffmpeg(...fast.args, ...raw)).equals(expected)).toBe(true);
      expect(await fast.coversComplete!()).toBe(true);
    } finally { await full.cleanup(); await fast.cleanup(); }
  }
});

it("matches the full graph across a fractional join between two independently checked pairs", async () => {
  const timeline = edit();
  for (const track of timeline.tracks) {
    track.clips = [makeMediaClip(track.id, 0, 0.471, 0), makeMediaClip(track.id, 1, 2, 0.471)];
  }
  const full = await graph(timeline, { verifyCoverEdges: false });
  const fast = await graph(timeline);
  try {
    expect(fast.inputs).toEqual([file("over"), file("over")]);
    const expected = await ffmpeg(...full.args, ...raw);
    expect((await ffmpeg(...fast.args, ...raw)).equals(expected)).toBe(true);
    expect(await fast.coversComplete!()).toBe(true);
  } finally { await full.cleanup(); await fast.cleanup(); }
});

it("keeps sound on the lower track when its picture is skipped", async () => {
  const decoded = async (verifyCoverEdges: boolean) => {
    const out = path.join(dir, `mix-${verifyCoverEdges}.mp4`);
    const result = await renderRange(project, edit(), range, out, {
      mediaRoot: dir, hwaccel: "none", verifyCoverEdges,
    });
    expect(result.args).toContain(file("under"));
    return ffmpeg("-i", out, "-map", "0:a", "-f", "s16le", "-");
  };
  const expected = await decoded(false);
  expect(expected.length).toBeGreaterThan(0);
  expect((await decoded(true)).equals(expected)).toBe(true);
});

it("replaces every split with the full render before returning when video ends before its audio", async () => {
  const timeline = edit({ mediaId: "short" });
  const fast = await graph(timeline);
  try {
    expect(fast.inputs).toEqual([file("short")]);
    await ffmpeg(...fast.args, ...raw);
    expect(await fast.coversComplete!()).toBe(false);
  } finally { await fast.cleanup(); }
  const render = async (verifyCoverEdges: boolean) => {
    const splits = [0, 1].map(i => ({ range: { start: i * 15 / fps, end: (i + 1) * 15 / fps },
      output: path.join(dir, `part-${verifyCoverEdges}-${i}.mp4`) }));
    const result = await renderRange(project, timeline, range, splits[0]!.output, {
      mediaRoot: dir, pictureOnly: true, hwaccel: "none", verifyCoverEdges, splits,
    });
    expect(result.args).toContain(file("under"));
    const frames = [];
    for (const { output } of splits) frames.push(await ffmpeg("-i", output, ...raw));
    return Buffer.concat(frames);
  };
  const expected = await render(false);
  expect(expected.length).toBe(30 * 64 * 36 * 1.5);
  expect((await render(true)).equals(expected)).toBe(true);
});

it("keeps both pictures when the edge, shape, opacity, clock or media source is uncertain", async () => {
  const check = async (timeline: Timeline, opts?: Partial<GraphOptions>) => {
    const g = await graph(timeline, opts);
    try {
      expect(g.inputs).toContain(file("under"));
      expect(g.coversComplete).toBeUndefined();
    } finally { await g.cleanup(); }
  };
  for (const change of [
    { timelineIn: 0.000001 }, { opacity: 0.9 }, { videoFadeIn: 0.1 }, { videoFadeOut: 1.5 },
    { transform: { x: 0, y: 0, rotation: 0, scale: 0.9, cropTop: 0, cropLeft: 0, cropRight: 0, cropBottom: 0 } },
    { effects: [{ type: "saturation", enabled: true, params: { value: 0 } }] },
    { reverse: true }, { freezeFrame: true },
  ] satisfies Partial<MediaClip>[]) await check(edit(change));
  await check(edit(), { width: 64, height: 64 });
  await check(edit(), { pictureSource: async () => undefined });
  await check(edit(), { fps: 30 });
  const probe = await probeMedia(file("over"));
  for (const change of [{ hasAlpha: true }, { videoStart: 0.1 }, { videoStreamCount: 2 }, { rotation: 90 }, { width: 60 }]) {
    await check(edit(), { probes: new Map([["over", { ...probe, ...change }]]) });
  }
  const effected = edit();
  effected.tracks[1]!.effects = [{ type: "saturation", enabled: true, params: { value: 0 } }];
  await check(effected);
  const transition = edit({ sourceOut: 0.513 });
  transition.tracks[0]!.clips = [makeMediaClip("under", 0, 0.5, 0)];
  transition.tracks[1]!.clips.push(makeMediaClip("over", 1, 2, 0.5, {
    id: "next", transitionIn: { type: "dissolve", duration: 0.2, direction: "left" },
  }));
  await check(transition);
});
