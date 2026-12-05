import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, makeTrack, Transform } from "@scarlet/timeline";
import * as captions from "./chromeCaptions.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph, type FilterGraph } from "./graph.js";
import { maskFilter, resolveTransform, smoothTransformStages, transformChain } from "./graphTransform.js";

let dir: string;
const fps = 30000 / 1001;
const range = { start: 0.2, end: 0.2 + 30 / fps };
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
async function frames(args: string[]) {
  const hashes = (await ff(...args, "-f", "framemd5", "-")).toString().split("\n").filter(line => line.startsWith("0,"));
  expect(hashes).toHaveLength(30);
  return hashes;
}

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-static-layers-"));
  await ff("-f", "lavfi", "-i", "testsrc2=s=240x180:r=30000/1001:d=2", "-vf", "scale=out_range=full,format=yuv420p",
    "-color_range", "pc", "-c:v", "libx264", path.join(dir, "movie.mp4"));
  await ff("-f", "lavfi", "-i", "color=white@0.75:s=120x60,format=rgba", "-frames:v", "1", path.join(dir, "mask.png"));
});
const graphs: FilterGraph[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(graphs.splice(0).map(g => g.cleanup()));
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

function fixture() {
  const project = createProject("Layers", { width: 160, height: 90, fps, aspect: "16:9" });
  project.media.push({ id: "m", kind: "video", name: "Movie", path: "movie.mp4", width: 240, height: 180, fps, hasAlpha: false });
  const timeline = emptyTimeline(project.id);
  const clip = makeMediaClip("m", 0, 1.4, 0.13, { videoFadeIn: 0.32, videoFadeOut: 0.53 });
  timeline.tracks[0]!.clips = [clip];
  const render = async () => {
    const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true });
    graphs.push(graph);
    return graph;
  };
  return { project, timeline, clip, render };
}

it("keeps every colour and changing alpha sample and timestamp under a fixed hard rectangle", async () => {
  const input = "testsrc2=s=160x96:r=30000/1001:d=1,format=yuva420p,geq=lum='p(X,Y)':a='mod(X+Y+40*N,256)':i=nearest";
  for (const layer of [
    { x: 0.5, height: 0.5 }, // transparent padding on all sides
    { x: 0.75, height: 1, transform: { x: 0.25, y: 0, scale: 1.003, rotation: 0,
      cropLeft: 0.275, cropRight: 0.285, cropTop: 0, cropBottom: 0.12 } },
  ]) {
    const tf = resolveTransform({ id: "split", transform: layer.transform,
      mask: { shape: "rect", x: layer.x, width: 0.5, height: layer.height, feather: 0, invert: false } });
    const { prepare, animate } = smoothTransformStages(tf, 160, 96, { fps, startTime: 0 });
    const chain = ["setpts=PTS+floor(PTS/3)+37", ...prepare, ...animate];
    const fast = chain.pop()!;
    expect(fast).toContain("alphamerge");
    const render = (mask: string) => frames(["-f", "lavfi", "-i", input,
      "-filter_complex", `[0:v]${[...chain, mask].join(",")}[v]`, "-map", "[v]", "-fps_mode", "passthrough", "-pix_fmt", "yuva420p"]);
    expect(await render(fast)).toEqual(await render(maskFilter(tf.mask!)));
  }
});

it.each([
  { name: "changing alpha", constantAlpha: false, shifted: false },
  { name: "constant alpha", constantAlpha: true, shifted: false },
  { name: "a transformed layer", constantAlpha: false, shifted: true },
])("preserves 10-bit colour and alpha through a fixed mask on $name", async ({ constantAlpha, shifted }) => {
  const input = "nullsrc=s=160x96:r=30000/1001:d=1,format=yuva420p10le," +
    "geq=lum='64+mod(3*X+Y+N,876)':cb='240+X':cr='560+Y':" +
    (constantAlpha ? "a=1023" : "a='mod(5*X+Y+31*N,1024)'");
  const tf = resolveTransform({ id: "hdr",
    transform: shifted ? { x: 0.25, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } : undefined,
    mask: { shape: "rect", x: 0.5, width: 0.5, height: 0.5, feather: 0, invert: false } });
  const { prepare, animate } = smoothTransformStages(tf, 160, 96, { fps, startTime: 0, tenBit: true, constantAlpha });
  const chain = [...prepare, ...animate];
  const chosen = chain.pop()!;
  const render = (mask: string) => frames(["-f", "lavfi", "-i", input,
    "-filter_complex", `[0:v]${[...chain, mask].join(",")}[v]`, "-map", "[v]", "-pix_fmt", "yuva420p10le"]);
  // Directly zero the outside of this known rectangle, leaving every interior sample alone.
  const expected = "geq=lum='p(X,Y)':a='if(between(X,40,119)*between(Y,24,71),alpha(X,Y),0)':i=nearest";
  expect(await render(chosen)).toEqual(await render(expected));
});

it("keeps every 10-bit luma value when rounding opaque corners", async () => {
  const input = "nullsrc=s=160x96:r=1:d=1,format=yuva420p10le,geq=lum='64+mod(X+160*Y,876)':cb=512:cr=512:a=1023";
  const tf = resolveTransform({ id: "corners", transform: { x: 0, y: 0, scale: 1, rotation: 0,
    cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.2 } });
  const plain = transformChain(tf, 160, 96, { tenBit: true, opaque: true, name: () => "corner" });
  const canvas = smoothTransformStages(tf, 160, 96, { fps, startTime: 0, tenBit: true, source: { hasAlpha: false } });
  for (const filters of [plain, canvas.prepare]) {
    const pixels = await ff("-f", "lavfi", "-i", input, "-filter_complex", `[0:v]${filters.join(",")}[v]`,
      "-map", "[v]", "-pix_fmt", "yuva420p10le", "-f", "rawvideo", "-");
    const luma = new Uint16Array(pixels.buffer, pixels.byteOffset, 160 * 96);
    expect(luma.every((value, i) => value === 64 + i % 876)).toBe(true);
  }
});

it("keeps moving pictures, padding, fades and translucent colour identical when drawing fixed masks once", async () => {
  const { project, timeline, clip, render } = fixture();
  clip.mask = { shape: "circle", radius: 0.47, feather: 0.12, invert: true };
  const top = makeTrack("video", "Tint", "tint");
  top.clips = [{ id: "box", kind: "color", timelineIn: 0.34, timelineOut: 1.01, enabled: true, color: "#ffc033", opacity: 0.58,
    mask: { shape: "rect", width: 0.7, height: 0.5, cornerRadius: 0.12, feather: 0.04, invert: false } }];
  timeline.tracks.push(top);
  const once = await render();
  expect(once.graph.match(/trim=end_frame=1,geq=/g)).toHaveLength(2);
  // The same pixels on paths where the renderer can't assume a constant incoming alpha.
  project.media[0]!.hasAlpha = true;
  top.effects = [{ type: "grain", enabled: false, params: {} }];
  const every = await render();
  expect(every.graph).not.toContain("trim=end_frame=1,geq=");
  expect(await frames(once.args)).toEqual(await frames(every.args));
});

it("keeps the per-frame path for clip or track effects and animated masks, even on opaque video", async () => {
  const { timeline, clip, render } = fixture();
  clip.mask = { shape: "linear", progress: 0, feather: 0, invert: false };
  const effect = { type: "grain", enabled: true, params: { amount: 0.2 } };
  clip.effects = [effect];
  expect((await render()).graph).not.toContain("trim=end_frame=1,geq=");
  clip.effects = [];
  timeline.tracks[0]!.effects = [effect];
  expect((await render()).graph).not.toContain("trim=end_frame=1,geq=");
  timeline.tracks[0]!.effects = [];
  clip.keyframes = [
    { time: 0, transform: {}, mask: { progress: 0 }, ease: "linear" },
    { time: 1, transform: {}, mask: { progress: 1 }, ease: "linear" },
  ];
  const graph = await render();
  expect(graph.graph).toContain("geq=");
  expect(graph.graph).not.toContain("trim=end_frame=1,geq=");
});

it("fits a frozen frame once and keeps every frame and timestamp through a fade inside the clip", async () => {
  const { project, clip, render } = fixture();
  clip.freezeFrame = true;
  const graph = await render();
  expect(graph.graph).toMatch(/scale=.*loop=loop=-1/);
  // Without a guarantee of opaque footage, the same image is fitted after the loop as before.
  project.media[0]!.hasAlpha = undefined;
  const every = await render();
  expect(every.graph).toMatch(/loop=loop=-1.*scale=/);
  expect(await frames(graph.args)).toEqual(await frames(every.args));
});

it("holds a frosted caption's single PNG for its entire window, including a late start", async () => {
  const { timeline, render } = fixture();
  const track = makeTrack("caption", "Captions", "captions");
  track.clips = [{ id: "c", kind: "caption", timelineIn: 0.5, timelineOut: 1.1, text: "Caption", enabled: true }];
  timeline.tracks.push(track);
  // Supply the caption renderer's mask directly so this exercises the real compositor without starting Chrome.
  const maskFile = path.join(dir, "mask.png");
  vi.spyOn(captions, "resolveCaptionRenderer").mockReturnValue({ renderer: "chrome", chromePath: "unused" });
  vi.spyOn(captions, "renderChromeCaptions").mockResolvedValue({ clipCount: 1, overlays: [], concatTracks: [],
    blurs: [{ maskFile, box: { x: 20, y: 14, width: 120, height: 60 }, sigma: 8, start: 0.3, end: 0.9 }] });
  const graph = await render();
  expect(graph.args).not.toContain("-loop");
  const before = [...graph.args];
  const rate = before.lastIndexOf("-framerate", before.indexOf(maskFile));
  expect(rate).toBeGreaterThanOrEqual(0);
  before.splice(rate, 0, "-loop", "1", "-t", String(range.end - range.start));
  expect(await frames(graph.args)).toEqual(await frames(before));
});

it("blurs only the changing alpha of black shadows, keeping the exact pixels on every frame", async () => {
  const { clip, render } = fixture();
  clip.transform = Transform.parse({ scale: 0.56, shadow: true, borderWidth: 8, cornerRadius: 0.1 });
  const graph = await render();
  expect(graph.graph).toContain(":planes=8");
  // With parallel slice rounding even two runs of the original differ by one level at some edges.
  const args = ["-filter_complex_threads", "1", ...graph.args];
  const fast = await frames(args);
  await fs.writeFile(graph.scriptPath, graph.graph.replace(":planes=8", ""));
  expect(await frames(args)).toEqual(fast);
  clip.transform.shadow = { color: "#334455" };
  expect((await render()).graph).not.toContain(":planes=8");
});
