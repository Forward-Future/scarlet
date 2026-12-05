import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOps, emptyTimeline, type MediaAsset, type Project } from "@scarlet/timeline";
import { describe, expect, it } from "vitest";
import { edgeStrips, renderTimelineGray } from "./edges.js";
import { resolveFfmpeg, runCapture } from "./exec.js";

/** A grey frame drawn by `shade(x, y)`. */
function frame(width: number, height: number, shade: (x: number, y: number) => number) {
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) gray[y * width + x] = shade(x, y);
  return gray;
}

describe("edgeStrips", () => {
  const W = 320, H = 180;

  it("finds a flat strip along an edge that differs from the picture inside it", () => {
    // White page, two black rows at the top and one black column at the right.
    expect(edgeStrips(frame(W, H, (x, y) => y < 2 || x === W - 1 ? 0 : 235), W, H)).toEqual({ top: 2, right: 1 });
    // A light strip on a dark picture is one too.
    expect(edgeStrips(frame(W, H, (_, y) => y >= H - 3 ? 250 : 20), W, H)).toEqual({ bottom: 3 });
  });

  it("counts a line blended between the strip and the picture with the one it is nearer", () => {
    expect(edgeStrips(frame(W, H, (_, y) => y === 0 ? 0 : y === 1 ? 60 : y === 2 ? 170 : 235), W, H)).toEqual({ top: 2 });
  });

  it("finds nothing where the edge is as dark as what's inside, busy, or a band too deep to be a sliver", () => {
    // A dark page.
    expect(edgeStrips(frame(W, H, () => 24), W, H)).toEqual({});
    // A black line on a dark page: hardly seen.
    expect(edgeStrips(frame(W, H, (_, y) => y === 0 ? 0 : 30), W, H)).toEqual({});
    // Stripes along the edge, as a picture's own detail is.
    expect(edgeStrips(frame(W, H, (x, y) => y < 2 ? (x % 4 < 2 ? 0 : 255) : 235), W, H)).toEqual({});
    // Letterboxing: a layout, which the framing check names.
    expect(edgeStrips(frame(W, H, (_, y) => y < 20 || y >= H - 20 ? 0 : 235), W, H)).toEqual({});
  });
});

describe("renderTimelineGray", () => {
  it("reads the strip the render leaves where a crop a hair off the video's shape is fitted, and none once scaled to cover", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-edges-"));
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=1280x720:r=30:d=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", join(dir, "white.mp4")]);
      const media = { id: "m", kind: "video", name: "white.mp4", path: "white.mp4", storage: "copied", duration: 1, width: 1280, height: 720, fps: 30,
        hasAudio: false, hasAlpha: false } as MediaAsset;
      const project = { id: "p", name: "p", settings: { width: 640, height: 360, fps: 30, sampleRate: 48000 }, media: [media] } as unknown as Project;
      const read = async (transform: Record<string, number>) => {
        const timeline = applyOps(emptyTimeline("p"), [
          { op: "addTrack", track: { id: "v", kind: "video", name: "V", clips: [] } },
          { op: "addClip", trackId: "v", clip: { id: "c", kind: "media", mediaId: "m", sourceIn: 0, sourceOut: 1, timelineIn: 0,
            transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...transform } } },
        ]);
        const { gray, width, height } = await renderTimelineGray(project, timeline, { start: 0.5, end: 0.5 + 1 / 30 }, dir);
        expect([width, height]).toEqual([640, 360]);
        return edgeStrips(gray, width, height);
      };
      expect(await read({})).toEqual({});
      // 0.4% off the top: the boxes leave under a pixel each side, and the render puts the gap at one edge.
      const strips = await read({ cropTop: 0.004 });
      expect(Object.keys(strips).length).toBeGreaterThan(0);
      expect(Math.max(...Object.values(strips))).toBeLessThanOrEqual(3);
      expect(await read({ cropTop: 0.004, scale: 1.01 })).toEqual({});
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
