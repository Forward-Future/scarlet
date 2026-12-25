import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createProject, makeMediaClip, type MediaClip, type Timeline } from "@scarlet/timeline";
import * as exec from "./exec.js";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "./exec.js";
import { buildFilterGraph, type GraphOptions } from "./graph.js";
import { collectCanvasCovers } from "./graphOptimize.js";
import { probeMedia } from "./probe.js";
import { renderRange, snapRange } from "./render.js";

let dir: string;
const fps = 29.970052;
const range = snapRange({ start: 0, end: 1 }, fps);
const project = createProject("Layered recording", { width: 64, height: 36, fps, aspect: "custom" });
const file = (id: string) => path.join(dir, id + (id === "short" ? ".flv" : ".mkv"));
const ffmpeg = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet covers "));
  for (const id of ["under", "over", "short", "still"]) {
    // In the last two recordings only sound lasts all three seconds. The container length cannot prove coverage.
    const source = id === "under" ? "color=c=blue:" : "testsrc2=";
    await ffmpeg("-f", "lavfi", "-i", `${source}s=64x36:r=30:d=${id === "short" || id === "still" ? 0.4 : 3}`, "-f", "lavfi", "-i", `sine=d=3:r=${id === "short" ? 44100 : 48000}`,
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

async function canvasFixture(width = 64) {
  const pathToVideo = path.join(dir, `canvas-${width}.mp4`);
  // Leave a timestamp gap, then run out of picture before the end of the second clip.
  await ffmpeg("-y", "-f", "lavfi", "-i", `testsrc2=s=${width}x36:r=30:d=0.42`, "-vf", "select='not(between(n,3,5))'",
    "-fps_mode", "vfr", "-c:v", "libx264", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", pathToVideo);
  const probe = await probeMedia(pathToVideo);
  const p = { ...project, media: [{ id: "canvas", kind: "video" as const, name: "Canvas", path: pathToVideo,
    width: 64, height: 36, duration: 1, fps: project.settings.fps, hasAlpha: false }] };
  const t = edit();
  const clips = [makeMediaClip("canvas", 0, 0.303, 0.031), makeMediaClip("canvas", 0.01, 0.665, 0.334)];
  t.tracks = [{ ...t.tracks[0]!, clips }];
  const render = async (copyOpaque: boolean) => {
    const g = await buildFilterGraph(p, t, range, { mediaRoot: dir, pictureOnly: true, copyOpaque });
    try {
      expect(g.copiedOpaque).toBe(copyOpaque);
      if (copyOpaque) expect(g.graph.match(/blend=all_mode=normal/g)).toHaveLength(2);
      return await ffmpeg(...g.args, "-fps_mode", "passthrough", "-f", "framehash", "-");
    } finally { await g.cleanup(); }
  };
  const encode = async (copyOpaque: boolean) => {
    const output = path.join(dir, `canvas-${copyOpaque}.mp4`);
    await renderRange(p, t, range, output, { mediaRoot: dir, quality: "delivery", pictureOnly: true, hwaccel: "none", copyOpaque });
    const tags = await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries",
      "stream=pix_fmt,color_range,color_space,color_primaries,color_transfer,sample_aspect_ratio,time_base,nb_frames", output]);
    return { video: await ffmpeg("-i", output, "-f", "framehash", "-"), tags: tags.stdout };
  };
  return { p, t, probe, clips, render, encode };
}

it("copies plain full-size layers with the same pictures, timestamps and canvas color across a join, gaps and early EOF", async () => {
  const { p, t, render, encode } = await canvasFixture();
  const expected = await render(false);
  expect(expected.toString().match(/^0,/gm)).toHaveLength(30);
  expect(await render(true)).toEqual(expected);
  expect(await encode(true)).toEqual(await encode(false));

  // A different frame rate puts the base on the project's clock before compositing.
  // The inset still needs the usual alpha overlay above those copied pictures.
  p.media[0]!.fps = 30;
  t.tracks.push({ ...t.tracks[0]!, id: "inset", clips: [makeMediaClip("canvas", 0, 0.4, 0.2, {
    transform: { x: 0.2, y: 0.2, scale: 0.5, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
  })] });
  expect(await render(true)).toEqual(await render(false));
});

const identity = { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };

it("copies the exact visible pixels of static crops and shifted zooms, including odd and fractional overlay offsets", async () => {
  const { p, t, clips, render, encode } = await canvasFixture();
  // The crop has an odd height before chroma alignment. At six decimal places
  // the zoom's x lands exactly on an odd pixel. Its negative y stays fractional.
  clips[0]!.transform = { ...identity, scale: 1.24, cropLeft: 0.13, cropRight: 0.08, cropTop: 0.11, cropBottom: 0.12 };
  clips[1]!.transform = { ...identity, scale: 1.2, x: -0.0156249999, y: -0.04 };
  expect(await render(true)).toEqual(await render(false));
  expect(await encode(true)).toEqual(await encode(false));
  clips[0]!.transform = identity;
  clips[1]!.transform = { ...identity, scale: 1.06 };
  p.media[0]!.fps = 30;
  t.tracks.push({ ...t.tracks[0]!, id: "inset", clips: [makeMediaClip("canvas", 0, 0.4, 0.2, {
    transform: { ...identity, scale: 0.5, cornerRadius: 0.1 },
  })] });
  expect(await render(true)).toEqual(await render(false));
});

it("keeps transparency, partial coverage, fades and unverified source shapes on ordinary overlays", async () => {
  const { p, t, probe } = await canvasFixture();
  const check = async (change: Partial<MediaClip>, source = probe, background = t.background) => {
    const timeline = { ...t, background, tracks: [{ ...t.tracks[0]!, clips: [makeMediaClip("canvas", 0, 1, 0, change)] }] };
    const g = await buildFilterGraph(p, timeline, range, { mediaRoot: dir, pictureOnly: true, copyOpaque: true, probes: new Map([["canvas", source]]) });
    try { expect(g.copiedOpaque).toBe(false); } finally { await g.cleanup(); }
  };
  await check({ opacity: 0.5 });
  await check({ videoFadeOut: 0.1 });
  await check({ transform: { ...identity, scale: 0.5 } });
  await check({ transform: { ...identity, scale: 1.12, y: 0.12 } });
  await check({ transform: { ...identity, cropLeft: 0.03 } });
  await check({ transform: { ...identity, scale: 1.4, cornerRadius: 0.1 } });
  await check({ transform: { ...identity, scale: 1.4, rotation: 1 } });
  await check({}, { ...probe, hasAlpha: true });
  await check({}, { ...probe, rotation: 90 });
  await check({}, { ...probe, pixFmt: "yuv420p10le" });
  await check({}, probe, "#00000000");
});

it("keeps the hardware encoder when a failed filter leaves it without a first frame", async () => {
  const { p, t } = await canvasFixture();
  const encoder = "h264_videotoolbox";
  const run = exec.runFfmpeg;
  const worker = vi.spyOn(exec, "runFfmpeg").mockImplementation(async (args, opts) => {
    expect(args).toContain(encoder);
    if (worker.mock.calls.length === 1) {
      throw new exec.FfmpegError("filter failed", "ffmpeg", [...args], 1,
        `Error reinitializing filters!\n[vost#0:0/${encoder} @ 0] Could not open encoder before EOF`);
    }
    // Stand in for the device so this also exercises the fallback on machines without it.
    return run(args.map(arg => arg === encoder ? "libx264" : arg), opts);
  });
  try {
    const result = await renderRange(p, t, range, path.join(dir, "retry.mp4"), {
      mediaRoot: dir, quality: "delivery", pictureOnly: true, softwareDecode: true,
      videoEncoder: { name: encoder, cacheKey: "test", args: [], pixelFormat: "yuv420p" },
    });
    expect(worker).toHaveBeenCalledTimes(2);
    expect(result.warnings.join(" ")).toContain("Used normal overlays");
  } finally { worker.mockRestore(); }
});

it("retries the whole section with normal overlays when the decoded layer has a different shape", async () => {
  const { p, t, probe, clips } = await canvasFixture(48);
  const render = async (copyOpaque: boolean) => {
    const output = path.join(dir, `shape-${copyOpaque}.mp4`);
    const result = await renderRange(p, t, range, output, { mediaRoot: dir, quality: "delivery", pictureOnly: true, hwaccel: "none",
      copyOpaque, probes: new Map([["canvas", { ...probe, width: 64 }]]) });
    if (copyOpaque) expect(result.warnings.join(" ")).toContain("Used normal overlays");
    return await ffmpeg("-i", output, "-f", "framehash", "-");
  };
  expect(await render(true)).toEqual(await render(false));
  // Even if the actual enlarged layer still fits the crop, its centered origin
  // has moved. Retry instead of allowing crop to silently clamp the rectangle.
  for (const clip of clips) clip.transform = { ...identity, scale: 1.6, x: -0.03 };
  expect(await render(true)).toEqual(await render(false));
});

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
    // To FFmpeg 7.1 a sink is one more output: every other time or so, the section then lost its last picture.
    expect(fast.graph).not.toContain("nullsink");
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

it("covers what is under a recorder's last picture for as long as its file lasts", async () => {
  // Matroska doesn't say whether the screen stood still after it.
  const timeline = edit({ mediaId: "still" });
  const full = await graph(timeline, { verifyCoverEdges: false });
  const fast = await graph(timeline);
  try {
    expect([full.inputs, fast.inputs]).toEqual([[file("under"), file("still")], [file("still")]]);
    const expected = await ffmpeg(...full.args, ...raw);
    expect(expected.length).toBe(30 * 64 * 36 * 1.5);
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

it("skips the hidden camera under an opaque full-screen graphic (.mp4 or .png) and keeps it under an alpha graphic", async () => {
  const gfxMp4 = path.join(dir, "opaque-graphic.mp4");
  const gfxPng = path.join(dir, "opaque-graphic.png");
  const gfxMov = path.join(dir, "alpha-graphic.mov");
  await ffmpeg("-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=3", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", gfxMp4);
  await ffmpeg("-f", "lavfi", "-i", "color=c=red:s=64x36:r=1", "-frames:v", "1", gfxPng);
  await ffmpeg("-f", "lavfi", "-i", "color=c=red@0.5:s=64x36:r=30:d=3,format=rgba", "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-pix_fmt", "yuva444p10le", gfxMov);
  const mp4Probe = await probeMedia(gfxMp4);
  const movProbe = await probeMedia(gfxMov);
  const gfxProject = {
    ...project,
    media: [
      ...project.media,
      { id: "gfxMp4", kind: "graphic" as const, name: "Opaque MP4", path: gfxMp4, width: 64, height: 36, duration: mp4Probe.duration, fps: mp4Probe.fps, hasAlpha: false, hasAudio: false, previewClock: mp4Probe.previewClock },
      { id: "gfxPng", kind: "graphic" as const, name: "Opaque PNG", path: gfxPng, width: 64, height: 36, hasAlpha: false, hasAudio: false },
      { id: "gfxMov", kind: "graphic" as const, name: "Alpha MOV", path: gfxMov, width: 64, height: 36, duration: movProbe.duration, fps: movProbe.fps, hasAlpha: true, hasAudio: false, previewClock: movProbe.previewClock },
    ],
  };
  const withTop = (topId: string): Timeline => ({
    version: "draft", parent: null, projectId: gfxProject.id, name: "Edit", background: "#000000", markers: [],
    tracks: [
      { id: "cam", kind: "video", name: "cam", muted: false, hidden: false, clips: [makeMediaClip("under", 0, 2, 0)] },
      { id: "gfx", kind: "video", name: "gfx", muted: false, hidden: false, clips: [makeMediaClip(topId, 0, 2, 0)] },
    ],
  });
  for (const [id, filePath] of [["gfxMp4", gfxMp4], ["gfxPng", gfxPng]] as const) {
    const g = await buildFilterGraph(gfxProject, withTop(id), range, { mediaRoot: dir, tempDir: dir, pictureOnly: true });
    try {
      expect(g.inputs).toEqual([filePath]);
      const full = await buildFilterGraph({ ...gfxProject, media: gfxProject.media.map(m => m.id === id ? { ...m, hasAlpha: true } : m) },
        withTop(id), range, { mediaRoot: dir, tempDir: dir, pictureOnly: true });
      try {
        expect(full.inputs).toEqual([file("under"), filePath]);
        expect((await ffmpeg(...g.args, ...raw)).equals(await ffmpeg(...full.args, ...raw))).toBe(true);
      } finally { await full.cleanup(); }
    } finally { await g.cleanup(); }
  }
  const alphaGraph = await buildFilterGraph(gfxProject, withTop("gfxMov"), range, { mediaRoot: dir, tempDir: dir, pictureOnly: true });
  try { expect(alphaGraph.inputs).toEqual([file("under"), gfxMov]); } finally { await alphaGraph.cleanup(); }
});
