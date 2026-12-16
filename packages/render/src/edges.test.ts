import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOps, emptyTimeline, type MediaAsset, type Project } from "@scarlet/timeline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { edgeStrips, renderTimelineGray, timelineEdgeStrips } from "./edges.js";
import { resolveFfmpeg, runCapture } from "./exec.js";
import { closeNativeFrames } from "./nativeFrames.js";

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

describe("an edit's own frames", () => {
  afterEach(() => { closeNativeFrames(); vi.unstubAllEnvs(); });

  /** A white video in a project of `dir`, and an edit that plays it placed by `transform`. */
  async function white(dir: string) {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=1280x720:r=30:d=1",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-threads", "1", join(dir, "white.mp4")]);
    const media = { id: "m", kind: "video", name: "white.mp4", path: "white.mp4", storage: "copied", duration: 1, width: 1280, height: 720, fps: 30,
      hasAudio: false, hasAlpha: false } as MediaAsset;
    const project = { id: "p", name: "p", settings: { width: 640, height: 360, fps: 30, sampleRate: 48000 }, media: [media] } as unknown as Project;
    const edit = (transform: Record<string, number>) => applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v", kind: "video", name: "V", clips: [] } },
      { op: "addClip", trackId: "v", clip: { id: "c", kind: "media", mediaId: "m", sourceIn: 0, sourceOut: 1, timelineIn: 0,
        transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...transform } } },
    ]);
    return { project, edit };
  }
  const range = { start: 0.5, end: 0.5 + 1 / 30 };

  it("reads the strip the render leaves where a crop a hair off the video's shape is fitted, and none once scaled to cover", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-edges-"));
    try {
      const { project, edit } = await white(dir);
      const { width, height } = await renderTimelineGray(project, edit({}), range, dir);
      expect([width, height]).toEqual([640, 360]);
      const read = (transform: Record<string, number>) => timelineEdgeStrips(project, edit(transform), range, dir);
      expect(await read({})).toEqual({});
      // 0.4% off the top: the boxes leave under a pixel each side, and the render puts the gap at one edge.
      const strips = await read({ cropTop: 0.004 });
      expect(Object.keys(strips).length).toBeGreaterThan(0);
      expect(Math.max(...Object.values(strips))).toBeLessThanOrEqual(3);
      expect(await read({ cropTop: 0.004, scale: 1.01 })).toEqual({});
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === "win32")("reads the frame helper's picture where it draws one, and FFmpeg's where it doesn't", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scarlet-edges-"));
    try {
      const { project, edit } = await white(dir);
      const helper = async (script: string) => {
        closeNativeFrames();
        await writeFile(join(dir, "helper"), `#!/usr/bin/env node\nrequire("readline").createInterface({ input: process.stdin }).on("line", line => {\nconst { width, height } = JSON.parse(line);\n${script}\n});\n`, { mode: 0o755 });
        vi.stubEnv("SCARLET_NATIVE_FRAMES", join(dir, "helper"));
        return timelineEdgeStrips(project, edit({}), range, dir, undefined, { nativeFrames: true });
      };
      // Two rows of pure blue along the bottom of a white frame: dark, though one of its three colours is as bright.
      expect(await helper(`const frame = Buffer.alloc(4 + width * height * 4, 255); frame.writeUInt32LE(width * height * 4);
        for (let i = width * (height - 2); i < width * height; i++) frame.fill(0, 4 + i * 4 + 1, 4 + i * 4 + 3);
        process.stdout.write(frame);`)).toEqual({ bottom: 2 });
      expect(await helper("process.exit(1);")).toEqual({});
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
