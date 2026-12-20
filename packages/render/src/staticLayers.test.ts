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

it.each(["blur", "pixelate"])("reuses a rounded %s edge on opaque footage while the picture moves", async mode => {
  const { project, clip, render } = fixture();
  clip.effects = [{ type: "spotBlur", enabled: true, params: { mode, box: [0.1, 0.2, 0.85, 0.9], cornerRadius: 0.17 } }];
  const once = await render();
  expect(once.graph).toContain("trim=end_frame=1,alphaextract,geq=");
  // Unknown or changing source transparency still draws the edge against each frame's actual alpha.
  project.media[0]!.hasAlpha = true;
  const every = await render();
  expect(every.graph).not.toContain("trim=end_frame=1,alphaextract,geq=");
  expect(every.graph).toContain("alpha(X,Y)*");
  expect(await frames(once.args)).toEqual(await frames(every.args));
});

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
  { name: "changing alpha", constantAlpha: false, shifted: false, mask: { shape: "rect" as const, x: 0.5, width: 0.5, height: 0.5, feather: 0, invert: false } },
  { name: "constant alpha", constantAlpha: true, shifted: false, mask: { shape: "rect" as const, x: 0.5, width: 0.5, height: 0.5, feather: 0, invert: false } },
  { name: "a transformed layer", constantAlpha: false, shifted: true, mask: { shape: "rect" as const, x: 0.5, width: 0.5, height: 0.5, feather: 0, invert: false } },
  { name: "a feathered circle on constant alpha", constantAlpha: true, shifted: true, mask: { shape: "circle" as const, centerX: 0.5, centerY: 0.5, radius: 0.42, feather: 0.05, invert: false } },
  { name: "a diagonal linear wipe on constant alpha", constantAlpha: true, shifted: false, mask: { shape: "linear" as const, angle: 20, progress: 0.55, feather: 0.04, invert: true } },
])("preserves 10-bit colour and alpha while calculating fixed mask once on $name", async ({ constantAlpha, shifted, mask }) => {
  const input = "nullsrc=s=160x96:r=30000/1001:d=1,format=yuva420p10le," +
    "geq=lum='64+mod(3*X+Y+N,876)':cb='240+X':cr='560+Y':" +
    (constantAlpha ? "a=1023" : "a='mod(5*X+Y+31*N,1024)'");
  const tf = resolveTransform({ id: "hdr",
    transform: shifted ? { x: 0.25, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } : undefined,
    mask });
  const { prepare, animate } = smoothTransformStages(tf, 160, 96, { fps, startTime: 0, tenBit: true, constantAlpha });
  const chain = [...prepare, ...animate];
  const chosen = chain.pop()!;
  expect(chosen).toContain("trim=end_frame=1,extractplanes=a,geq=");
  expect(chosen).toContain("mergeplanes=0x00102030:yuva420p10le");
  const render = (m: string) => frames(["-f", "lavfi", "-i", input,
    "-filter_complex", `[0:v]${[...chain, m].join(",")}[v]`, "-map", "[v]", "-pix_fmt", "yuva420p10le"]);
  expect(await render(chosen)).toEqual(await render(maskFilter(tf.mask!)));
});

it("keeps every 10-bit luma value while drawing opaque rounded corners once", async () => {
  const input = "nullsrc=s=160x96:r=1:d=1,format=yuva420p10le,geq=lum='64+mod(X+160*Y,876)':cb=512:cr=512:a=1023";
  const tf = resolveTransform({ id: "corners", transform: { x: 0, y: 0, scale: 1, rotation: 0,
    cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.2 } });
  const plain = transformChain(tf, 160, 96, { tenBit: true, opaque: true, name: () => "corner" });
  const canvas = smoothTransformStages(tf, 160, 96, { fps, startTime: 0, tenBit: true, source: { hasAlpha: false } });
  for (const filters of [plain, canvas.prepare]) {
    expect(filters.join(",")).toContain("trim=end_frame=1,extractplanes=a,geq=");
    expect(filters.join(",")).toContain("mergeplanes=0x00102030:yuva420p10le");
    const pixels = await ff("-f", "lavfi", "-i", input, "-filter_complex", `[0:v]${filters.join(",")}[v]`,
      "-map", "[v]", "-pix_fmt", "yuva420p10le", "-f", "rawvideo", "-");
    const luma = new Uint16Array(pixels.buffer, pixels.byteOffset, 160 * 96);
    expect(luma.every((value, i) => value === 64 + i % 876)).toBe(true);
  }
});

it.each([false, true])("leaves what is around a moving clip with a border and a shadow see-through (ten bits: %s)", async tenBit => {
  const input = `color=red:s=160x96:r=1:d=1,format=${tenBit ? "yuva420p10le" : "yuva420p"}`;
  for (const style of [{ borderWidth: 40 }, { shadow: { blur: 60, offsetX: 40 } }, { borderWidth: 40, shadow: true }]) {
    const tf = resolveTransform({ id: "edges", transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...style },
      keyframes: [{ time: 0, ease: "linear", transform: { scale: 0.5 } }, { time: 1, ease: "linear", transform: { scale: 1 } }] });
    const { prepare, animate } = smoothTransformStages(tf, 160, 96, { fps, startTime: 0, tenBit, constantAlpha: true, source: { width: 160, height: 96, hasAlpha: false } });
    const alpha = await ff("-f", "lavfi", "-i", input, "-filter_complex", `[0:v]${[...prepare, ...animate].join(",")},extractplanes=a,format=gray[v]`,
      "-map", "[v]", "-frames:v", "1", "-f", "rawvideo", "-");
    // The clip reaches from 40 to 120 across and from 24 to 72 down.
    const at = (x: number, y: number) => alpha[y * 160 + x]!;
    expect(at(80, 48)).toBeGreaterThan(252);
    for (const [x, y] of [[1, 1], [158, 1], [1, 94], [158, 94], [1, 48], [158, 48], [80, 1], [80, 94]] as const) expect(at(x, y), `${JSON.stringify(style)} at ${x}, ${y}`).toBe(0);
  }
});

it("keeps every 10-bit value of a picture while drawing its shadow, and of the mask after it", async () => {
  const input = "nullsrc=s=160x96:r=1:d=1,format=yuva420p10le,geq=lum='64+mod(X+160*Y,876)':cb='240+X':cr='560+Y':a=1023";
  for (const shadow of [true, { color: "#334455", blur: 40, offsetX: -20 }]) for (const mask of [undefined, { shape: "linear" as const, angle: 0, progress: 0.5, feather: 0, invert: false }]) {
    const tf = resolveTransform({ id: "shadow", mask, transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, shadow } });
    // `transformChain` hands on a layer with room for the shadow around it. Its mask covers that room too.
    const plain = [...transformChain(tf, 160, 96, { tenBit: true, opaque: true, name: () => "shadow" }), "crop=160:96"];
    const canvas = smoothTransformStages(tf, 160, 96, { fps, startTime: 0, tenBit: true, constantAlpha: true, source: { hasAlpha: false } });
    for (const filters of [plain, [...canvas.prepare, ...canvas.animate]]) {
      const pixels = await ff("-f", "lavfi", "-i", input, "-filter_complex", `[0:v]${filters.join(",")}[v]`,
        "-map", "[v]", "-pix_fmt", "yuva420p10le", "-f", "rawvideo", "-");
      const at = (plane: number, x: number, y: number, width: number) => pixels.readUInt16LE((plane + y * width + x) * 2);
      const off: string[] = [];
      // Half the picture is enough: with a mask, the other half is hidden.
      for (let y = 0; y < 96; y++) for (let x = 0; x < 78; x++) {
        if (at(0, x, y, 160) !== 64 + (x + 160 * y) % 876) off.push(`Y ${x},${y}: ${at(0, x, y, 160)}`);
      }
      // An older FFmpeg weighs a ten-bit layer's colours by how solid it is two rows further down, which spoils the last of them.
      for (let y = 0; y < 47; y++) for (let x = 0; x < 39; x++) {
        const u = at(160 * 96, x, y, 80), v = at(160 * 96 + 80 * 48, x, y, 80);
        if (u !== 240 + x || v !== 560 + y) off.push(`UV ${x},${y}: ${u},${v}`);
      }
      expect(off.slice(0, 3), `${off.length} of ${78 * 96 + 39 * 47}`).toEqual([]);
    }
  }
});

const REPEAT_ALPHA_RE = /split\[(\w+)a\]\[\1b\];\[\1b\]trim=end_frame=1,alphaextract,geq=lum='[^']+':i=nearest\[\1m\];\[\1a\]\[\1m\]alphamerge/;

/** Reference graph with the colour layer, and a canvas an older FFmpeg converts once, drawn on every tick of the colour source. */
function perFrameColour(graph: string) {
  const result = graph.replace(/^(color=c=[^;]*?),trim=end_frame=1,/gm, "$1,")
    .replace(/,tpad=stop_mode=clone:stop=\d+,select='lt\(round\(t\*1000000\),\d+\)'/g, "");
  expect(result).not.toContain("select='lt(round(t*1000000)");
  return result;
}

it("keeps moving pictures, padding, fades and translucent colour identical when drawing fixed masks once", async () => {
  const { project, timeline, clip, render } = fixture();
  clip.mask = { shape: "circle", radius: 0.47, feather: 0.12, invert: true };
  const top = makeTrack("video", "Tint", "tint");
  top.clips = [{ id: "box", kind: "color", timelineIn: 0.34, timelineOut: 1.01, enabled: true, color: "#ffc033", opacity: 0.58,
    mask: { shape: "rect", width: 0.7, height: 0.5, cornerRadius: 0.12, feather: 0.04, invert: false } }];
  timeline.tracks.push(top);
  const once = await render();
  expect(once.graph.match(/trim=end_frame=1,alphaextract,geq=/g)).toHaveLength(2);
  // Compare against genuine per-frame geq.
  const perFrameMask = (m: typeof clip.mask) => maskFilter(resolveTransform({ id: "ref", mask: m }).mask!);
  expect(once.graph).toMatch(/^color=c=.*tpad=stop_mode=clone:stop=/m);
  let perFrameGraph = perFrameColour(once.graph).replace(REPEAT_ALPHA_RE, perFrameMask(clip.mask));
  perFrameGraph = perFrameGraph.replace(REPEAT_ALPHA_RE, perFrameMask(top.clips[0]!.mask));
  expect(perFrameGraph).not.toContain("trim=end_frame=1");
  const refPath = path.join(dir, "ref-fixed-masks.txt");
  await fs.writeFile(refPath, perFrameGraph, "utf8");
  const refArgs = once.args.map(a => a === once.scriptPath ? refPath : a);
  expect(await frames(once.args)).toEqual(await frames(refArgs));

  // Without a constant-alpha guarantee, the clip still computes the mask once via multiply blend.
  project.media[0]!.hasAlpha = true;
  top.effects = [{ type: "grain", enabled: true, params: { amount: 0.1 } }];
  const varying = await render();
  expect(varying.graph).not.toMatch(/^color=c=.*tpad=stop_mode=clone:stop=/m);
  expect(varying.graph.match(/blend=all_mode=multiply/g)).toHaveLength(2);
  expect(varying.graph.match(/alphamerge=ts_sync_mode=nearest/g)).toHaveLength(2);
});

it("draws stationary masks once across audio/color/video effects, and a moving mask per frame only while it moves", async () => {
  const { timeline, clip, render } = fixture();
  clip.mask = { shape: "linear", angle: 12, progress: 0.55, feather: 0.03, invert: false };
  clip.effects = [
    { type: "compressor", enabled: true, params: { thresholdDb: -18 } },
    { type: "color", enabled: true, params: { contrast: 1.15, saturation: 1.1 } },
  ];
  timeline.tracks[0]!.effects = [
    { type: "loudnorm", enabled: true, params: { i: -16 } },
    { type: "vignette", enabled: true, params: { amount: 0.3 } },
  ];
  const once = await render();
  expect(once.graph).toContain("trim=end_frame=1,alphaextract,geq=");
  const perFrameMask = maskFilter(resolveTransform({ id: "ref", mask: clip.mask }).mask!);
  const refGraph = once.graph.replace(REPEAT_ALPHA_RE, perFrameMask);
  expect(refGraph).not.toContain("trim=end_frame=1");
  const refPath = path.join(dir, "ref-effects-mask.txt");
  await fs.writeFile(refPath, refGraph, "utf8");
  expect(await frames(once.args)).toEqual(await frames(once.args.map(a => a === once.scriptPath ? refPath : a)));

  clip.effects = [];
  timeline.tracks[0]!.effects = [];
  clip.keyframes = [
    { time: 0.3, transform: {}, mask: { progress: 0 }, ease: "linear" },
    { time: 0.6, transform: {}, mask: { progress: 1 }, ease: "linear" },
  ];
  // A moving mask is drawn per frame only between its keyframes; each hold is drawn once. The pictures are the same.
  const graph = await render();
  expect(graph.graph).toContain("enable='between(t,0.3,0.6)'");
  const moving = maskFilter(resolveTransform({ id: "ref", mask: clip.mask, keyframes: clip.keyframes }).mask!);
  const everyFrame = graph.graph.replace(/split=4\[(\w+)a\][\s\S]*?enable='between\(t,0\.3,0\.6\)'/, moving);
  expect(everyFrame).not.toContain("between(t,0.3,0.6)");
  const everyFramePath = path.join(dir, "ref-moving-mask.txt");
  await fs.writeFile(everyFramePath, everyFrame, "utf8");
  expect(await frames(graph.args)).toEqual(await frames(graph.args.map(a => a === graph.scriptPath ? everyFramePath : a)));
});

it("draws stationary masks once on split-screen transforms, borders, shadows, zooms, and transformed colour clips", async () => {
  const { timeline, clip, render } = fixture();
  // Shifted + scaled split-screen with rounded/feathered 1/3 rect mask + border.
  clip.transform = Transform.parse({ x: -0.25, y: 0.04, scale: 1.08, rotation: -3, borderWidth: 4 });
  clip.mask = { shape: "rect", x: 0.333, width: 1 / 3, height: 0.85, cornerRadius: 0.08, feather: 0.02, invert: false };
  const top = makeTrack("video", "Accent", "accent");
  top.clips = [{ id: "card", kind: "color", timelineIn: 0.25, timelineOut: 1.1, enabled: true, color: "#33aaff", opacity: 0.65,
    transform: Transform.parse({ x: 0.2, scale: 0.7, rotation: 4 }),
    mask: { shape: "circle", centerX: 0.7, centerY: 0.5, radius: 0.28, feather: 0.04, invert: false } }];
  timeline.tracks.push(top);

  const once = await render();
  expect(once.graph.match(/trim=end_frame=1,alphaextract,geq=/g)).toHaveLength(2);
  const clipRefMask = maskFilter(resolveTransform(clip).mask!);
  const cardRefMask = maskFilter(resolveTransform(top.clips[0]!).mask!);
  expect(once.graph).toMatch(/color=.*trim=end_frame=1.*perspective=.*tpad=stop_mode=clone/);
  let refGraph = perFrameColour(once.graph).replace(REPEAT_ALPHA_RE, clipRefMask);
  refGraph = refGraph.replace(REPEAT_ALPHA_RE, cardRefMask);
  expect(refGraph).not.toContain("trim=end_frame=1");
  const refPath = path.join(dir, "ref-transformed-masks.txt");
  await fs.writeFile(refPath, refGraph, "utf8");
  expect(await frames(once.args)).toEqual(await frames(once.args.map(a => a === once.scriptPath ? refPath : a)));

  // Keyframed full-canvas zoom (240x180 cropped to 16:9 -> 240x135) inside a stationary diagonal mask keeps exact pixels with 1-frame alphaextract.
  timeline.tracks.pop();
  clip.transform = Transform.parse({ cropTop: 0.125, cropBottom: 0.125 });
  clip.mask = { shape: "linear", angle: -18, progress: 0.6, feather: 0.03, invert: false };
  clip.keyframes = [
    { time: 0, transform: { scale: 1 }, ease: "linear" },
    { time: 1.4, transform: { scale: 1.12, x: -0.02 }, ease: "easeInOut" },
  ];
  const zoomOnce = await render();
  expect(zoomOnce.graph).toContain("trim=end_frame=1,alphaextract,geq=");
  const zoomRefMask = maskFilter(resolveTransform(clip).mask!);
  const zoomRefGraph = zoomOnce.graph.replace(REPEAT_ALPHA_RE, zoomRefMask);
  expect(zoomRefGraph).not.toContain("trim=end_frame=1");
  const zoomRefPath = path.join(dir, "ref-zoom-mask.txt");
  await fs.writeFile(zoomRefPath, zoomRefGraph, "utf8");
  expect(await frames(zoomOnce.args)).toEqual(await frames(zoomOnce.args.map(a => a === zoomOnce.scriptPath ? zoomRefPath : a)));

  // Keyframed pillarboxed zoom (moving transparent edges) under a stationary hard linear mask uses 1-frame multiply blend with exact pixels and timestamps.
  clip.transform = Transform.parse({});
  clip.mask = { shape: "linear", angle: 0, progress: 0.5, feather: 0, invert: false };
  const edgeZoom = await render();
  expect(edgeZoom.graph).toContain("trim=end_frame=1,alphaextract,geq=");
  expect(edgeZoom.graph).toContain("blend=all_mode=multiply");
  const edgeRefMask = maskFilter(resolveTransform(clip).mask!);
  const edgeRefGraph = edgeZoom.graph.replace(
    /split=3\[(\w+)a\]\[\1b\]\[\1c\];\[\1b\]alphaextract\[\1aa\];\[\1c\]trim=end_frame=1,alphaextract,geq=lum='[^']+':i=nearest\[\1m\];\[\1aa\]\[\1m\]blend=all_mode=multiply:eof_action=repeat\[\1am\];\[\1a\]\[\1am\]alphamerge=ts_sync_mode=nearest/,
    edgeRefMask,
  );
  expect(edgeRefGraph).not.toContain("trim=end_frame=1");
  const edgeRefPath = path.join(dir, "ref-edge-zoom-mask.txt");
  await fs.writeFile(edgeRefPath, edgeRefGraph, "utf8");
  expect(await frames(edgeZoom.args)).toEqual(await frames(edgeZoom.args.map(a => a === edgeZoom.scriptPath ? edgeRefPath : a)));
});

it.each([
  ["a movie", { rotation: 20 }], ["a movie with round corners", { rotation: 20, cornerRadius: 0.2 }], ["a movie with a border", { rotation: -7, borderWidth: 24 }],
  ["a movie with a shadow", { rotation: 5, shadow: true }], ["a colour", { rotation: 20 }],
])("leaves the edge of %s turned at an angle without colours of its own", async (name, transform) => {
  const { project, timeline, render } = fixture();
  // Grey over grey, so any colour comes from the edge.
  await ff("-y", "-f", "lavfi", "-i", "color=0xd0d0d0:s=240x180:r=30000/1001:d=2,format=yuv420p", "-c:v", "ffv1", path.join(dir, "grey.mkv"));
  project.media.push({ id: "grey", kind: "video", name: "Grey", path: "grey.mkv", width: 240, height: 180, fps, hasAlpha: false });
  const turned = Transform.parse({ scale: 0.6, ...transform }), grey = { kind: "color" as const, timelineIn: 0, timelineOut: 1.4, enabled: true, opacity: 1 };
  timeline.tracks[0]!.clips = [{ ...grey, id: "ground", color: "#606060" }];
  timeline.tracks.push({ ...makeTrack("video", "Over", "over"), clips: [name === "a colour" ? { ...grey, id: "turned", color: "#d0d0d0", transform: turned } : makeMediaClip("grey", 0, 1.4, 0, { transform: turned })] });
  const picture = await ff(...(await render()).args, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-");
  expect(new Set(picture.subarray(0, 160 * 90)).size, "the layer shows").toBeGreaterThan(1);
  const colours = picture.subarray(160 * 90);
  // FFmpeg rounds one level up on Intel and AMD processors, which nobody can see.
  expect(Math.min(...colours)).toBeGreaterThanOrEqual(name === "a colour" ? 127 : 128);
  expect(Math.max(...colours)).toBeLessThanOrEqual(name === "a colour" ? 129 : 128);
});

it.each([["", {}], [" with a border", { borderWidth: 24 }], [" with a shadow", { shadow: true }]])("leaves the edge of a clip%s that turns without colours of its own where FFmpeg has no perspective filter", async (_name, more) => {
  const tf = resolveTransform({ id: "turns", transform: Transform.parse({ scale: 0.6, ...more }), keyframes: [0, 80].map((rotation, time) => ({ time, transform: { rotation }, ease: "linear" as const })) });
  const grey = (color: string) => `color=${color}:s=160x90:r=10:d=1,format=yuv420p`;
  const pictures = await ff("-f", "lavfi", "-i", grey("0xd0d0d0"), "-filter_complex", `${grey("0x606060")}[ground];[0:v]${transformChain(tf, 160, 90).join(",")}[turns];[ground][turns]overlay=(W-w)/2:(H-h)/2[v]`,
    "-map", "[v]", "-f", "rawvideo", "-pix_fmt", "yuv420p", "-");
  const size = 160 * 90 * 3 / 2, colours = pictures.filter((_, i) => i % size >= 160 * 90);
  expect(pictures.length).toBe(10 * size);
  expect([colours.reduce((a, b) => Math.min(a, b)), colours.reduce((a, b) => Math.max(a, b))]).toEqual([128, 128]);
});

it("holds a filtered colour to exactly the same last frame around fractional cuts", async () => {
  const { timeline, render } = fixture();
  const top = makeTrack("video", "Tint");
  top.effects = [{ type: "saturation", enabled: true, params: { amount: 0.6 } }];
  timeline.tracks.push(top);
  // The source decides its length before the start is rounded to a project frame.
  for (const [start, count] of [[0.3, 12], [0.4, 12.2], [0.52, 12.94]] as const) {
    const timelineIn = range.start + start / fps;
    top.clips = [{ id: "tint", kind: "color", timelineIn, timelineOut: timelineIn + count / fps, enabled: true,
      color: "#ff0055", opacity: 0.65, transform: Transform.parse({ scale: 0.7, rotation: -5 }) }];
    const once = await render();
    expect(once.graph).toMatch(/trim=end_frame=1,(scale=[^;]*?,)?eq=.*rotate=.*tpad=stop_mode=clone/);
    const reference = path.join(dir, "ref-colour.txt");
    await fs.writeFile(reference, perFrameColour(once.graph));
    expect(await frames(once.args)).toEqual(await frames(once.args.map(a => a === once.scriptPath ? reference : a)));
  }
  const tint = top.clips[0]!;
  if (tint.kind !== "color") throw new Error("Expected a colour layer");
  tint.transform = Transform.parse({ scale: 0.7, shadow: true });
  expect((await render()).graph).not.toMatch(/^color=c=.*tpad=stop_mode=clone:stop=/m);
});

it("finishes static transform and stationary mask on frame 0 before looping a still or freeze frame", async () => {
  const { project, timeline, clip, render } = fixture();
  clip.freezeFrame = true;
  clip.transform = Transform.parse({ x: 0.18, y: -0.06, scale: 0.72, rotation: 6 });
  clip.mask = { shape: "circle", centerX: 0.6, centerY: 0.5, radius: 0.35, feather: 0.03, invert: false };
  const graph = await render();
  expect(graph.graph).toMatch(/perspective=.*geq=.*loop=loop=-1/);
  // Moving perspective + geq after loop must produce identical frames.
  const moved = graph.graph.replace(
    /(perspective=.*?geq=lum='p\(X,Y\)':a='[^']+':i=nearest),(loop=loop=-1:size=1:start=0,settb=AVTB,setpts=[^,]+,fps=[^,]+,trim=[^,]+,setpts=[^,]+)/,
    "$2,$1",
  );
  expect(moved).toMatch(/loop=loop=-1.*perspective=.*geq=/);
  const movedPath = path.join(dir, "ref-freeze-mask.txt");
  await fs.writeFile(movedPath, moved, "utf8");
  expect(await frames(graph.args)).toEqual(await frames(graph.args.map(a => a === graph.scriptPath ? movedPath : a)));

  // A still image (PNG with alpha) with static transform + stationary mask also finishes before looping.
  project.media.push({ id: "img", kind: "image", name: "Still", path: "mask.png", width: 120, height: 60, hasAlpha: true });
  timeline.tracks[0]!.clips = [makeMediaClip("img", 0, 1.4, 0.13, {
    transform: Transform.parse({ x: -0.1, y: 0.05, scale: 0.8 }),
    mask: { shape: "rect", x: 0.5, y: 0.5, width: 0.6, height: 0.6, cornerRadius: 0.1, feather: 0.02, invert: false },
  })];
  const stillGraph = await render();
  expect(stillGraph.graph).toMatch(/perspective=.*geq=.*loop=loop=-1/);
  const stillMoved = stillGraph.graph.replace(
    /(perspective=.*?geq=lum='p\(X,Y\)':a='[^']+':i=nearest),(loop=loop=-1:size=1:start=0,settb=AVTB,setpts=[^,]+,fps=[^,]+,trim=[^,]+,setpts=[^,[\n]+)/,
    "$2,$1",
  );
  expect(stillMoved).toMatch(/loop=loop=-1.*perspective=.*geq=/);
  const stillMovedPath = path.join(dir, "ref-still-mask.txt");
  await fs.writeFile(stillMovedPath, stillMoved, "utf8");
  expect(await frames(stillGraph.args)).toEqual(await frames(stillGraph.args.map(a => a === stillGraph.scriptPath ? stillMovedPath : a)));
});

it("draws 10-bit HDR stationary masks once in the full graph while preserving exact frames and timestamps", async () => {
  const { project, timeline, clip } = fixture();
  project.media[0]!.color = { hdr: "hlg", primaries: "bt2020", transfer: "arib-std-b67", bitDepth: 10 };
  clip.transform = Transform.parse({ x: -0.15, scale: 0.9, rotation: 3 });
  clip.mask = { shape: "circle", centerX: 0.5, centerY: 0.5, radius: 0.4, feather: 0.04, invert: false };
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true, outputHdr: "hlg" });
  graphs.push(graph);
  expect(graph.graph).toContain("trim=end_frame=1,extractplanes=a,geq=");
  expect(graph.graph).toContain("mergeplanes=0x00102030:yuva420p10le");
  const refMask = maskFilter(resolveTransform(clip).mask!);
  const refGraph = graph.graph.replace(
    /split\[(\w+)a\]\[\1b\];\[\1a\]extractplanes=y\+u\+v\+a\[\1y\]\[\1u\]\[\1v\]\[\1aa\];\[\1b\]trim=end_frame=1,extractplanes=a,geq=lum='[^']+':i=nearest\[\1m\];\[\1aa\]\[\1m\]blend=all_mode=normal:all_opacity=0:eof_action=repeat\[\1am\];\[\1y\]\[\1u\]\[\1v\]\[\1am\]mergeplanes=0x00102030:yuva420p10le/,
    refMask,
  );
  expect(refGraph).not.toContain("trim=end_frame=1");
  const refPath = path.join(dir, "ref-hdr-mask.txt");
  await fs.writeFile(refPath, refGraph, "utf8");
  expect(await frames(graph.args)).toEqual(await frames(graph.args.map(a => a === graph.scriptPath ? refPath : a)));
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

/**
 * A caption with frosted glass, there from 0.3 to 0.9 s. The caption renderer's mask is supplied directly so this
 * exercises the real compositor without starting Chrome.
 */
function frosted(fades: captions.CaptionBlurEntry["fades"] = []) {
  const { timeline, render } = fixture();
  const track = makeTrack("caption", "Captions", "captions");
  track.clips = [{ id: "c", kind: "caption", timelineIn: 0.5, timelineOut: 1.1, text: "Caption", enabled: true }];
  timeline.tracks.push(track);
  const maskFile = path.join(dir, "mask.png");
  vi.spyOn(captions, "resolveCaptionRenderer").mockReturnValue({ renderer: "chrome", chromePath: "unused" });
  vi.spyOn(captions, "renderChromeCaptions").mockResolvedValue({ clipCount: 1, overlays: [], concatTracks: [],
    blurs: [{ maskFile, box: { x: 20, y: 14, width: 120, height: 60 }, sigma: 8, start: 0.3, end: 0.9, fades }] });
  return render();
}

it("holds a frosted caption's single PNG for its entire window, including a late start", async () => {
  const maskFile = path.join(dir, "mask.png");
  const graph = await frosted();
  expect(graph.args).not.toContain("-loop");
  const before = [...graph.args];
  const rate = before.lastIndexOf("-framerate", before.indexOf(maskFile));
  expect(rate).toBeGreaterThanOrEqual(0);
  before.splice(rate, 0, "-loop", "1", "-t", String(range.end - range.start));
  expect(await frames(graph.args)).toEqual(await frames(before));
});

it("fades a frosted caption's glass on the frames the caption fades, and changes no other", async () => {
  const held = await frames((await frosted()).args);
  const faded = await frames((await frosted([{ start: 0.3, end: 0.4, opacity: 0.25 }, { start: 0.8, end: 0.9, opacity: 0.5 }])).args);
  expect(faded.flatMap((frame, i) => frame === held[i] ? [] : [i])).toEqual([9, 10, 11, 24, 25, 26]);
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
