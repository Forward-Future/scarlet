import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type ColorClip, type Project, type Timeline } from "@scarlet/timeline";
import { buildFilterGraph, detectMediaKind, makeProxy, probeMedia, probeToAssetFields, renderFullCached, resolveFfmpeg, resolveFfprobe, runCapture } from "./index.js";

/** Every file here shows this one colour. */
const colour = [192, 48, 32] as const;
const flat = "color=c=0xC03020:r=10:d=1";
const label = "tv,bt709,bt709,bt709";
let dir: string;
const ff = async (...args: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error", ...args])).stdout;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-section-color-"));
  // Before FFmpeg 7 a conversion doesn't name what it made.
  const movie = (name: string, size: string, range: "tv" | "pc", matrix: string, named = true, raw?: string) => ff("-f", "lavfi", "-i", `${flat}:s=${size},format=gbrp`,
    "-vf", `scale=out_range=${range}:out_color_matrix=${matrix},format=${raw ?? "yuv420p"},setparams=` + (named ? `range=${range}:colorspace=${matrix === "bt601" ? "smpte170m" : matrix}:color_primaries=bt709:color_trc=bt709` :
      "range=unknown:colorspace=unknown:color_primaries=unknown:color_trc=unknown"), ...(raw ? ["-c:v", "rawvideo"] : ["-c:v", "libx264", "-qp", "4"]), path.join(dir, name));
  await movie("camera.mp4", "320x180", "tv", "bt709");
  await movie("full.mp4", "320x180", "pc", "bt709");
  await movie("older.mp4", "320x180", "tv", "bt601");
  // Players read a file that names no colour as BT.709 when it is HD, and as BT.601 below that.
  await movie("unnamed.mp4", "1280x720", "tv", "bt709", false);
  await movie("unnamed-copy.mp4", "320x180", "tv", "bt709", false);
  await movie("unnamed-small.mp4", "320x180", "tv", "bt601", false);
  // A capture card's AVI keeps its colours packed together, and names none.
  await movie("unnamed-packed.avi", "1280x720", "tv", "bt709", false, "yuyv422");
  await movie("unnamed-paired.avi", "1280x720", "tv", "bt709", false, "nv12");
  await ff("-f", "lavfi", "-i", `${flat}:s=320x180`, "-frames:v", "1", path.join(dir, "photo.png"));
  for (const kind of ["png", "bmp", "tiff"]) await ff("-f", "lavfi", "-i", `${flat}:s=320x180`, "-filter_complex", "split[a][b];[b]palettegen[c];[a][c]paletteuse", "-frames:v", "1", path.join(dir, `palette.${kind}`));
  await ff("-f", "lavfi", "-i", `${flat}:s=320x180,format=gbrp`, "-vf", "scale=out_range=pc:out_color_matrix=bt601,format=yuvj420p", "-frames:v", "1", "-q:v", "1", path.join(dir, "photo.jpg"));
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function fixture(...names: string[]) {
  const project = createProject("Colour", { width: 160, height: 90, fps: 10 });
  for (const name of new Set(names)) {
    const probe = await probeMedia(path.join(dir, name));
    project.media.push({ id: name, name, path: name, hash: "h-" + name, kind: detectMediaKind(probe), ...probeToAssetFields(probe), previewClock: probe.previewClock });
  }
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = names.map((name, i) => makeMediaClip(name, 0, 1, i));
  return { project, timeline };
}

/** How far each second of an export is from `colour`, by the file's own labels, and the labels of its sections. */
async function exported(project: Project, timeline: Timeline, seconds: number) {
  const out = path.join(dir, `${project.id}.mp4`);
  const { segments } = await renderFullCached(project, timeline, path.join(dir, project.id), out, { mediaRoot: dir, quality: "delivery", hwaccel: "none", segmentSeconds: 1 });
  const labels: string[] = [], off: number[] = [];
  for (const { file } of segments) {
    labels.push((await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries",
      "stream=color_range,color_space,color_transfer,color_primaries", "-of", "csv=p=0", file])).stdout.toString().trim());
  }
  const pixels = await ff("-i", out, "-vf", "crop=16:16,scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "-");
  for (let i = 0; i < seconds; i++) off.push(Math.max(...colour.map((v, c) => Math.abs(v - pixels[(i * 10 + 5) * 3 + c]!))));
  return { labels, off };
}

it("draws and labels every section of an export in one colour space, whatever its footage is in", async () => {
  const names = ["camera.mp4", "full.mp4", "older.mp4", "photo.jpg", "photo.png", "palette.png", "palette.bmp", "palette.tiff", "unnamed.mp4", "unnamed-small.mp4", "unnamed-packed.avi", "unnamed-paired.avi"];
  // An export is read by its first section's label, so each kind of footage opens one.
  for (let i = 0; i < names.length; i++) {
    const order = [...names.slice(i), ...names.slice(0, i)];
    const { project, timeline } = await fixture(...order);
    const { labels, off } = await exported(project, timeline, order.length);
    expect(order.map((name, n) => `${name} ${labels[n]}`)).toEqual(order.map(name => `${name} ${label}`));
    expect(Math.max(...off), order.map((name, n) => `${name} ${off[n]}`).join(", ")).toBeLessThanOrEqual(4);
  }
});

it("draws colour cards and a coloured background in the colours asked for", async () => {
  const { project, timeline } = await fixture("camera.mp4");
  const card: ColorClip = { id: "card", kind: "color", timelineIn: 1, timelineOut: 2, color: "#C03020", opacity: 1, enabled: true };
  timeline.background = "#C03020";
  timeline.tracks[0]!.clips = [makeMediaClip("camera.mp4", 0, 1, 0), card, makeMediaClip("camera.mp4", 0, 1, 3)];
  const { labels, off } = await exported(project, timeline, 4);
  expect(new Set(labels)).toEqual(new Set([label]));
  expect(Math.max(...off), `footage ${off[0]}, card ${off[1]}, background ${off[2]}, footage ${off[3]}`).toBeLessThanOrEqual(3);
  // White is the whole of the range, with no colour in it.
  for (const [background, clips] of [["#FFFFFF", []], ["#000000", [{ ...card, color: "#FFFFFF", timelineIn: 0, timelineOut: 1 }]]] as const) {
    timeline.background = background;
    timeline.tracks[0]!.clips = [...clips];
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true });
    try { expect([...new Set(await ff(...graph.args, "-frames:v", "1", "-pix_fmt", "yuv444p", "-f", "rawvideo", "-"))]).toEqual([235, 128]); }
    finally { await graph.cleanup(); }
  }
});

it("reads footage that names no colour as players do, beside footage that does and from its preview copy", async () => {
  for (const order of [["camera.mp4", "unnamed.mp4"], ["unnamed.mp4", "camera.mp4"]]) for (const copy of [undefined, "unnamed-copy.mp4"]) {
    const { project, timeline } = await fixture(...order);
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 2 }, { mediaRoot: dir, pictureOnly: true,
      pictureSource: async asset => copy && asset.id === "unnamed.mp4" ? { file: path.join(dir, copy), start: 0 } : undefined });
    try {
      expect(graph.inputs).toEqual(order.map(name => path.join(dir, name === "unnamed.mp4" && copy ? copy : name)));
      const pixels = await ff(...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-");
      const seen = order.map((_, i) => [...pixels.subarray((i * 10 + 5) * 160 * 90 * 3).subarray(0, 3)]);
      for (const pixel of seen) expect(Math.max(...colour.map((v, c) => Math.abs(v - pixel[c]!))), `${order} ${seen.join(" | ")}`).toBeLessThanOrEqual(3);
    } finally { await graph.cleanup(); }
  }
});

it("keeps a see-through graphic's colours in its preview copy, whatever the file names or keeps them in", async () => {
  const graphic = (name: string, filter: string, ...codec: string[]) => ff("-f", "lavfi", "-i", `${flat}:s=320x180,format=gbrap`, "-vf", filter, "-c:v", ...codec, path.join(dir, name));
  const proRes = (name: string, matrix: string, tag: string) => graphic(name, `scale=out_range=tv:out_color_matrix=${matrix},format=yuva444p10le,setparams=colorspace=${tag}:color_primaries=${tag}:color_trc=${tag}`, "prores_ks", "-profile:v", "4444");
  await proRes("title.mov", "bt709", "bt709");
  await proRes("title-older.mov", "bt601", "smpte170m");
  await proRes("title-unnamed.mov", "bt601", "unknown");
  await graphic("title-rgb.mov", "format=argb", "qtrle");
  for (const name of ["title.mov", "title-older.mov", "title-unnamed.mov", "title-rgb.mov"]) {
    const { project, timeline } = await fixture(name);
    const copy = path.join(dir, `copy-${name}`);
    await makeProxy(path.join(dir, name), copy, { height: 90, preserveAlpha: true });
    for (const file of [path.join(dir, name), copy]) {
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true, pictureSource: async () => file === copy ? { file, start: 0 } : undefined });
      try {
        expect(graph.inputs).toEqual([file]);
        const pixel = [...(await ff(...graph.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-")).subarray(0, 3)];
        expect(Math.max(...colour.map((v, c) => Math.abs(v - pixel[c]!))), `${path.basename(file)} ${pixel}`).toBeLessThanOrEqual(5);
      } finally { await graph.cleanup(); }
    }
  }
});

it("says in full that the preview copy of HD footage is BT.709, as Chromium reads a small picture that doesn't as BT.601", async () => {
  await ff("-i", path.join(dir, "unnamed.mp4"), "-c", "copy", "-bsf:v", "h264_metadata=matrix_coefficients=1", path.join(dir, "matrix.mp4"));
  await ff("-f", "lavfi", "-i", `${flat}:s=1280x720`, "-pix_fmt", "rgb24", "-c:v", "qtrle", path.join(dir, "animation.mov"));
  const names = async (file: string) => (await runCapture(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries",
    "stream=color_space,color_transfer,color_primaries", "-of", "csv=p=0", file])).stdout.toString().trim();
  expect(await names(path.join(dir, "matrix.mp4"))).toBe("bt709,unknown,unknown");
  for (const name of ["unnamed.mp4", "unnamed-packed.avi", "matrix.mp4", "animation.mov"]) {
    const copy = path.join(dir, `copy-${name}.mp4`);
    await makeProxy(path.join(dir, name), copy, { height: 90 });
    expect(`${name} ${await names(copy)}`).toBe(`${name} bt709,bt709,bt709`);
    const pixel = [...await ff("-i", copy, "-frames:v", "1", "-vf", "crop=16:16,scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "-")];
    // Taken apart and made small in one step, colours stored packed together end up a level further off on Intel and AMD processors.
    expect(Math.max(...colour.map((v, c) => Math.abs(v - pixel[c]!))), `${name} ${pixel}`).toBeLessThanOrEqual(name === "unnamed-packed.avi" ? 4 : 3);
  }
  // Smaller footage is read as BT.601, by its size too.
  await makeProxy(path.join(dir, "unnamed-small.mp4"), path.join(dir, "copy-small.mp4"), { height: 90 });
  expect(await names(path.join(dir, "copy-small.mp4"))).toBe("unknown,unknown,unknown");
});

it("draws a pack in its own colours and leaves the clips around it in theirs, whatever the pack's file names", async () => {
  // Black shows nothing on Screen, and as a matte hides the clip after it until the join is over.
  const dark = async (name: string, size: string, matrix: string) => {
    await ff("-f", "lavfi", "-i", `color=c=black:s=${size}:r=10:d=1,format=yuv420p,setparams=colorspace=${matrix}`, "-c:v", "libx264", path.join(dir, name));
    return path.join(dir, name);
  };
  const transitionPacks: Record<string, string> = { unnamed: await dark("dark.mp4", "1280x720", "unknown"), older: await dark("dark-older.mp4", "320x180", "smpte170m"), shown: path.join(dir, "unnamed.mp4") };
  const { project, timeline } = await fixture("camera.mp4");
  // Blue moves the most between the two matrices.
  await ff("-f", "lavfi", "-i", "color=c=0x2D50BD:s=320x180:r=10:d=1,format=gbrp", "-vf", "scale=out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-c:v", "libx264", "-qp", "4", path.join(dir, "blue.mp4"));
  project.media.push({ ...project.media[0]!, id: "blue", path: "blue.mp4", hash: "h-blue" });
  // A frame before the join, one in it and one well after it, as the encoder is handed them.
  const drawn = async (mediaId: string, packId?: string, packMode?: "alpha" | "luma" | "screen") => {
    timeline.tracks[0]!.clips = [makeMediaClip(mediaId, 0, 0.6, 0),
      makeMediaClip(mediaId, 0.3, 1, 0.6, packId ? { transitionIn: { type: "pack", packId, packMode, duration: 0.4, direction: "left" } } : {})];
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1.3 }, { mediaRoot: dir, pictureOnly: true, transitionPacks });
    try {
      if (packId) expect(graph.inputs).toContain(transitionPacks[packId]);
      const frames = await ff(...graph.args, "-pix_fmt", "yuv444p", "-f", "rawvideo", "-");
      return [2, 6, 11].map(frame => [0, 1, 2].map(plane => frames[(frame * 3 + plane) * 160 * 90 + 45 * 160 + 80]!));
    } finally { await graph.cleanup(); }
  };
  for (const [packId, packMode] of [["unnamed", "screen"], ["older", "screen"], ["unnamed", "luma"], ["older", "luma"], ["shown", "alpha"]] as const) {
    const id = packMode === "alpha" ? "camera.mp4" : "blue", plain = await drawn(id), packed = await drawn(id, packId, packMode);
    for (const [i, codes] of packed.entries()) {
      expect(Math.max(...codes.map((v, c) => Math.abs(v - plain[i]![c]!))), `${packId} on ${packMode}: ${plain.join(" | ")} became ${packed.join(" | ")}`).toBeLessThanOrEqual(packMode === "luma" ? 0 : 1);
    }
  }
});

// Shell scripts stand in for an FFmpeg before 7.0 and one after. Only their answers about themselves are read here, and what they are asked to do.
it.skipIf(process.platform === "win32")("asks an older FFmpeg for the same colours as a newer one, by nothing it doesn't know", async () => {
  await ff("-f", "lavfi", "-i", `${flat}:s=1280x720,format=argb`, "-c:v", "qtrle", path.join(dir, "title-large.mov"));
  const asks = async (version: string, ...options: string[]) => {
    const ffmpegPath = path.join(dir, version), asked = path.join(dir, `${version}.txt`);
    await fs.writeFile(ffmpegPath, `#!/bin/sh\necho "$*" >> '${asked}'\n${options.map(name => `echo '   ${name}          <string>     ..FV....... A list'\n`).join("")}`, { mode: 0o755 });
    const { project, timeline } = await fixture("camera.mp4", "photo.png", "palette.png", "unnamed.mp4", "unnamed-small.mp4");
    timeline.background = "#C03020";
    timeline.tracks[0]!.clips.push({ id: "card", kind: "color", timelineIn: 6, timelineOut: 7, color: "#C03020", opacity: 1, enabled: true });
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 7 }, { mediaRoot: dir, pictureOnly: true, ffmpegPath });
    await graph.cleanup();
    for (const [name, copy] of [["unnamed.mp4", "copy.mp4"], ["title-large.mov", "copy.mp4"], ["title-large.mov", "copy.mov"]] as const)
      await makeProxy(path.join(dir, name), path.join(dir, `${version}-${copy}`), { ffmpegPath, hwaccel: "none" });
    const copies = (await fs.readFile(asked, "utf8")).split("\n").filter(line => line.includes("-c:v "));
    return { colours: graph.graph.match(/scale=[^,;]*color_matrix=[^,;]*|setparams=[^,;[]*/g), copies: copies.map(line => /-vf (.*?) -c:v/.exec(line)?.[1]) };
  };
  const older = await asks("ffmpeg-6", "pix_fmts"), newer = await asks("ffmpeg-7", "pix_fmts", "color_spaces", "color_ranges");
  expect(older.copies).toHaveLength(3);
  // Footage that names nothing keeps its range, which players take to be video's.
  for (const filters of older.copies) expect(filters).toMatch(/setparams=(range=tv:)?colorspace=bt709:color_primaries=bt709:color_trc=bt709$/);
  expect(older.colours!.length).toBeGreaterThan(5);
  expect(older).toEqual(newer);
});
