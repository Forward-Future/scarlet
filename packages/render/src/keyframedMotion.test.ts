import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, makeMediaClip, type Timeline } from "@scarlet/timeline";
import { buildFilterGraph } from "./graph.js";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture } from "./exec.js";
import { segmentKey } from "./segmentKey.js";

let dir: string;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-keyframed-motion-"));
  // Solid red and solid blue 160x160 stills for exact split-screen / mask / crop pixel assertions.
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", "color=c=#ff0000:s=160x160:d=0.1",
    "-frames:v", "1", "-update", "1", path.join(dir, "red.png"),
  ]);
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", "color=c=#0000ff:s=160x160:d=0.1",
    "-frames:v", "1", "-update", "1", path.join(dir, "blue.png"),
  ]);
  // Two-tone vertical split: top half pure red, bottom half pure blue (160x160) to verify clockwise rotation.
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", "color=c=#ff0000:s=160x80:d=0.1",
    "-f", "lavfi", "-i", "color=c=#0000ff:s=160x80:d=0.1",
    "-filter_complex", "[0:v][1:v]vstack=inputs=2",
    "-frames:v", "1", "-update", "1", path.join(dir, "split_rb.png"),
  ]);
});

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

function sampleRgb(rawRgb: Buffer, w: number, h: number, frame: number, x: number, y: number): [number, number, number] {
  const idx = (frame * w * h + y * w + x) * 3;
  return [rawRgb[idx]!, rawRgb[idx + 1]!, rawRgb[idx + 2]!];
}

const isRed = ([r, g, b]: [number, number, number]) => r > 180 && g < 60 && b < 60;
const isBlue = ([r, g, b]: [number, number, number]) => b > 180 && r < 60 && g < 60;

async function renderRgb(project: ReturnType<typeof createProject>, timeline: Timeline, start: number, end: number) {
  const graph = await buildFilterGraph(project, timeline, { start, end }, { mediaRoot: dir, pictureOnly: true });
  try {
    expect(graph.warnings).toEqual([]);
    const { stdout } = await runCapture(resolveFfmpeg(), [
      ...FFMPEG_BASE_ARGS, ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ], { maxStdout: 16 * 1024 * 1024 });
    return { rgb: stdout, graph: graph.graph };
  } finally {
    await graph.cleanup();
  }
}

describe("keyframed rotation, crop, animated masks, and custom easing (issue #803)", () => {
  it("renders keyframed clockwise rotation with expoOut easing cleanly and without warnings", async () => {
    const project = createProject("RotTest", { width: 160, height: 160, fps: 10, aspect: "custom" });
    project.media = [{
      id: "rb", kind: "image", name: "split_rb.png", path: "split_rb.png",
      width: 160, height: 160, hasAudio: false, hasAlpha: false,
    }];
    const clip = makeMediaClip("rb", 0, 1.1, 0, {
      keyframes: [
        { time: 0, transform: { rotation: 0 }, ease: "expoOut" },
        { time: 1.0, transform: { rotation: 90 }, ease: "linear" },
      ],
    });
    const timeline: Timeline = {
      version: "v1", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [{ id: "v0", kind: "video", name: "V", muted: false, hidden: false, clips: [clip] }],
    };

    const { rgb } = await renderRgb(project, timeline, 0, 1.1);
    // Frame 0 (t=0, rotation=0 deg): top-center is red, bottom-center is blue.
    expect(isRed(sampleRgb(rgb, 160, 160, 0, 80, 30))).toBe(true);
    expect(isBlue(sampleRgb(rgb, 160, 160, 0, 80, 130))).toBe(true);
    // Frame 10 (t=1.0, rotation=90 deg CW): top red half rotated to right half, bottom blue rotated to left half.
    expect(isRed(sampleRgb(rgb, 160, 160, 10, 130, 80))).toBe(true);
    expect(isBlue(sampleRgb(rgb, 160, 160, 10, 30, 80))).toBe(true);
    // With expoOut, by t=0.5 (frame 5) rotation is already ~87 deg (>96% of 90), so right is already red and left blue.
    expect(isRed(sampleRgb(rgb, 160, 160, 5, 130, 80))).toBe(true);
    expect(isBlue(sampleRgb(rgb, 160, 160, 5, 30, 80))).toBe(true);
  });

  it("renders animated crop in place over a lower track without shifting the image", async () => {
    const project = createProject("CropTest", { width: 160, height: 160, fps: 10, aspect: "custom" });
    project.media = [
      { id: "b", kind: "image", name: "blue.png", path: "blue.png", width: 160, height: 160, hasAudio: false, hasAlpha: false },
      { id: "r", kind: "image", name: "red.png", path: "red.png", width: 160, height: 160, hasAudio: false, hasAlpha: false },
    ];
    const timeline: Timeline = {
      version: "v1", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [
        { id: "v0", kind: "video", name: "Bottom", muted: false, hidden: false, clips: [makeMediaClip("b", 0, 1.1, 0)] },
        {
          id: "v1", kind: "video", name: "Top", muted: false, hidden: false,
          clips: [makeMediaClip("r", 0, 1.1, 0, {
            keyframes: [
              { time: 0, transform: { cropRight: 1 }, ease: "linear" },
              { time: 1.0, transform: { cropRight: 0 }, ease: "linear" },
            ],
          })],
        },
      ],
    };

    const { rgb, graph } = await renderRgb(project, timeline, 0, 1.1);
    // Identity transform + animated crop avoids perspective resampling.
    expect(graph).not.toContain("perspective=");
    // t=0 (frame 0): cropRight=1 -> entire frame shows lower blue track.
    expect(isBlue(sampleRgb(rgb, 160, 160, 0, 30, 80))).toBe(true);
    expect(isBlue(sampleRgb(rgb, 160, 160, 0, 130, 80))).toBe(true);
    // t=0.5 (frame 5): cropRight=0.5 -> left half red, right half blue.
    expect(isRed(sampleRgb(rgb, 160, 160, 5, 40, 80))).toBe(true);
    expect(isBlue(sampleRgb(rgb, 160, 160, 5, 120, 80))).toBe(true);
    // t=1.0 (frame 10): cropRight=0 -> entire frame red.
    expect(isRed(sampleRgb(rgb, 160, 160, 10, 40, 80))).toBe(true);
    expect(isRed(sampleRgb(rgb, 160, 160, 10, 120, 80))).toBe(true);
  });

  it("renders linear/diagonal split-screen reveal, circular iris reveal, inverted hole, and rect mask between stacked tracks", async () => {
    const project = createProject("MaskTest", { width: 160, height: 160, fps: 10, aspect: "custom" });
    project.media = [
      { id: "b", kind: "image", name: "blue.png", path: "blue.png", width: 160, height: 160, hasAudio: false, hasAlpha: false },
      { id: "r", kind: "image", name: "red.png", path: "red.png", width: 160, height: 160, hasAudio: false, hasAlpha: false },
    ];
    const stacked = (topClip: ReturnType<typeof makeMediaClip>): Timeline => ({
      version: "v1", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [
        { id: "v0", kind: "video", name: "Bottom", muted: false, hidden: false, clips: [makeMediaClip("b", 0, 1.1, 0)] },
        { id: "v1", kind: "video", name: "Top", muted: false, hidden: false, clips: [topClip] },
      ],
    });

    // 1. Animated diagonal 45 deg split-screen reveal (progress 0 -> 1)
    const diag = await renderRgb(project, stacked(makeMediaClip("r", 0, 1.1, 0, {
      mask: { shape: "linear", angle: 45, feather: 0, invert: false },
      keyframes: [
        { time: 0, transform: {}, mask: { progress: 0 }, ease: "linear" },
        { time: 1.0, transform: {}, mask: { progress: 1 }, ease: "linear" },
      ],
    })), 0, 1.1);
    expect(isBlue(sampleRgb(diag.rgb, 160, 160, 0, 20, 20))).toBe(true);
    // At t=0.5 (progress=0.5), diagonal through center puts red on top-left and blue on bottom-right.
    expect(isRed(sampleRgb(diag.rgb, 160, 160, 5, 20, 20))).toBe(true);
    expect(isBlue(sampleRgb(diag.rgb, 160, 160, 5, 140, 140))).toBe(true);
    expect(isRed(sampleRgb(diag.rgb, 160, 160, 10, 140, 140))).toBe(true);

    // 2. Animated circular reveal (radius 0 -> 1)
    const circle = await renderRgb(project, stacked(makeMediaClip("r", 0, 1.1, 0, {
      mask: { shape: "circle", centerX: 0.5, centerY: 0.5, feather: 0, invert: false },
      keyframes: [
        { time: 0, transform: {}, mask: { radius: 0 }, ease: "linear" },
        { time: 1.0, transform: {}, mask: { radius: 1 }, ease: "linear" },
      ],
    })), 0, 1.1);
    expect(isBlue(sampleRgb(circle.rgb, 160, 160, 0, 80, 80))).toBe(true);
    // At t=0.5 (radius=0.5 of half-diagonal): center is red, corners remain blue.
    expect(isRed(sampleRgb(circle.rgb, 160, 160, 5, 80, 80))).toBe(true);
    expect(isBlue(sampleRgb(circle.rgb, 160, 160, 5, 5, 5))).toBe(true);
    // At t=1.0 (radius=1): whole frame including corners is red.
    expect(isRed(sampleRgb(circle.rgb, 160, 160, 10, 5, 5))).toBe(true);

    // 3. Static inverted circular mask + static occlusion culling safety (bottom blue track MUST remain visible through the center hole)
    const hole = await renderRgb(project, stacked(makeMediaClip("r", 0, 0.3, 0, {
      mask: { shape: "circle", centerX: 0.5, centerY: 0.5, radius: 0.4, feather: 0, invert: true },
    })), 0, 0.2);
    expect(isBlue(sampleRgb(hole.rgb, 160, 160, 0, 80, 80))).toBe(true);
    expect(isRed(sampleRgb(hole.rgb, 160, 160, 0, 10, 10))).toBe(true);

    // 4. Static rounded rectangular window mask
    const rect = await renderRgb(project, stacked(makeMediaClip("r", 0, 0.3, 0, {
      mask: { shape: "rect", x: 0.5, y: 0.5, width: 0.5, height: 0.5, cornerRadius: 0.2, feather: 0, invert: false },
    })), 0, 0.2);
    expect(isRed(sampleRgb(rect.rgb, 160, 160, 0, 80, 80))).toBe(true);
    expect(isBlue(sampleRgb(rect.rgb, 160, 160, 0, 10, 10))).toBe(true);
  });

  it("renders custom cubic-bezier easing accurately in FFmpeg compared against linear", async () => {
    const project = createProject("BezierTest", { width: 160, height: 160, fps: 10, aspect: "custom" });
    project.media = [
      { id: "b", kind: "image", name: "blue.png", path: "blue.png", width: 160, height: 160, hasAudio: false, hasAlpha: false },
      { id: "r", kind: "image", name: "red.png", path: "red.png", width: 160, height: 160, hasAudio: false, hasAlpha: false },
    ];
    const make = (ease: [number, number, number, number] | "linear"): Timeline => ({
      version: "v1", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [
        { id: "v0", kind: "video", name: "Bottom", muted: false, hidden: false, clips: [makeMediaClip("b", 0, 1.1, 0)] },
        {
          id: "v1", kind: "video", name: "Top", muted: false, hidden: false,
          clips: [makeMediaClip("r", 0, 1.1, 0, {
            mask: { shape: "linear", angle: 0, feather: 0, invert: false },
            keyframes: [
              { time: 0, transform: {}, mask: { progress: 0 }, ease },
              { time: 1.0, transform: {}, mask: { progress: 1 }, ease: "linear" },
            ],
          })],
        },
      ],
    });

    // Snappy ease-out [0.16, 1, 0.3, 1]: at t=0.3 (frame 3), progress is > 0.78 -> x=110 (69%) is ALREADY red!
    const snappy = await renderRgb(project, make([0.16, 1, 0.3, 1]), 0, 1.1);
    const linear = await renderRgb(project, make("linear"), 0, 1.1);
    expect(isRed(sampleRgb(snappy.rgb, 160, 160, 3, 110, 80))).toBe(true);
    // Linear at t=0.3 is only at 30% (x=48), so x=110 is still blue!
    expect(isBlue(sampleRgb(linear.rgb, 160, 160, 3, 110, 80))).toBe(true);
  });

  it("changes segment cache keys for animated rotation, animated crop, masks, and extended easing", () => {
    const project = createProject("MotionKeys", { width: 320, height: 180, fps: 30, aspect: "16:9" });
    project.media = [{
      id: "m1", kind: "image", name: "red.png", path: "red.png", hash: "abc",
      width: 160, height: 160, hasAudio: false, hasAlpha: false,
    }];
    const keyOf = (clip: ReturnType<typeof makeMediaClip>) => segmentKey(project, {
      version: "v1", parent: null, projectId: project.id, name: "Main", background: "#000000", markers: [],
      tracks: [{ id: "v0", kind: "video", name: "V", muted: false, hidden: false, clips: [clip] }],
    }, { start: 0, end: 2 }, { quality: "preview", height: 180 });

    const base = keyOf(makeMediaClip("m1", 0, 2, 0));
    const rot = keyOf(makeMediaClip("m1", 0, 2, 0, {
      keyframes: [{ time: 0, transform: { rotation: 0 }, ease: "linear" }, { time: 2, transform: { rotation: 15 }, ease: "linear" }],
    }));
    const crop = keyOf(makeMediaClip("m1", 0, 2, 0, {
      keyframes: [{ time: 0, transform: { cropRight: 0.5 }, ease: "linear" }, { time: 2, transform: { cropRight: 0 }, ease: "linear" }],
    }));
    const mask = keyOf(makeMediaClip("m1", 0, 2, 0, {
      mask: { shape: "linear", angle: 0, progress: 0.5, feather: 0, invert: false },
    }));
    const linearZoom = keyOf(makeMediaClip("m1", 0, 2, 0, {
      keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 2, transform: { scale: 1.2 }, ease: "linear" }],
    }));
    const expoZoom = keyOf(makeMediaClip("m1", 0, 2, 0, {
      keyframes: [{ time: 0, transform: { scale: 1 }, ease: "expoOut" }, { time: 2, transform: { scale: 1.2 }, ease: "linear" }],
    }));

    expect(new Set([base, rot, crop, mask, linearZoom, expoZoom]).size).toBe(6);
  });
});
