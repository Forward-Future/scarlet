import fs from "node:fs";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, makeMediaClip, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import * as ffmpeg from "./exec.js";
import { buildFilterGraph, makeProxy, renderFullCached, resolveFfmpeg, runCapture, segmentKey, transitionPackStamps, webmAlphaPacks, type GraphOptions, type SegmentKeyOptions } from "./index.js";

const size = 64;
let root: string, media: string, library: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "scarlet-webm-alpha-"));
  media = join(root, "projects", "one", "media");
  library = join(root, "transitions");
  await mkdir(media, { recursive: true });
  await mkdir(library);
  const make = (source: string, ...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-nostdin", "-f", "lavfi", "-i", source, ...args]);
  await make("color=c=blue:s=64x64:r=30:d=8", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", join(media, "camera.mp4"));
  // A second of green with its left half see-through.
  const swipe = "color=c=#00ff00:s=64x64:r=30:d=1,format=yuva420p,geq=lum='p(X,Y)':cb='p(X,Y)':cr='p(X,Y)':a='if(lt(X,W/2),0,255)'";
  for (const [name, encoder] of [["vp8", "libvpx"], ["vp9", "libvpx-vp9"]] as const) {
    await make(swipe, "-c:v", encoder, "-deadline", "realtime", "-cpu-used", "8", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0", "-b:v", "1M", join(media, `${name}.webm`));
  }
  // The same green, all of it solid, as an earlier build drew the WebMs.
  await make("color=c=#00ff00:s=64x64:r=30:d=1,format=rgba", "-c:v", "png", join(media, "solid.mov"));
});
afterAll(() => rm(root, { recursive: true, force: true }));
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); });

const camera: MediaAsset = { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", hash: "camera", duration: 8, fps: 30, width: size, height: size, hasAudio: false, hasAlpha: false };
const graphic = (path: string): MediaAsset => ({ id: "sticker", kind: "graphic", name: "Sticker", path, hash: "sticker", duration: 1, fps: 30, width: size, height: size, hasAudio: false, hasAlpha: true });
const projectWith = (...assets: MediaAsset[]) => ({ ...createProject("Stickers", { width: size, height: size, fps: 30, aspect: "custom" }), media: [camera, ...assets] });
const swipeAt = (join: number, end: number) => [makeMediaClip("camera", 0, join, 0, { id: "first" }), makeMediaClip("camera", join, end, join, { id: "second",
  transitionIn: { type: "pack", duration: 1, direction: "left", packId: "txp_swipe", packName: "Swipe", packMode: "alpha" } })];
const edit = (footage: MediaClip[], over: MediaClip[] = []): Timeline => ({ version: "draft", parent: null, projectId: "one", name: "Main", background: "#000000", markers: [],
  tracks: [footage, over].map((clips, i) => ({ id: `v${i + 1}`, kind: "video" as const, name: `v${i + 1}`, muted: false, hidden: false, clips })) });

/** What the left and the right half of a picture show. */
const halves = (rgb: Buffer) => [16, 48].map(x => {
  const [r, g, b] = rgb.subarray((32 * size + x) * 3) as unknown as [number, number, number];
  return g > 200 && b < 60 ? "green" : b > 200 && g < 60 ? "camera" : `${r},${g},${b}`;
});
async function shown(assets: MediaAsset[], timeline: Timeline, at: number, options?: Partial<GraphOptions>) {
  const graph = await buildFilterGraph(projectWith(...assets), timeline, { start: at, end: at + 1 / 30 }, { mediaRoot: media, pictureOnly: true, ...options });
  try {
    return halves((await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])).stdout);
  } finally { await graph.cleanup(); }
}
/** The WebM over the camera from its start and from inside it. */
const asSticker = async (path: string) => [
  await shown([graphic(path)], edit([makeMediaClip("camera", 0, 4, 0)], [makeMediaClip("sticker", 0, 1, 1)]), 1),
  await shown([graphic(path)], edit([makeMediaClip("camera", 0, 4, 0)], [makeMediaClip("sticker", 0.3, 1, 1)]), 1.2),
];

const seeThrough = [["camera", "green"], ["camera", "green"]];

it.each(["vp8", "vp9"])("shows the footage through a see-through %s WebM laid over it", async codec => {
  expect(await asSticker(`${codec}.webm`)).toEqual(seeThrough);
});

it.each(["vp8", "vp9"])("keeps a see-through %s WebM see-through in its preview copy", async codec => {
  await makeProxy(join(media, `${codec}.webm`), join(media, `${codec}-copy.mov`), { height: size, preserveAlpha: true });
  expect(await asSticker(`${codec}-copy.mov`)).toEqual(seeThrough);
});

it.each(["vp8", "vp9"])("shows both shots through a see-through %s WebM transition", async codec => {
  const options = { transitionPacks: { txp_swipe: join(media, `${codec}.webm`) } };
  // As it starts, and partway through it from a section that starts there.
  expect([await shown([], edit(swipeAt(2, 4)), 1.5, options), await shown([], edit(swipeAt(2, 4)), 2.2, options)]).toEqual(seeThrough);
});

it("draws again only the sections of an export that show one", async () => {
  // The file in its place as an earlier build drew it, solid, under the name its sections had then.
  const use = async (from: string, extension: string) => {
    await rm(library, { recursive: true });
    await mkdir(library);
    await runCapture(resolveFfmpeg(), ["-v", "error", "-i", join(media, from), "-c", "copy", join(library, `txp_swipe${extension}`)]);
    await writeFile(join(library, "index.json"), JSON.stringify([{ id: "txp_swipe", path: `txp_swipe${extension}` }]));
    const output = join(root, `out${extension}.mp4`);
    const { rendered, reused } = await renderFullCached(projectWith(graphic(from)), edit(swipeAt(2, 8), [makeMediaClip("sticker", 0, 1, 5)]), join(root, "sections"), output,
      { mediaRoot: media, quality: "preview", hwaccel: "none", segmentSeconds: 1 });
    const at = async (time: number) => halves((await runCapture(resolveFfmpeg(), ["-v", "error", "-ss", String(time), "-i", output, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])).stdout);
    return { rendered, reused, transition: await at(2.2), sticker: await at(5.5) };
  };
  expect(await use("solid.mov", ".mov")).toEqual({ rendered: 8, reused: 0, transition: ["green", "green"], sticker: ["green", "green"] });
  expect(await use("vp9.webm", ".webm")).toEqual({ rendered: 3, reused: 5, transition: ["camera", "green"], sticker: ["camera", "green"] });
});

it("keeps the sections cached with any other see-through file or WebM", () => {
  // Every section was drawn again once, when they all took one colour space. This is about what else sets one apart.
  const formats = [{ quality: "preview" as const, height: 540, encoder: "libx264", allowProxy: true }, { quality: "delivery" as const, height: 1080, encoder: "libx264", pictureOnly: true }]
    .map(format => ({ ...format, previousSectionColor: true, previousColors: true }));
  /** Which of the previous renderer's files still stand: a preview's section and a delivery's picture. */
  const kept = (asset: Partial<MediaAsset>, previous: string[], before?: { previousClipSound: true }) => {
    const project = { ...createProject("AlphaKeys", { width: 1920, height: 1080, fps: 30 }), media: [{ kind: "video" as const, hash: asset.id, hasAudio: false, height: 1080, width: 1920, fps: 30, duration: 10, ...asset } as MediaAsset] };
    return formats.map(format => segmentKey(project, edit([makeMediaClip(asset.id!, 0, 4, 0, { id: "clip" })]), { start: 0, end: 4 }, { ...format, ...before })).map((key, i) => key === previous[i]);
  };
  const sticker = [{ id: "sticker", name: "sticker", kind: "graphic", path: "sticker.webm", hasAlpha: true },
    ["cc482c4f40db539066f0a159f9cdc5bf8623715e071a412007bbb305c93fcfba", "ea8e511bfb252e70a5900f9060b6d1e29a7a7f59c0502a307fe72e42ee6f9190"]] as const;
  expect(kept(sticker[0], [...sticker[1]])).toEqual([false, false]);
  expect(kept({ id: "title", name: "title", kind: "graphic", path: "title.mov", hasAlpha: true },
    ["78f5689d74fea8c4937e0c3cb0529c51ac45cd32676741a2e97d3dd2b52850c7", "bbd7b189b9b6195da7e2db0739d8fea3a0798aeb9f035a89f474c8d75cfbbef0"])).toEqual([true, true]);
  expect(kept({ id: "screen", name: "screen", path: "screen.webm", hasAlpha: false },
    ["bb6df66918ec57010f7f7e6732a81e2929272d9bc745742e44feec6ef3e0218e", "d1d2d20b103dcdd9e96cfb453500b1455bef3480068833cc311e6c0c2cab85a4"])).toEqual([true, true]);
  // An export that the update interrupted is still checked by the key it was queued with, which said nothing of either.
  expect(kept(sticker[0], [...sticker[1]], { previousClipSound: true })).toEqual([true, true]);
  const swipe = (format: SegmentKeyOptions) => segmentKey(createProject("AlphaKeys", { width: 1920, height: 1080, fps: 30 }), edit(swipeAt(2, 4)), { start: 0, end: 4 }, format);
  for (const format of formats) {
    expect(swipe({ ...format, webmPacks: ["txp_swipe"] })).not.toBe(swipe(format));
    expect(swipe({ ...format, webmPacks: ["txp_swipe"], previousClipSound: true })).toBe(swipe(format));
  }
});

it("says that an FFmpeg without libvpx plays one solid", async () => {
  vi.spyOn(ffmpeg, "ffmpegDecoders").mockResolvedValue(new Set(["vp8", "vp9"]));
  const graph = await buildFilterGraph(projectWith(graphic("vp9.webm")), edit([], [makeMediaClip("sticker", 0, 1, 0)]), { start: 0, end: 1 }, { mediaRoot: media, pictureOnly: true });
  await graph.cleanup();
  expect(graph.args).not.toContain("libvpx-vp9");
  expect(graph.warnings).toEqual([expect.stringContaining("transparency")]);
});

it("caches transitions/index.json by resolved path and stat, invalidates on change or deletion, and bounds cache size", async () => {
  const base = await mkdtemp(join(tmpdir(), "scarlet-txp-cache-"));
  try {
    const makeLib = async (name: string, packs: unknown) => {
      const libRoot = join(base, name);
      const txDir = join(libRoot, "transitions");
      const mediaA = join(libRoot, "projects", "a", "media");
      const mediaB = join(libRoot, "projects", "b", "media");
      await mkdir(txDir, { recursive: true });
      await mkdir(mediaA, { recursive: true });
      await mkdir(mediaB, { recursive: true });
      const indexPath = join(txDir, "index.json");
      await writeFile(indexPath, JSON.stringify(packs));
      return { libRoot, txDir, mediaA, mediaB, indexPath };
    };

    const first = await makeLib("lib-0", [{ id: "txp_a", path: "a.webm" }]);
    const moves = [{ type: "pack" as const, packId: "txp_a", packMode: "alpha" as const }];
    const reads = vi.spyOn(fs, "readFileSync");
    syncBuiltinESMExports();
    const indexReads = (p: string) => reads.mock.calls.filter(([arg]) => String(arg) === p).length;

    // Two different projects share the single cache entry, and back-to-back calls read index.json once.
    expect(webmAlphaPacks(moves, first.mediaA)).toEqual(["txp_a"]);
    expect(transitionPackStamps(moves, first.mediaA)).toEqual([["txp_a", null]]);
    expect(webmAlphaPacks(moves, first.mediaB)).toEqual(["txp_a"]);
    expect(transitionPackStamps(moves, first.mediaB)).toEqual([["txp_a", null]]);
    expect(indexReads(first.indexPath)).toBe(1);

    // Updating index.json invalidates immediately.
    await writeFile(first.indexPath, JSON.stringify([{ id: "txp_a", path: "a.mov" }]));
    expect(webmAlphaPacks(moves, first.mediaA)).toEqual([]);
    expect(indexReads(first.indexPath)).toBe(2);

    // Deleting clears cache without caching a negative result; recreating is picked up immediately.
    await unlink(first.indexPath);
    expect(webmAlphaPacks(moves, first.mediaA)).toEqual([]);
    expect(indexReads(first.indexPath)).toBe(2);
    await writeFile(first.indexPath, JSON.stringify([{ id: "txp_a", path: "recreated.webm" }]));
    expect(webmAlphaPacks(moves, first.mediaA)).toEqual(["txp_a"]);
    expect(indexReads(first.indexPath)).toBe(3);

    // Filling 16 additional distinct index paths evicts the oldest entry (first).
    for (let i = 1; i <= 16; i++) {
      const other = await makeLib(`lib-${i}`, [{ id: "txp_a", path: `p${i}.webm` }]);
      expect(webmAlphaPacks(moves, other.mediaA)).toEqual(["txp_a"]);
    }
    expect(webmAlphaPacks(moves, first.mediaA)).toEqual(["txp_a"]);
    expect(indexReads(first.indexPath)).toBe(4);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
