import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Effect, type MediaClip, type Project } from "@scarlet/timeline";
import { buildFilterGraph, canZscale, makeProxy, probeMedia, probeToAssetFields, resolveFfmpeg, runCapture } from "./index.js";

const width = 320, height = 180, fps = 10, bars = "smptehdbars=s=1280x720:r=10:d=1,format=yuv420p";
const named = "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
let dir: string, project: Project;

const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-small-picture-"));
  project = createProject("Small picture", { width, height, fps });
  const add = async (id: string, path: string) => { project.media.push({ id, name: id, kind: "video", path, ...probeToAssetFields(await probeMedia(path)) }); };
  const recording = async (id: string, filters: string[], ...tags: string[]) => {
    const path = join(dir, id + ".mkv");
    await ff("-f", "lavfi", "-i", bars, "-vf", [named, ...filters].join(","), "-c:v", "ffv1", ...tags, path);
    await add(id, path);
  };
  await recording("plain", []);
  await recording("log", ["format=yuv422p10le"]);
  const stored = (matrix: string, range: string, format: string, name = matrix) =>
    [`scale=in_color_matrix=bt709:out_color_matrix=${matrix}:out_range=${range}:flags=bicubic+accurate_rnd+full_chroma_int`, `format=${format}`, `setparams=range=${range}:colorspace=${name}`];
  // From FFmpeg 7 on an encoder is told so too, or the file gets the video's range.
  await recording("full", stored("bt709", "pc", "yuv420p"), "-color_range", "pc");
  await recording("older", stored("bt601", "tv", "yuv420p", "smpte170m"));
  await recording("wide", stored("bt2020", "tv", "yuv420p10le", "bt2020nc"));
  if (await canZscale()) {
    await recording("hdr", ["zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt2020:t=arib-std-b67:m=bt2020nc:r=tv:npl=203,format=yuv420p10le"],
      "-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc");
  }
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const grade: Effect[] = [{ type: "saturation", params: { amount: 1.3 }, enabled: true }, { type: "contrast", params: { amount: 1.15 }, enabled: true }];
/** What each recording is called, its file, its effects, and the file whose colours it has to come out in. */
const footage: [string, string, Effect[], string?][] = [
  ["HDR", "hdr", []], ["graded HDR", "hdr", grade], ["graded", "plain", grade],
  ["full-range", "full", [], "plain"], ["Rec. 601", "older", [], "plain"], ["graded Rec. 2020", "wide", grade, "plain"],
  ["camera Log", "log", [{ type: "fromLog", params: { curve: "slog3", gamut: "sgamut3cine" }, enabled: true }]],
];
const shapes: [string, Partial<MediaClip>][] = [
  ["filling the picture", {}],
  ["cropped, mirrored and as a card", { transform: { scale: .6, x: .1, y: -.05, cropLeft: .1, cropTop: .2, flipX: true, cornerRadius: .1 } as MediaClip["transform"] }],
  ["while it zooms", { keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 1, transform: { scale: 1.2 }, ease: "linear" }] as MediaClip["keyframes"] }],
];
// It does nothing to a picture, but isn't a matter of a pixel's own colour, so the colours come first as they always did.
const nothing: Effect = { type: "blur", params: { radius: 0 }, enabled: true };

async function draw(id: string, clip: Partial<MediaClip>, size = { width, height }) {
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip(id, 0, 1, 0, clip)];
  const graph = await buildFilterGraph({ ...project, settings: { ...project.settings, ...size } } as Project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true });
  try {
    return { recipe: graph.graph, pixels: await ff(...graph.args, "-frames:v", "3", "-r", String(fps), "-pix_fmt", "yuv420p", "-f", "rawvideo", "-") };
  } finally { await graph.cleanup(); }
}
/** Whether a recipe makes the picture small before it converts or grades it. */
const shrinksFirst = (recipe: string) => recipe.search(/scale=w=/) < recipe.search(/zscale=|lut3d=|eq=|hue=|scale=in_color_matrix/);

describe.each(footage)("a large %s recording", (_kind, id, effects, like = id) => {
  it.each(shapes)("gets its colours on the small picture, and keeps them, %s", async (_shape, clip) => {
    if (!project.media.some(asset => asset.id === id)) return;
    const now = await draw(id, { ...clip, effects }), before = await draw(like, { ...clip, effects: [...effects, nothing] });
    expect(shrinksFirst(now.recipe)).toBe(true);
    if (like === id) expect(shrinksFirst(before.recipe)).toBe(false);
    expect(now.pixels.length).toBe(3 * width * height * 1.5);
    expect(before.pixels.length).toBe(now.pixels.length);
    // As the video stores it, each plane by itself. FFmpeg spreads what it rounds off over the pixels, and in RGB a single
    // level of a colour makes two and more.
    for (const [plane, from, across, down] of [["Y", 0, width, height], ["U", width * height, width / 2, height / 2], ["V", width * height * 1.25, width / 2, height / 2]] as const) {
      // Near an edge a pixel of the small picture holds two colours of the large one, and comes out a little different.
      const near = 6 * across / width, reach = Array.from({ length: near }, (_, i) => i + 1).flatMap(step => [step, -step, across * step, -across * step]);
      let even = 0, most = 0;
      for (let y = near; y < down - near; y++) for (let x = near; x < across - near; x++) {
        const at = from + y * across + x;
        if (reach.some(step => Math.abs(before.pixels[at + step]! - before.pixels[at]!) > 1)) continue;
        even++;
        most = Math.max(most, Math.abs(now.pixels[at]! - before.pixels[at]!));
      }
      expect(even, plane).toBeGreaterThan(across * down * .2);
      expect(most, plane).toBeLessThanOrEqual(3);
    }
  });
});

it("leaves a picture's own size, a grade of a part of it and a preview copy as they were", async () => {
  const full = { width: 1280, height: 720 }, part: Effect = { type: "grade", params: { exposure: .5, mask: { shape: "rect", box: [.3, .2, .8, .7], feather: 0 } }, enabled: true };
  expect(shrinksFirst((await draw("plain", { effects: grade }, full)).recipe)).toBe(false);
  expect(shrinksFirst((await draw("plain", { effects: [part] })).recipe)).toBe(false);
  // Half as wide and high is a quarter of the pixels, and a little under full size isn't worth another order.
  expect(shrinksFirst((await draw("plain", { effects: grade }, { width: 640, height: 360 })).recipe)).toBe(true);
  expect(shrinksFirst((await draw("plain", { effects: grade }, { width: 960, height: 540 })).recipe)).toBe(false);

  const copy = join(dir, "plain-copy.mp4");
  await makeProxy(join(dir, "plain.mkv"), copy, { height: 360, hwaccel: "none" });
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip("plain", 0, 1, 0, { effects: grade })];
  const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true, pictureSource: async () => ({ file: copy, start: 0 }) });
  expect(graph.args).toContain(copy);
  expect(shrinksFirst(graph.graph)).toBe(false);
  await graph.cleanup();
});
