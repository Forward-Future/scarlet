import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFfmpeg, runCapture } from "@scarlet/render";
import type { PictureMark } from "@scarlet/shared";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { FFMPEG } from "../render/ffmpeg.js";
import { decodeJpegToRgba, drawMarksOnRgba, encodeRgbaToPng, jpegDimensions, renderAnnotatedMarkedFrame } from "./annotateFrame.js";
import { storeVersion } from "./timeline.js";

let directory: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-annotate-frame-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  project = workspace.ctx.repos.projects.insert(createProject("Annotate"));
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

function makeSolidRgba(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = a;
  }
  return buf;
}

function pixelAt(rgba: Uint8Array, width: number, x: number, y: number): [number, number, number, number] {
  const i = (y * width + x) * 4;
  return [rgba[i]!, rgba[i + 1]!, rgba[i + 2]!, rgba[i + 3]!];
}

it("draws box, polyline, point, and numbered badge marks onto RGBA with #f4f1e9 ink and dark halo", () => {
  const width = 640;
  const height = 360;
  // Bright white background makes both the #f4f1e9 ink and dark shadow halo measurable.
  const rgba = makeSolidRgba(width, height, 255, 255, 255);
  const marks: PictureMark[] = [
    { kind: "box", box: { x: 0.2, y: 0.2, w: 0.3, h: 0.3 } },
    { kind: "draw", box: { x: 0.6, y: 0.25, w: 0.2, h: 0.2 }, points: [[0.6, 0.25], [0.75, 0.35], [0.8, 0.45]] },
    { kind: "point", box: { x: 0.5, y: 0.75, w: 0, h: 0 } },
  ];

  drawMarksOnRgba(rgba, width, height, marks);

  // Top edge of box at x=0.35*640=224, y=0.2*360=72 -> #f4f1e9 (244, 241, 233)
  const [boxR, boxG, boxB] = pixelAt(rgba, width, 224, 72);
  expect(boxR).toBe(244);
  expect(boxG).toBe(241);
  expect(boxB).toBe(233);

  // Halo just outside the box line (e.g. 3px above y=72 -> y=69) should be darkened below 255
  const [haloR, haloG, haloB] = pixelAt(rgba, width, 224, 69);
  expect(haloR).toBeLessThan(240);
  expect(haloG).toBeLessThan(240);
  expect(haloB).toBeLessThan(240);

  // Interior of box far from edges and badges remains untouched white
  expect(pixelAt(rgba, width, 250, 140)).toEqual([255, 255, 255, 255]);

  // Draw polyline vertex at (0.75*640=480, 0.35*360=126) -> #f4f1e9
  expect(pixelAt(rgba, width, 480, 126)).toEqual([244, 241, 233, 255]);

  // Numbered badges (marks.length === 3 > 1): center of badge 3 at (320, 270) should have dark numeral pixels (#141312)
  let darkPixels = 0;
  let inkPixels = 0;
  for (let py = 264; py <= 276; py++) {
    for (let px = 314; px <= 326; px++) {
      const [r, g, b] = pixelAt(rgba, width, px, py);
      if (r < 60 && g < 60 && b < 60) darkPixels++;
      if (r === 244 && g === 241 && b === 233) inkPixels++;
    }
  }
  expect(darkPixels).toBeGreaterThan(4);
  expect(inkPixels).toBeGreaterThan(20);
});

it("handles boundary coordinates, empty marks, and single point marks safely", () => {
  const rgba = makeSolidRgba(320, 180, 10, 20, 30);
  const snapshot = Buffer.from(rgba);
  drawMarksOnRgba(rgba, 320, 180, []);
  expect(Buffer.from(rgba)).toEqual(snapshot);

  drawMarksOnRgba(rgba, 320, 180, [
    { kind: "point", box: { x: 0, y: 0, w: 0, h: 0 } },
    { kind: "draw", box: { x: 1, y: 1, w: 0, h: 0 }, points: [[1, 1]] },
  ]);
  expect(pixelAt(rgba, 320, 0, 0)[0]).toBeGreaterThan(10);
  expect(pixelAt(rgba, 320, 319, 179)[0]).toBeGreaterThan(10);
});

it("encodes RGBA to a standard PNG readable by FFmpeg and decodes JPEG dimensions", async () => {
  const width = 16;
  const height = 12;
  const rgba = makeSolidRgba(width, height, 244, 241, 233);
  rgba[0] = 20;
  rgba[1] = 19;
  rgba[2] = 18;
  const png = encodeRgbaToPng(rgba, width, height);
  expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const { stdout } = await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-v", "error", "-f", "image2pipe", "-c:v", "png", "-i", "pipe:0",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ], { stdin: png });
  expect(stdout).toEqual(Buffer.from(rgba));

  // Verify JPEG dimension parsing + FFmpeg decode roundtrip
  const { stdout: jpeg } = await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${width}x${height}`, "-i", "pipe:0",
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2pipe", "pipe:1",
  ], { stdin: Buffer.from(rgba) });
  expect(jpegDimensions(jpeg)).toEqual({ width, height });
  const decoded = await decodeJpegToRgba(jpeg);
  expect(decoded.width).toBe(width);
  expect(decoded.height).toBe(height);
  expect(decoded.rgba.length).toBe(width * height * 4);
});

it("extracts timeline and media frames, draws marks, encodes PNG, and caches rendered PNGs", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  const mediaFile = join(ctx.paths.media(project.id), "clip.mp4");
  execFileSync(FFMPEG, [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=blue:s=640x360:r=25:d=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", mediaFile,
  ]);
  ctx.repos.projects.putMedia(project.id, {
    id: "clip", kind: "video", name: "Clip", path: "clip.mp4", duration: 2, fps: 25, width: 640, height: 360,
  }, "ready");
  const v1 = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "clip", [{ start: 0, end: 2 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head: v1.version });

  const mark: PictureMark = { kind: "box", box: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } };
  const extractSpy = vi.spyOn(ctx.render, "extractFrame");

  // Source media frame
  const pngMedia1 = await renderAnnotatedMarkedFrame(ctx, project.id, { time: 0.5, mediaId: "clip", marks: [mark] }, 640);
  expect(pngMedia1.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  expect(extractSpy).toHaveBeenCalledTimes(1);

  // Cache hit for identical media frame request
  const pngMedia2 = await renderAnnotatedMarkedFrame(ctx, project.id, { time: 0.5, mediaId: "clip", marks: [mark] }, 640);
  expect(pngMedia2).toEqual(pngMedia1);
  expect(extractSpy).toHaveBeenCalledTimes(1);

  // Cache miss when marks change
  const pngMedia3 = await renderAnnotatedMarkedFrame(ctx, project.id, {
    time: 0.5,
    mediaId: "clip",
    marks: [mark, { kind: "point", box: { x: 0.5, y: 0.5, w: 0, h: 0 } }],
  }, 640);
  expect(pngMedia3).not.toEqual(pngMedia1);
  expect(extractSpy).toHaveBeenCalledTimes(2);

  // Timeline frame (project.head) -> decode and verify requested width + box ink on blue frame
  const pngTimeline = await renderAnnotatedMarkedFrame(ctx, project.id, { time: 0.4, marks: [mark] }, 480);
  expect(pngTimeline.readUInt32BE(16)).toBe(480); // PNG IHDR width
  const { stdout: rawOut } = await runCapture(resolveFfmpeg(), [
    "-hide_banner", "-v", "error", "-f", "image2pipe", "-c:v", "png", "-i", "pipe:0",
    "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
  ], { stdin: pngTimeline });
  const tlHeight = pngTimeline.readUInt32BE(20);
  const [r, g, b] = pixelAt(rawOut, 480, Math.floor(0.5 * 480), Math.floor(0.25 * tlHeight));
  expect([r, g, b]).toEqual([244, 241, 233]);
});
