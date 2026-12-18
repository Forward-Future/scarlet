import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type BlendMode, type Project } from "@scarlet/timeline";
import { buildFilterGraph, probeMedia, probeToAssetFields, resolveFfmpeg, runCapture } from "./index.js";

const fps = 30, width = 64, height = 36;
let dir: string, project: Project;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-layer-window-"));
  project = createProject("Layer window", { width, height, fps });
  for (const color of ["black", "white"]) for (const rate of [30, 60]) {
    const id = color + rate, path = join(dir, id + ".mp4");
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", `color=${color}:s=${width}x${height}:r=${rate}:d=2`,
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "12", path]);
    project.media.push({ id, name: id, kind: "video", path, ...probeToAssetFields(await probeMedia(path)) });
  }
});
afterAll(() => rm(dir, { recursive: true, force: true }));

// FFmpeg before 7 asks whether a layer is on at the time of the picture it read last, which can be the layer's own.
describe.each<[BlendMode, string, string]>([["normal", "black", "white"], ["screen", "black", "white"], ["multiply", "white", "black"]])("a layer blended as %s", (blendMode, below, above) => {
  it.each([30, 60])("lies on exactly the frames of its own clip at %i pictures a second", async rate => {
    // The last two end just before a frame, where such an FFmpeg showed the layer on that frame too.
    for (const [from, to, at] of [[0.5, 1, 0.1], [0.34, 0.81, 0.1], [0, 0.4, 0.1], [1.2, 1.6, 0.1],
      [0.186313, 0.591224, 0.99546], [0.78601, 1.261568, 0.394425]] as const) {
      const timeline = emptyTimeline(project.id), clip = makeMediaClip(above + rate, at, at + to - from, from, { blendMode });
      timeline.tracks = [
        { id: "main", kind: "video", name: "Main", muted: false, hidden: false, clips: [makeMediaClip(below + 30, 0, 1.6, 0)] },
        { id: "over", kind: "video", name: "Over", muted: false, hidden: false, clips: [clip] },
      ];
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1.6 }, { mediaRoot: dir, pictureOnly: true });
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", ...graph.args, "-r", String(fps), "-pix_fmt", "gray", "-f", "rawvideo", "-"]);
      const frames = Array.from({ length: stdout.length / (width * height) }, (_, i) => stdout[(i + 0.5) * width * height + width / 2]! > 128 === (above === "white"));
      expect(frames.map((on, i) => on ? i : -1).filter(i => i >= 0), `${from} to ${to}`)
        .toEqual(Array.from({ length: 48 }, (_, i) => i).filter(i => i / fps >= from - 0.001 && i / fps < to - 0.001));
    }
  });
});
