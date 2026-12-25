import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, emptyTimeline, makeMediaClip, type MediaAsset } from "@scarlet/timeline";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveMediaFile, resolveMediaFileAsync } from "./assetPath.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { renderTimelineFrameFFmpeg } from "./frame.js";
import { buildFilterGraph } from "./graph.js";
import { hdrEncoder } from "./hdrExport.js";
import { nativePlan } from "./nativePlan.js";
import { hashFile, probeMedia } from "./probe.js";
import { packSeekableGraphic, seekableGraphicsSupported } from "./seekableGraphic.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, link: vi.fn(fs.link) };
});

const width = 160, height = 96, fps = 24;
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-graphic-playback-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const mediaRoot = join(root, "media");
  await mkdir(mediaRoot);
  const path = "med_title.mov", file = join(mediaRoot, path);
  await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i",
    // Labelled as Scarlet labels the graphics it draws.
    "color=c=red@0.5:s=160x96:r=24,format=yuva444p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", "-frames:v", "24",
    "-c:v", "prores_ks", "-profile:v", "4444", "-q:v", "1", "-threads:v", "1", file]);
  const asset: MediaAsset = { id: "med_title", kind: "graphic", name: "Title", path, duration: 1, width, height, fps,
    hasAudio: false, hasAlpha: true, hash: await hashFile(file), graphic: { source: "graphics/gfx_title/index.html" },
    provenance: { by: "agent" }, previewClock: { frameRate: "24/1", startPts: 0, videoStart: 0 } };
  const project = createProject("Titles", { width, height, fps });
  project.media.push(asset);
  const timeline = emptyTimeline(project.id);
  timeline.tracks[0]!.clips = [makeMediaClip(asset.id, 0, 1, 0)];
  const pack = async () => {
    expect(await packSeekableGraphic(file, file + ".zst", { sourceHash: asset.hash })).toBeDefined();
    await unlink(file);
  };
  return { file, asset, project, timeline, mediaRoot, pack };
}

it("reads transparent graphics a picture at a time without changing frames, alpha or timing", async () => {
  const { file, project, timeline, mediaRoot } = await fixture();
  for (const singleFrame of [true, false]) {
    const graph = await buildFilterGraph(project, timeline, { start: .25, end: .5 }, { mediaRoot, singleFrame, pictureOnly: true });
    try {
      const input = graph.args.slice(0, graph.args.indexOf("-i"));
      expect(input).toContain("-thread_type:v");
      expect(input[input.indexOf("-thread_type:v") + 1]).toBe("slice");
      const threads = Number(input[input.indexOf("-threads:v") + 1]);
      expect(threads).toBeGreaterThan(0);
      expect(threads).toBeLessThanOrEqual(8);
      const read = async (options: string[]) => (await runCapture(resolveFfmpeg(), ["-v", "error",
        ...options, "-ss", "0.25", "-i", file, "-frames:v", singleFrame ? "1" : "6", "-pix_fmt", "yuva444p12le",
        "-f", "framemd5", "-"])).stdout;
      expect(await read(["-thread_type:v", "slice", "-threads:v", String(threads)])).toEqual(await read([]));
    } finally { await graph.cleanup(); }
  }
});

it("leaves the decoder of an imported MOV with unknown alpha codec alone", async () => {
  const { asset, project, timeline, mediaRoot } = await fixture();
  asset.kind = "video";
  delete asset.graphic;
  const graph = await buildFilterGraph(project, timeline, { start: .25, end: .5 }, { mediaRoot, pictureOnly: true });
  try {
    expect(graph.args.slice(0, graph.args.indexOf("-i"))).not.toContain("-thread_type:v");
  } finally { await graph.cleanup(); }
});

describe.skipIf(!seekableGraphicsSupported())("packed graphic inputs", () => {
  it("restores an eligible library movie only on async reads, leaving linked files and unrelated recordings alone", async () => {
    const { file, asset, mediaRoot, pack } = await fixture();
    const bytes = await readFile(file);
    await pack();
    expect(resolveMediaFile(mediaRoot, asset)).toBeUndefined();
    expect(await resolveMediaFileAsync(mediaRoot, { ...asset, path: file, storage: "linked" })).toBeUndefined();
    const camera = { ...asset, kind: "video" as const };
    expect(await resolveMediaFileAsync(mediaRoot, camera)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(await resolveMediaFileAsync(mediaRoot, asset)).toBe(file);
    expect((await readFile(file)).equals(bytes)).toBe(true);
  });

  it("restores a library moved to a drive without hard links and respects an existing destination", async () => {
    const { file, asset, mediaRoot, pack } = await fixture();
    const bytes = await readFile(file);
    const unsupported = Object.assign(new Error("No links"), { code: "ENOTSUP" });
    await pack();
    vi.mocked(link).mockRejectedValueOnce(unsupported);
    expect(await resolveMediaFileAsync(mediaRoot, asset)).toBe(file);
    expect((await readFile(file)).equals(bytes)).toBe(true);
    await pack();
    vi.mocked(link).mockImplementationOnce(async () => {
      await writeFile(file, "other movie", { flag: "wx" });
      throw unsupported;
    });
    await resolveMediaFileAsync(mediaRoot, asset);
    expect(await readFile(file, "utf8")).toBe("other movie");
    expect(existsSync(file + ".zst")).toBe(true);
  });

  it("renders the same frames even when cached probe results bypass the source lookup", async () => {
    const { file, asset, project, timeline, mediaRoot, pack } = await fixture();
    const probes = new Map([[asset.id, await probeMedia(file)]]);
    const range = { start: .5, end: .75 };
    const render = async () => {
      const graph = await buildFilterGraph(project, timeline, range, { mediaRoot, probes, pictureOnly: true });
      try {
        return (await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-frames:v", "6", "-f", "framemd5", "-"])).stdout;
      } finally { await graph.cleanup(); }
    };
    const frames = await render();
    await pack();
    expect((await render()).equals(frames)).toBe(true);
    const still = await renderTimelineFrameFFmpeg(project, timeline, range, mediaRoot);
    await pack();
    expect((await renderTimelineFrameFFmpeg(project, timeline, range, mediaRoot)).equals(still)).toBe(true);
  });

  it("recovers a missing movie during the export colour check before building a graph", async () => {
    const { file, project, timeline, mediaRoot, pack } = await fixture();
    await pack();
    expect(await hdrEncoder(project, timeline, { mediaRoot, quality: "delivery", best: true })).toBeUndefined();
    expect(existsSync(file)).toBe(true);
  });

  it.skipIf(process.platform !== "darwin")("gives the native decoder the same local movie and frame times", async () => {
    const { file, project, timeline, mediaRoot, pack } = await fixture();
    const plan = () => nativePlan(project, timeline, { mediaRoot, width, height, start: .5, count: 2, format: "bgra" });
    const before = await plan();
    expect(before?.frames[0]?.[0]?.path).toBe(file);
    await pack();
    expect(await plan()).toEqual(before);
  });
});
