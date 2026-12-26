import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type Effect, type Grade, type MediaAsset } from "@scarlet/timeline";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { buildFilterGraph } from "./graph.js";
import { segmentKey } from "./segmentKey.js";

const ff = (...args: string[]) => runCapture(resolveFfmpeg(), ["-v", "error", "-y", ...args]);
const effect = (params: Grade) => ({ type: "grade", enabled: true, params });
let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-range-test-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("a grade limited to a range, in a picture with transparency", () => {
  // FFmpeg 9 leaves half of each thread's last row empty as it drops the transparency of a 16-bit RGB picture.
  it.each<[string, "card" | "camera", Grade, Grade?]>([
    ["a graphic", "card", { exposure: .5, qualifier: { luma: [.2, .9] } }],
    ["a graphic, where the range takes in black", "card", { exposure: .5, qualifier: { luma: [0, .2] } }],
    ["a graphic, in a color and an area", "card", { exposure: .5, qualifier: { hue: 24, width: 30, saturation: [.2, 1] }, mask: { shape: "rect", box: [0, 0, 1, 1], feather: 0 } }],
    ["a recording with another effect first", "camera", { exposure: .5, qualifier: { luma: [.2, .9] } }, { contrast: 1.05 }],
    ["a recording, for a narrow color at part strength", "camera", { hues: [{ hue: 24, width: 5, softness: 0, saturation: 0 }], mix: .5 }],
    ["the preview of a selection", "camera", { qualifier: { luma: [.2, .9] }, matte: true }],
  ])("corrects every row of one color alike in %s", async (_, source, grade, first) => {
    const bt709 = "setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709", card = source === "card", path = card ? "solid.mov" : "solid.mp4";
    await ff("-f", "lavfi", "-i", "color=0xd07030:s=322x180:r=10:d=1,format=rgba,scale=out_color_matrix=bt709:out_range=tv,format=" + (card ? "yuva444p10le," : "yuv420p,") + bt709,
      ...(card ? ["-c:v", "prores_ks", "-profile:v", "4444"] : ["-c:v", "libx264"]), join(dir, path));
    const project = createProject("Color", { width: 322, height: 180, fps: 10 });
    project.media.push({ id: "m", kind: card ? "graphic" : "video", name: "Solid", path, width: 322, height: 180, fps: 10, hasAlpha: card });
    const timeline = emptyTimeline(project.id);
    timeline.tracks[0]!.clips = [makeMediaClip("m", 0, 1, 0, { effects: [...(first ? [effect(first)] : []), effect(grade)] })];
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: .2 }, { mediaRoot: dir, tempDir: dir, pictureOnly: true });
    try {
      // One row was lost for each thread, so it asks for four on any computer.
      const { stdout, stderr } = await runCapture(resolveFfmpeg(), ["-v", "verbose", "-filter_complex_threads", "4", ...graph.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
      const off = [];
      for (let y = 0; y < 180; y++) for (let x = 0; x < 322; x++) {
        if ([0, 1, 2].some(c => Math.abs(stdout[3 * (322 * y + x) + c]! - stdout[c]!) > 8)) { off.push(`row ${y} from ${x}`); break; }
      }
      expect(off).toEqual([]);
      // Nor does it ask an FFmpeg without the fault for that conversion.
      expect(stderr.toString().split("\n").filter(line => /fmt:gbrap(1\d)[lb]e .*-> .*fmt:gbrp\1[lb]e|fmt:gbrp(1\d)[lb]e .*-> .*fmt:gbrap\2[lb]e/.test(line))).toEqual([]);
    } finally { await graph.cleanup(); }
  });

  it("draws only the sections again whose range was found in a picture with transparency", () => {
    const range = { exposure: .5, qualifier: { luma: [.2, .9] } } as Grade, contrast = { type: "contrast", enabled: true, params: { value: 1.1 } };
    const media: Record<string, Partial<MediaAsset>> = {
      camera: { hasAlpha: false, color: { matrix: "unknown" } }, phone: { hasAlpha: false, color: { hdr: "hlg" } }, log: { hasAlpha: false, color: { log: "S-Log3" } },
      card: { kind: "graphic", hasAlpha: true }, photo: { kind: "image", hasAlpha: false },
    };
    const redrawn = (id: string, effects: Effect[], track?: Effect[], shown = 1) => {
      const project = createProject("Color", { width: 160, height: 96, fps: 10 });
      project.media.push({ id: "m", kind: "video", name: id, path: id, hash: id, width: 160, height: 96, fps: 10, ...media[id] });
      const timeline = emptyTimeline(project.id);
      Object.assign(timeline.tracks[0]!, { clips: [makeMediaClip("m", 0, 1, 0, { effects }), makeMediaClip("m", 0, 1, 1)], effects: track });
      const key = (previousRangeRows: boolean) => segmentKey(project, timeline, { start: shown - 1, end: shown }, { quality: "preview", pictureOnly: true, previousRangeRows });
      return key(false) !== key(true);
    };
    for (const id of ["phone", "log", "card", "photo"]) expect(redrawn(id, [effect(range)]), id).toBe(true);
    expect(redrawn("camera", [contrast, effect(range)])).toBe(true);
    expect(redrawn("camera", [contrast], [effect(range)])).toBe(true);
    expect(redrawn("camera", [effect({ ...range, matte: true })])).toBe(true);
    // A recording's range is found in its own samples. Nothing else reads one.
    expect(redrawn("camera", [effect(range), contrast])).toBe(false);
    expect(redrawn("camera", [{ ...contrast, enabled: false }, { type: "limiter", enabled: true, params: {} }, effect(range)])).toBe(false);
    for (const id of ["camera", "card"]) {
      expect(redrawn(id, [contrast, effect({ exposure: .5 })])).toBe(false);
      expect(redrawn(id, [contrast, effect({ exposure: .5, mask: { box: [0, 0, .5, 1], shape: "rect" } })])).toBe(false);
      expect(redrawn(id, [contrast, { ...effect(range), enabled: false }])).toBe(false);
    }
    expect(redrawn("card", [effect(range)], undefined, 2)).toBe(false);
  });
});
