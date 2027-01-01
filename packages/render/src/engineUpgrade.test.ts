import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyOps, pictureSyncOps, createProject, makeMediaClip, makeTrack, type Timeline } from "@scarlet/timeline";
import { buildFilterGraph } from "./graph.js";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture } from "./exec.js";
import { probeMedia, probeToAssetFields } from "./probe.js";
import { renderProgramAudio, renderSectionSound } from "./programAudio.js";
import { segmentKey } from "./segmentKey.js";

let dir: string;

const W = 320;
const H = 180;
const FPS = 25;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-engine-upgrade-"));

  // 1. Sharp checkerboard still (320x180) — great for testing spotBlur & pixelate.
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:d=0.1,format=rgb24,geq=r='if(mod(floor(X/8)+floor(Y/8),2),240,20)':g='if(mod(floor(X/8)+floor(Y/8),2),240,20)':b='if(mod(floor(X/8)+floor(Y/8),2),240,20)'`,
    "-frames:v", "1", "-update", "1", path.join(dir, "checker.png"),
  ]);

  // 2. 4-quadrant color card (TL=red, TR=green, BL=blue, BR=yellow) — great for testing flipX/flipY & PiP.
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i",
    `color=c=black:s=${W}x${H}:d=0.1,format=rgb24,geq=r='if(lt(Y,90),if(lt(X,160),240,20),if(lt(X,160),20,240))':g='if(lt(Y,90),if(lt(X,160),20,220),if(lt(X,160),20,220))':b='if(lt(Y,90),if(lt(X,160),20,20),if(lt(X,160),240,20))'`,
    "-frames:v", "1", "-update", "1", path.join(dir, "quads.png"),
  ]);

  // 3. Solid mid-gray background (128,128,128) and warm bright overlay (200,100,60) stills.
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", `color=c=0x808080:s=${W}x${H}:d=0.1`,
    "-frames:v", "1", "-update", "1", path.join(dir, "gray.png"),
  ]);
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", `color=c=0xc8643c:s=${W}x${H}:d=0.1`,
    "-frames:v", "1", "-update", "1", path.join(dir, "orange.png"),
  ]);

  // 4. 3-second color-coded video + ramped audio: sec 0..1 red (loud 440Hz), sec 1..2 green (mid 660Hz), sec 2..3 blue (quiet 880Hz).
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", `color=c=0xe62020:s=${W}x${H}:r=${FPS}:d=1`,
    "-f", "lavfi", "-i", `color=c=0x20d830:s=${W}x${H}:r=${FPS}:d=1`,
    "-f", "lavfi", "-i", `color=c=0x2040ee:s=${W}x${H}:r=${FPS}:d=1`,
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1,volume=4",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=1,volume=2",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=1,volume=0.5",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a][4:a][5:a]concat=n=3:v=0:a=1,aformat=channel_layouts=stereo[a]",
    "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "5",
    "-c:a", "aac", "-b:a", "128k",
    path.join(dir, "rgb3s.mp4"),
  ]);
}, 30000);

afterAll(async () => {
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

function makeBaseProject() {
  const project = createProject("UpgradeTest", { width: W, height: H, fps: FPS, aspect: "16:9" });
  project.media = [
    { id: "checker", kind: "image", name: "checker.png", path: "checker.png", width: W, height: H, hasAudio: false, hasAlpha: false },
    { id: "quads", kind: "image", name: "quads.png", path: "quads.png", width: W, height: H, hasAudio: false, hasAlpha: false },
    { id: "gray", kind: "image", name: "gray.png", path: "gray.png", width: W, height: H, hasAudio: false, hasAlpha: false },
    { id: "orange", kind: "image", name: "orange.png", path: "orange.png", width: W, height: H, hasAudio: false, hasAlpha: false },
    { id: "rgb", kind: "video", name: "rgb3s.mp4", path: "rgb3s.mp4", duration: 3, width: W, height: H, fps: FPS, hasAudio: true, hasAlpha: false },
  ];
  return project;
}

function makeTimeline(projectId: string, tracks: Timeline["tracks"], audioEffects?: Timeline["audioEffects"]): Timeline {
  return {
    version: "v1", parent: null, projectId, name: "Main", background: "#000000", markers: [], tracks,
    ...(audioEffects ? { audioEffects } : {}),
  };
}

async function renderRgbFrames(project: ReturnType<typeof makeBaseProject>, timeline: Timeline, range = { start: 0, end: 0.2 }): Promise<Buffer> {
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, pictureOnly: true });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), [
      ...FFMPEG_BASE_ARGS, ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    ], { maxStdout: 64 * 1024 * 1024 });
    return stdout;
  } finally {
    await graph.cleanup();
  }
}

async function renderAudioPcm(project: ReturnType<typeof makeBaseProject>, timeline: Timeline, range: { start: number; end: number }): Promise<Float32Array> {
  const graph = await buildFilterGraph(project, timeline, range, { mediaRoot: dir, audioOnly: true, pictureOnly: false });
  try {
    const { stdout } = await runCapture(resolveFfmpeg(), [
      ...FFMPEG_BASE_ARGS, ...graph.args, "-f", "f32le", "-ac", "2", "-ar", "48000", "-",
    ], { maxStdout: 32 * 1024 * 1024 });
    return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
  } finally {
    await graph.cleanup();
  }
}

function pixelAt(buf: Buffer, frameIndex: number, x: number, y: number): [number, number, number] {
  const off = (frameIndex * W * H + y * W + x) * 3;
  return [buf[off]!, buf[off + 1]!, buf[off + 2]!];
}

function regionContrast(buf: Buffer, x0: number, y0: number, x1: number, y1: number): number {
  let sum = 0;
  let count = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1 - 1; x++) {
      const a = pixelAt(buf, 0, x, y);
      const b = pixelAt(buf, 0, x + 1, y);
      sum += Math.abs(a[0] - b[0]);
      count++;
    }
  }
  return count ? sum / count : 0;
}

function channelRms(pcm: Float32Array, startFrame = 0, endFrame?: number): { left: number; right: number } {
  const totalFrames = Math.floor(pcm.length / 2);
  const lo = Math.max(0, Math.min(totalFrames, startFrame));
  const hi = Math.max(lo, Math.min(totalFrames, endFrame ?? totalFrames));
  let sumL = 0;
  let sumR = 0;
  for (let i = lo; i < hi; i++) {
    const l = pcm[i * 2]!;
    const r = pcm[i * 2 + 1]!;
    sumL += l * l;
    sumR += r * r;
  }
  const n = Math.max(1, hi - lo);
  return { left: Math.sqrt(sumL / n), right: Math.sqrt(sumR / n) };
}

describe("engine upgrade bundle — real FFmpeg pixel and audio verification", () => {
  it("spotBlur blurs or pixelates only the requested region while keeping pixels outside untouched", async () => {
    const project = makeBaseProject();
    const baseClip = makeMediaClip("checker", 0, 1, 0);
    const orig = await renderRgbFrames(project, makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [baseClip] }]), { start: 0, end: 1 / FPS });

    // Blur mode on right-half box [0.5, 0.25, 0.9, 0.75]
    const blurredClip = makeMediaClip("checker", 0, 1, 0, {
      effects: [{ type: "spotBlur", enabled: true, params: { left: 0.5, top: 0.25, right: 0.9, bottom: 0.75, sigma: 18, cornerRadius: 0.15 } }],
    });
    const blurred = await renderRgbFrames(project, makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [blurredClip] }]), { start: 0, end: 1 / FPS });

    // Inside box (x=180..270, y=60..120): sharp checkerboard contrast collapses to near-zero.
    expect(regionContrast(orig, 180, 60, 270, 120)).toBeGreaterThan(20);
    expect(regionContrast(blurred, 180, 60, 270, 120)).toBeLessThan(3);

    // Outside box (left side x=20..120, y=40..140): pixels remain completely identical to original!
    let outsideDiff = 0;
    for (let y = 40; y < 140; y += 2) {
      for (let x = 20; x < 120; x += 2) {
        const p0 = pixelAt(orig, 0, x, y);
        const p1 = pixelAt(blurred, 0, x, y);
        outsideDiff += Math.abs(p0[0] - p1[0]) + Math.abs(p0[1] - p1[1]) + Math.abs(p0[2] - p1[2]);
      }
    }
    expect(outsideDiff).toBe(0);

    // Pixelate mode inside spotBlur + full-frame pixelate effect both execute cleanly and reduce edge contrast.
    const pixClip = makeMediaClip("checker", 0, 1, 0, {
      effects: [{ type: "spotBlur", enabled: true, params: { left: 0.5, top: 0.25, right: 0.9, bottom: 0.75, mode: "pixelate", blockSize: 20 } }],
    });
    const pix = await renderRgbFrames(project, makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [pixClip] }]), { start: 0, end: 1 / FPS });
    expect(regionContrast(pix, 180, 60, 270, 120)).toBeLessThan(regionContrast(orig, 180, 60, 270, 120) * 0.6);

    const fullPixClip = makeMediaClip("checker", 0, 1, 0, {
      effects: [{ type: "pixelate", enabled: true, params: { blockSize: 24 } }],
    });
    const fullPix = await renderRgbFrames(project, makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [fullPixClip] }]), { start: 0, end: 1 / FPS });
    expect(regionContrast(fullPix, 20, 20, 300, 160)).toBeLessThan(regionContrast(orig, 20, 20, 300, 160) * 0.6);
  });

  it("cuts a picture into as many blocks as fit in it, of one colour each, and shows every picture of clips that follow each other so", async () => {
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=black:s=${W}x${H}:r=${FPS}:d=1,format=gray,geq=lum='X*128/W+Y*127/H'`,
      "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0", "-pix_fmt", "yuv444p", path.join(dir, "slope.mp4")]);
    const project = makeBaseProject(), effects = [{ type: "pixelate", enabled: true, params: { blockSize: 33 } }];
    project.media.push({ id: "slope", kind: "video", name: "Slope", path: "slope.mp4", duration: 1, width: W, height: H, fps: FPS, hasAudio: false, hasAlpha: false });
    const timeline = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("slope", 0, 0.5, 0, { effects }), makeMediaClip("slope", 0.2, 0.7, 0.5, {
      effects: [{ type: "pixelate", enabled: true, params: { blockSize: 33, left: 0.25, top: 0, right: 1, bottom: 1 } }], transitionIn: { type: "whip", duration: 0.2, direction: "up" },
    })] }]);
    // What was left of a picture after its size was read from it went to a sink, which FFmpeg 7.0 could wait for for ever.
    const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 }, { mediaRoot: dir, pictureOnly: true });
    await graph.cleanup();
    expect(graph.graph).not.toContain("nullsink");
    const drawn = await renderRgbFrames(project, timeline, { start: 0, end: 1 });
    expect(drawn.length / (W * H * 3)).toBe(FPS);
    /** The lengths of the stretches of one colour along a line of the picture. */
    const stretches = (levels: number[]) => { const lengths = [0]; levels.forEach((level, i) => { if (i && Math.abs(level - levels[i - 1]!) > 4) lengths.push(0); lengths[lengths.length - 1]!++; }); return lengths; };
    const across = stretches(Array.from({ length: W }, (_, x) => pixelAt(drawn, 3, x, 100)[0])), down = stretches(Array.from({ length: H }, (_, y) => pixelAt(drawn, 3, 100, y)[0]));
    expect(across).toHaveLength(Math.floor(W / 33));
    expect(down).toHaveLength(Math.floor(H / 33));
    for (const [side, lengths] of [[W, across], [H, down]] as const) for (const length of lengths) expect(Math.abs(length - side / lengths.length)).toBeLessThan(1);
  });

  it.each(["png", "jpg"])("leaves the coloured edges of a %s outside a blurred or pixelated region as they are", async type => {
    // Red and white stripes three pixels wide, so that every other edge falls inside one colour sample of the video.
    await runCapture(resolveFfmpeg(), [
      ...FFMPEG_BASE_ARGS, "-y",
      "-f", "lavfi", "-i", `color=c=black:s=${W}x${H}:d=0.1,format=rgb24,geq=r=230:g='if(mod(floor(X/3),2),235,30)':b='if(mod(floor(X/3),2),235,30)'`,
      ...(type === "jpg" ? ["-pix_fmt", "yuvj444p", "-q:v", "1"] : []), "-frames:v", "1", "-update", "1", path.join(dir, `stripes.${type}`),
    ]);
    const project = makeBaseProject();
    project.media.push({ id: "stripes", kind: "image", name: "stripes", path: `stripes.${type}`, width: W, height: H, hasAudio: false, hasAlpha: false });
    const drawn = (params?: object) => renderRgbFrames(project, makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [
      makeMediaClip("stripes", 0, 1, 0, params && { effects: [{ type: "spotBlur", enabled: true, params: { left: 0.5, top: 0.25, right: 0.9, bottom: 0.75, ...params } }] }),
    ] }]), { start: 0, end: 1 / FPS });
    const plain = await drawn();
    for (const params of [{ sigma: 18 }, { sigma: 18, cornerRadius: 0.15 }, { mode: "pixelate", blockSize: 20 }]) {
      const covered = await drawn(params);
      expect(regionContrast(covered, 180, 60, 270, 120)).toBeLessThan(regionContrast(plain, 180, 60, 270, 120) * 0.6);
      let furthest = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W * 0.45; x++) {
        const a = pixelAt(plain, 0, x, y), b = pixelAt(covered, 0, x, y);
        furthest = Math.max(furthest, ...a.map((value, channel) => Math.abs(value - b[channel]!)));
      }
      // Rounding takes a level or two, and halving the colours first took fifteen or more.
      expect(furthest, JSON.stringify(params)).toBeLessThanOrEqual(4);
    }
  });

  it("covers a region up to the picture's edge when it is given as ending a little past it", async () => {
    const project = makeBaseProject();
    const drawn = (type: string, params: Record<string, unknown>) => renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("checker", 0, 1, 0, { effects: [{ type, enabled: true, params }] })],
    }]), { start: 0, end: 1 / FPS });
    for (const type of ["spotBlur", "pixelate"]) {
      const toEdge = await drawn(type, { left: 0.7, top: 0.4, right: 1, bottom: 0.6 });
      expect(regionContrast(toEdge, 10, 10, 200, 60)).toBeGreaterThan(20);
      expect(regionContrast(toEdge, 240, 80, W, 100)).toBeLessThan(15);
      for (const params of [
        { x: 0.7, y: 0.4, width: 0.32, height: 0.2 }, { left: 0.7, top: 0.4, right: 1.02, bottom: 0.6 }, { box: [0.7, 0.4, 1.02, 0.6] },
        // As percentages, which older edits can hold.
        { left: 70, top: 40, right: 100, bottom: 60 }, { x: 70, y: 40, width: 32, height: 20 },
      ]) expect([type, params, (await drawn(type, params)).equals(toEdge)]).toEqual([type, params, true]);
    }
  });

  it.each(["spotBlur", "pixelate"])("leaves no sharp line along the picture's edge under a %s region that ends there, wherever it starts", async type => {
    const project = makeBaseProject();
    const drawn = (params: Record<string, unknown>) => renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("checker", 0, 1, 0, { effects: [{ type, enabled: true, params }] })],
    }]), { start: 0, end: 1 / FPS });
    // How far apart the squares under a strip two pixels wide still are, clear of the region's other edges: 220 where it is sharp.
    const spread = (frame: Buffer, x0: number, y0: number, x1: number, y1: number) => {
      const reds = Array.from({ length: (x1 - x0) * (y1 - y0) }, (_, i) => pixelAt(frame, 0, x0 + i % (x1 - x0), y0 + Math.floor(i / (x1 - x0)))[0]);
      return Math.max(...reds) - Math.min(...reds);
    };
    expect(spread(await drawn({ left: 0.1, top: 0.1, right: 0.3, bottom: 0.3 }), W - 2, 60, W, 120)).toBeGreaterThan(200);
    expect(spread(await drawn({ left: 0.72, top: 0.2, right: 1, bottom: 0.8 }), W - 2, 60, W, 120)).toBeLessThan(60);
    expect(spread(await drawn({ left: 0.2, top: 0.82, right: 0.8, bottom: 1 }), 100, H - 2, 220, H)).toBeLessThan(60);
  });

  it.each([["spotBlur", "png"], ["pixelate", "png"], ["spotBlur", "webm"], ["pixelate", "webm"]])("leaves none under a %s region on a .%s file with an odd width and height", async (type, ending) => {
    // Squares eight pixels wide on a picture of 321 by 181, drawn at twice its size: its last column and row are two wide here.
    const file = `odd-squares.${ending}`;
    // An older FFmpeg makes a colour of an odd size one smaller.
    await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=322x182:r=30:d=0.2,format=yuv444p,geq=lum='16+219*mod(floor(X/8)+floor(Y/8),2)':cb=128:cr=128,crop=321:181:0:0:exact=1",
      ...ending === "png" ? ["-frames:v", "1"] : ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-crf", "10", "-b:v", "0", "-pix_fmt", "yuv420p"], path.join(dir, file)]);
    const project = createProject("Odd", { width: 642, height: 362, fps: 30, aspect: "custom" }), probe = await probeMedia(path.join(dir, file));
    project.media.push({ id: "odd", kind: ending === "png" ? "image" : "video", name: "Squares", path: file, ...probeToAssetFields(probe) });
    const spread = async (params: Record<string, unknown>, x0: number, y0: number, x1: number, y1: number) => {
      const timeline = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("odd", 0, 0.1, 0, { effects: [{ type, enabled: true, params }] })] }]);
      const graph = await buildFilterGraph(project, timeline, { start: 0, end: 1 / 30 }, { mediaRoot: dir, pictureOnly: true });
      const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...graph.args, "-frames:v", "1", "-pix_fmt", "gray", "-f", "rawvideo", "-"]).finally(() => graph.cleanup());
      const levels = Array.from({ length: (x1 - x0) * (y1 - y0) }, (_, i) => stdout[(y0 + Math.floor(i / (x1 - x0))) * 642 + x0 + i % (x1 - x0)]!);
      return Math.max(...levels) - Math.min(...levels);
    };
    expect(await spread({ left: 0.1, top: 0.1, right: 0.3, bottom: 0.3 }, 641, 120, 642, 240)).toBeGreaterThan(200);
    expect(await spread({ left: 0.72, top: 0.2, right: 1, bottom: 0.8 }, 638, 120, 642, 240)).toBeLessThan(60);
    expect(await spread({ left: 0.2, top: 0.82, right: 0.8, bottom: 1 }, 200, 358, 440, 362)).toBeLessThan(60);
  });

  it("flips frames horizontally and vertically via transform flipX/flipY and the flip effect", async () => {
    const project = makeBaseProject();
    // Unflipped: TL=red, TR=green, BL=blue, BR=yellow
    const tl = (b: Buffer) => pixelAt(b, 0, 40, 30);
    const tr = (b: Buffer) => pixelAt(b, 0, 280, 30);
    const bl = (b: Buffer) => pixelAt(b, 0, 40, 150);
    const br = (b: Buffer) => pixelAt(b, 0, 280, 150);

    const flippedX = await renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      clips: [makeMediaClip("quads", 0, 1, 0, { transform: { x: 0, y: 0, scale: 1, rotation: 0, flipX: true } })],
    }]), { start: 0, end: 1 / FPS });
    // After flipX: TL=green, TR=red, BL=yellow, BR=blue
    expect(tl(flippedX)[1]).toBeGreaterThan(180);
    expect(tr(flippedX)[0]).toBeGreaterThan(180);
    expect(bl(flippedX)[0]).toBeGreaterThan(180);
    expect(bl(flippedX)[1]).toBeGreaterThan(180);
    expect(br(flippedX)[2]).toBeGreaterThan(180);

    const flippedBoth = await renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      clips: [makeMediaClip("quads", 0, 1, 0, { effects: [{ type: "flip", enabled: true, params: { horizontal: true, vertical: true } }] })],
    }]), { start: 0, end: 1 / FPS });
    // After flipX + flipY: TL=yellow, BR=red
    expect(tl(flippedBoth)[0]).toBeGreaterThan(180);
    expect(tl(flippedBoth)[1]).toBeGreaterThan(180);
    expect(br(flippedBoth)[0]).toBeGreaterThan(180);
    expect(br(flippedBoth)[1]).toBeLessThan(60);
  });

  it("renders rounded PiP borders and drop shadows in both static and smooth-keyframed paths", async () => {
    const project = makeBaseProject();
    // Static PiP centered at 0.5x scale (160x90 -> x=80..240, y=45..135) over solid mid-gray (128,128,128).
    // borderWidth: 36 at 1080p -> 6 px at 180p (clear white ring), cornerRadius: 0.2, shadow offset right/down.
    const pipStatic = makeMediaClip("orange", 0, 1, 0, {
      transform: {
        x: 0, y: 0, scale: 0.5, rotation: 0, cornerRadius: 0.2,
        borderWidth: 36, borderColor: "#ffffff",
        shadow: { blur: 24, offsetX: 36, offsetY: 36, opacity: 0.85, color: "#000000" },
      },
    });
    const frameStatic = await renderRgbFrames(project, makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("gray", 0, 1, 0)] },
      { ...makeTrack("video", "V2", "v2"), clips: [pipStatic] },
    ]), { start: 0, end: 1 / FPS });

    // Center of PiP (160, 90) is orange (~200, 100, 60).
    const center = pixelAt(frameStatic, 0, 160, 90);
    expect(center[0]).toBeGreaterThan(180);
    expect(center[2]).toBeLessThan(90);

    // Outer border ring expands outward by 6 px (x=74..246, y=39..141): top border at (160, 42) is bright white (>210).
    const borderPx = pixelAt(frameStatic, 0, 160, 42);
    expect(borderPx[0]).toBeGreaterThan(210);
    expect(borderPx[1]).toBeGreaterThan(210);
    expect(borderPx[2]).toBeGreaterThan(210);

    // Shadow offset bottom-right of PiP (x=250, y=125) is noticeably darker than unshadowed far corner (x=10, y=10 ~ 128).
    const bgPx = pixelAt(frameStatic, 0, 10, 10);
    const shadowPx = pixelAt(frameStatic, 0, 250, 125);
    expect(bgPx[0]).toBeGreaterThan(118);
    expect(shadowPx[0]).toBeLessThan(bgPx[0] - 25);

    // Rounded top-left outer corner of the bordered PiP (x=75, y=40) is cut round showing neutral background (not white/orange).
    const cornerPx = pixelAt(frameStatic, 0, 75, 40);
    expect(cornerPx[0]).toBeLessThan(150);
    expect(Math.abs(cornerPx[0] - cornerPx[2])).toBeLessThan(20);

    // Keyframed animated PiP (smoothTransformStages) also renders border + shadow cleanly without crashing.
    const pipAnimated = makeMediaClip("orange", 0, 1, 0, {
      transform: {
        x: 0, y: 0, scale: 0.5, rotation: 0, cornerRadius: 0.15,
        borderWidth: 24, borderColor: "#ffffff", shadow: true,
      },
      keyframes: [
        { time: 0, transform: { x: -0.05, y: 0, scale: 0.45 }, ease: "linear" },
        { time: 0.5, transform: { x: 0.05, y: 0, scale: 0.55 }, ease: "easeInOut" },
      ],
    });
    const frameAnim = await renderRgbFrames(project, makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("gray", 0, 1, 0)] },
      { ...makeTrack("video", "V2", "v2"), clips: [pipAnimated] },
    ]), { start: 0, end: 0.2 });
    expect(frameAnim.length).toBe(5 * W * H * 3);
  });

  it("keeps the border and the shadow of a full-size clip on the clip when it gets smaller", async () => {
    // FFmpeg repeats the outermost pixels of what it moves. A full-size clip's border was cut off right there, so its colour,
    // or its shadow's, filled the picture around the clip.
    const project = makeBaseProject();
    const border = { borderWidth: 24, borderColor: "#ffff00" }, shadow = { shadow: { blur: 12, offsetX: 12, offsetY: 24, opacity: 1, color: "#ff0000" } };
    const at = (scale: number, more = {}) => ({ x: 0, y: 0, scale, rotation: 0, ...more });
    const smaller = (from: object) => [{ time: 0, transform: from, ease: "linear" as const }, { time: 0.8, transform: { scale: 1 }, ease: "linear" as const }];
    const frame = async (clip: Parameters<typeof makeMediaClip>[4], settings = {}) => renderRgbFrames({ ...project, settings: { ...project.settings, ...settings } }, makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("gray", 0, 1, 0)] },
      { ...makeTrack("video", "V2", "v2"), clips: [makeMediaClip("orange", 0, 1, 0, clip)] },
    ]), { start: 0, end: 1 / FPS });
    const far: [number, number][] = [[2, 2], [317, 2], [2, 177], [317, 177], [2, 90], [317, 90], [160, 2], [160, 177]];
    const gray = (picture: Buffer, name: string) => {
      for (const [x, y] of far) for (const level of pixelAt(picture, 0, x, y)) expect(Math.abs(level - 128), `${name} at ${x}, ${y}`).toBeLessThan(6);
    };
    // At 0.6 the clip is 192x108, from (64, 36) to (256, 144). Its border is 4 px wide at full size.
    const bordered = await frame({ transform: at(1, border), keyframes: smaller({ scale: 0.6 }) });
    gray(bordered, "border");
    for (const [x, y] of [[62, 90], [257, 90], [160, 34], [160, 145]] as const) {
      const [r, g, b] = pixelAt(bordered, 0, x, y);
      expect(Math.min(r, g) - b, `the border at ${x}, ${y}`).toBeGreaterThan(90);
    }
    const cast = await frame({ transform: at(1, shadow), keyframes: smaller({ scale: 0.6 }) });
    gray(cast, "shadow");
    const [r, g] = pixelAt(cast, 0, 160, 146);
    expect(r - g).toBeGreaterThan(90);
    gray(await frame({ transform: at(1, { ...border, ...shadow, cornerRadius: 0.1 }), keyframes: smaller({ scale: 0.6 }) }), "both, with round corners");
    gray(await frame({ transform: at(1, { ...border, ...shadow }), keyframes: smaller({ scale: 0.5, rotation: 15 }) }), "both, turning");
    // Just under full size the clip leaves room on the canvas, but not enough for its border.
    gray(await frame({ transform: at(0.5, { ...border, ...shadow }), keyframes: [{ time: 0, transform: { scale: 0.5 }, ease: "linear" }, { time: 0.8, transform: { scale: 0.96 }, ease: "linear" }] }), "never full size");
    // A mask is drawn the same way, moving or not.
    gray(await frame({ transform: at(0.6, border), mask: { shape: "rect", width: 1, height: 1, x: 0.5, y: 0.5, feather: 0, invert: false }, keyframes: [{ time: 0, transform: { scale: 0.6 }, ease: "linear" }, { time: 0.8, transform: { scale: 1.2 }, ease: "linear" }] }), "masked");
  });

  it("makes the saved pictures again only of clips whose border had no room", () => {
    const project = makeBaseProject();
    const key = (clip: Parameters<typeof makeMediaClip>[4], previousEdgeRoom?: boolean) => segmentKey(project, makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("orange", 0, 1, 0, clip)] },
    ]), { start: 0, end: 1 }, { quality: "preview", pictureOnly: true, previousEdgeRoom });
    const at = (scale: number, more = {}) => ({ x: 0, y: 0, scale, rotation: 0, ...more });
    const moving = (from: number, to: number) => [{ time: 0, transform: { scale: from }, ease: "linear" as const }, { time: 0.8, transform: { scale: to }, ease: "linear" as const }];
    const changed = (clip: Parameters<typeof makeMediaClip>[4]) => key(clip) !== key(clip, true);
    expect(changed({ transform: at(1, { borderWidth: 24 }), keyframes: moving(0.6, 1) })).toBe(true);
    expect(changed({ transform: at(1, { shadow: true }), keyframes: moving(0.6, 1) })).toBe(true);
    expect(changed({ transform: at(1, { borderWidth: 24 }), keyframes: moving(0.6, 0.97) })).toBe(true);
    // A small picture in picture always had room, one that stands still is drawn another way, and a moving crop has no border.
    expect(changed({ transform: at(1, { borderWidth: 24, shadow: true }), keyframes: moving(0.2, 0.5) })).toBe(false);
    expect(changed({ transform: at(0.6, { borderWidth: 24, shadow: true }) })).toBe(false);
    expect(changed({ transform: at(1), keyframes: moving(0.6, 1) })).toBe(false);
    expect(changed({ transform: at(1, { borderWidth: 24 }), keyframes: [{ time: 0, transform: { scale: 0.6, cropLeft: 0.2 }, ease: "linear" }, { time: 0.8, transform: { scale: 1, cropLeft: 0 }, ease: "linear" }] })).toBe(false);
  });

  it("composites layer blendMode (screen, multiply, add, overlay) accurately while preserving alpha outside scaled layers", async () => {
    const project = makeBaseProject();
    // Base gray (128,128,128), top scaled 0.5x centered orange (200,100,60) with multiply blendMode.
    // Inside box: multiply(128, 200) ~= 100, multiply(128, 60) ~= 30.
    // Outside box (x=20, y=20): MUST remain exact mid-gray (~128,128,128), NOT darkened to black!
    const mulFrame = await renderRgbFrames(project, makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("gray", 0, 1, 0)] },
      { ...makeTrack("video", "V2", "v2"), clips: [makeMediaClip("orange", 0, 1, 0, {
        blendMode: "multiply",
        transform: { x: 0, y: 0, scale: 0.5, rotation: 0 },
      })] },
    ]), { start: 0, end: 1 / FPS });

    const insideMul = pixelAt(mulFrame, 0, 160, 90);
    const outsideMul = pixelAt(mulFrame, 0, 20, 20);
    expect(insideMul[0]).toBeGreaterThan(80);
    expect(insideMul[0]).toBeLessThan(120);
    expect(insideMul[2]).toBeLessThan(48);
    expect(outsideMul[0]).toBeGreaterThan(120);
    expect(outsideMul[1]).toBeGreaterThan(120);
    expect(outsideMul[2]).toBeGreaterThan(120);

    // ColorClip with screen blendMode + partial opacity brightens mid-gray inside the box while leaving outside gray.
    const screenFrame = await renderRgbFrames(project, makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("gray", 0, 1, 0)] },
      { ...makeTrack("video", "V2", "v2"), clips: [{
        id: "col1", kind: "color", color: "#ff4040", timelineIn: 0, timelineOut: 1,
        opacity: 0.8, enabled: true, blendMode: "screen",
        transform: { x: 0, y: 0, scale: 0.5, rotation: 0 }, effects: [],
      }] },
    ]), { start: 0, end: 1 / FPS });
    const insideScreen = pixelAt(screenFrame, 0, 160, 90);
    const outsideScreen = pixelAt(screenFrame, 0, 20, 20);
    expect(insideScreen[0]).toBeGreaterThan(215);
    expect(outsideScreen[0]).toBeGreaterThan(120);
    expect(outsideScreen[0]).toBeLessThan(136);
  });

  it("holds a single frame silently for freezeFrame: true", async () => {
    const project = makeBaseProject();
    // Freeze at sourceIn=1.4 (green second of rgb3s.mp4) for 1.5 seconds.
    const clip = makeMediaClip("rgb", 1.4, 2.9, 0, { freezeFrame: true });
    const tl = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [clip] }]);
    const frames = await renderRgbFrames(project, tl, { start: 0, end: 1.0 });
    // First, middle, and last rendered frames are all green!
    for (const f of [0, 12, 24]) {
      const px = pixelAt(frames, f, 160, 90);
      expect(px[1]).toBeGreaterThan(180);
      expect(px[0]).toBeLessThan(60);
      expect(px[2]).toBeLessThan(60);
    }
    // Audio is completely silent.
    const pcm = await renderAudioPcm(project, tl, { start: 0, end: 1.0 });
    const rms = channelRms(pcm);
    expect(rms.left).toBeLessThan(1e-4);
    expect(rms.right).toBeLessThan(1e-4);
  });

  it("plays video and audio in reverse seamlessly across both full and split-segment renders", async () => {
    const project = makeBaseProject();
    // rgb3s.mp4 is sec 0..1 red (loud 0.8), sec 1..2 green (0.4), sec 2..3 blue (quiet 0.1).
    // Reversed: t=0..1 is blue (quiet), t=1..2 is green, t=2..3 is red (loud).
    const clip = makeMediaClip("rgb", 0, 3, 0, { reverse: true });
    const tl = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [clip] }]);

    // Split across two independent segment renders [0, 1.5] and [1.5, 3.0].
    const segA = await renderRgbFrames(project, tl, { start: 0, end: 1.5 });
    const segB = await renderRgbFrames(project, tl, { start: 1.5, end: 3.0 });

    const startPx = pixelAt(segA, 5, 160, 90);   // t=0.2s -> blue
    const midAPx = pixelAt(segA, 30, 160, 90);   // t=1.2s -> green
    const midBPx = pixelAt(segB, 5, 160, 90);    // t=1.7s -> green
    const endPx = pixelAt(segB, 30, 160, 90);    // t=2.7s -> red

    expect(startPx[2]).toBeGreaterThan(180);
    expect(midAPx[1]).toBeGreaterThan(170);
    expect(midBPx[1]).toBeGreaterThan(170);
    expect(endPx[0]).toBeGreaterThan(180);

    // Single-frame seek preview on reversed clip matches reversed time (t=0.2s -> blue, t=2.7s -> red).
    const singleStart = await buildFilterGraph(project, tl, { start: 0.2, end: 0.2 + 1 / FPS }, { mediaRoot: dir, pictureOnly: true, singleFrame: true });
    const singleEnd = await buildFilterGraph(project, tl, { start: 2.7, end: 2.7 + 1 / FPS }, { mediaRoot: dir, pictureOnly: true, singleFrame: true });
    try {
      const fStart = (await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...singleStart.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])).stdout;
      const fEnd = (await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...singleEnd.args, "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])).stdout;
      expect(pixelAt(fStart, 0, 160, 90)[2]).toBeGreaterThan(180);
      expect(pixelAt(fEnd, 0, 160, 90)[0]).toBeGreaterThan(180);
    } finally {
      await singleStart.cleanup();
      await singleEnd.cleanup();
    }

    // Reversed audio: quiet in first second (~0.1), loud in last second (~0.8).
    const pcm = await renderAudioPcm(project, tl, { start: 0, end: 3.0 });
    const firstSec = channelRms(pcm, 4800, 43200);
    const lastSec = channelRms(pcm, 100800, 139200);
    expect(lastSec.left).toBeGreaterThan(firstSec.left * 3);
  });

  it("renders smooth speedKeyframes ramps in sync for video and audio", async () => {
    const project = makeBaseProject();
    // Linear ramp 1x -> 2x over 2 s consumes 3 s of source (red -> green -> blue) in exactly 2.0 s.
    const clip = makeMediaClip("rgb", 0, 3, 0, {
      speedKeyframes: [
        { time: 0, speed: 1, ease: "linear" },
        { time: 2, speed: 2, ease: "linear" },
      ],
    });
    const tl = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [clip] }]);
    const frames = await renderRgbFrames(project, tl, { start: 0, end: 2.0 });
    expect(frames.length).toBe(50 * W * H * 3);

    // At t=0.4s (source ~0.44s -> red), at t=1.1s (source ~1.40s -> green), at t=1.8s (source ~2.61s -> blue).
    expect(pixelAt(frames, 10, 160, 90)[0]).toBeGreaterThan(180);
    expect(pixelAt(frames, 27, 160, 90)[1]).toBeGreaterThan(170);
    expect(pixelAt(frames, 45, 160, 90)[2]).toBeGreaterThan(180);

    // Audio plays non-silently across the exact 2.0 s duration and decreases in loudness as source advances red->blue.
    const pcm = await renderAudioPcm(project, tl, { start: 0, end: 2.0 });
    const early = channelRms(pcm, 4800, 24000);
    const late = channelRms(pcm, 72000, 91200);
    expect(early.left).toBeGreaterThan(0.2);
    expect(early.left).toBeGreaterThan(late.left * 2);
  });

  // FFmpeg refuses an expression that is nested about a hundred deep.
  it("draws a speed that changes for a long time and a clip with hundreds of keyframes", async () => {
    const project = makeBaseProject();
    const keyframes = Array.from({ length: 240 }, (_, i) => ({ time: i / 20, ease: "linear" as const, transform: { scale: 1.2 + (i % 2) / 10 } }));
    const speedKeyframes = [{ time: 0, speed: 0.2, ease: "linear" as const }, { time: 12, speed: 0.3, ease: "linear" as const }];
    // The three seconds of the recording are red, green and blue. Both clips take twelve for them.
    for (const changes of [{ speedKeyframes }, { speed: 0.25, keyframes }]) {
      const tl = makeTimeline(project.id, [{ ...makeTrack("video", "V1"), clips: [makeMediaClip("rgb", 0, 3, 0, changes)] }]);
      const frames = await renderRgbFrames(project, tl, { start: 0, end: 12 });
      const brightest = [1, 6, 11].map(second => { const color = [...pixelAt(frames, second * FPS, 160, 90)]; return color.indexOf(Math.max(...color)); });
      expect(brightest).toEqual([0, 1, 2]);
    }
  }, 120_000);

  it("keeps ramped sound present through the last slice and out of the following shot in preview and export", async () => {
    const project = makeBaseProject();
    const file = path.join(dir, "ramp-tone.wav");
    await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", file]);
    project.media.push({ id: "tone", kind: "audio", name: "tone", path: file, duration: 6, hasAudio: true });
    for (const [from, to] of [[0.25, 0.75], [1, 2], [0.5, 0.1]] as const) {
      // Each consumes 4 * average speed seconds of the tone in four seconds, followed by a silent second.
      const clip = makeMediaClip("tone", 0, 2 * (from + to), 0, {
        speedKeyframes: [{ time: 0, speed: from, ease: "linear" }, { time: 4, speed: to, ease: "linear" }],
      });
      const timeline = makeTimeline(project.id, [
        { ...makeTrack("video", "V1"), clips: [makeMediaClip("gray", 0, 5, 0)] },
        { ...makeTrack("audio", "A1"), clips: [clip] },
      ]);
      const opts = { mediaRoot: dir };
      const section = await renderSectionSound(project, timeline, { start: 0, end: 5 }, dir, opts);
      const program = await renderProgramAudio(project, timeline, dir, opts);
      for (const sound of [section, program]) {
        const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, "-i", sound, "-ac", "2", "-ar", "48000", "-f", "f32le", "-"]);
        const pcm = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4);
        expect(pcm.length).toBeGreaterThanOrEqual(5 * 48000 * 2);
        // Each 20 ms window contains signal, including the end. Allow a small AAC ringing margin at the cut.
        for (let at = 0; at < 4 * 48000; at += 960) expect(channelRms(pcm, at, at + 960).left).toBeGreaterThan(0.01);
        expect(channelRms(pcm, 4 * 48000 + 480).left).toBeLessThan(0.001);
      }
    }
  });

  it.each([["wav", "pcm_s16le"], ["flac", "flac"]])("mixes a ramp whose last samples start late in a long %s frame", async (ext, codec) => {
    const project = makeBaseProject();
    const file = path.join(dir, `long-frames.${ext}`);
    await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10,volume=4", "-c:a", codec, file]);
    project.media.push({ id: "tone", kind: "audio", name: "tone", path: file, duration: 10, hasAudio: true });
    const clip = makeMediaClip("tone", 1, 9.1, 0, {
      speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 6, speed: 1.5, ease: "linear" }],
    });
    const pcm = await renderAudioPcm(project, makeTimeline(project.id, [{ ...makeTrack("audio", "A1"), clips: [clip] }]), { start: 0, end: 6.4 });
    for (let at = 0; at < 6.4 * 48000; at += 960) expect(channelRms(pcm, at, at + 960).left).toBeGreaterThan(0.1);
  });

  it("retires only audible ramp mixes and preserves the original picture and unaffected sections", () => {
    const project = makeBaseProject();
    const clip = makeMediaClip("rgb", 0, 3, 0, {
      speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 2, ease: "linear" }],
    });
    const tl = makeTimeline(project.id, [{ ...makeTrack("video", "V1"), clips: [clip] }]);
    const key = (previousRampAudio: boolean, pictureOnly = false, start = 0) => segmentKey(project, tl, { start, end: start + 2 },
      { quality: "preview", pictureOnly, previousRampAudio });
    expect(key(false)).not.toEqual(key(true));
    expect(key(false, true)).toEqual(key(true, true));
    expect(key(false, false, 2)).toEqual(key(true, false, 2));
    clip.volume = 0;
    expect(key(false)).toEqual(key(true));
  });

  it("executes deesser, declick, pan, reverb, vignette, grain, and videoDenoise cleanly in FFmpeg", async () => {
    const project = makeBaseProject();
    // Video polish: vignette darkens corners relative to center; grain raises variance on solid gray; videoDenoise runs cleanly.
    const vignetteFrame = await renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      clips: [makeMediaClip("gray", 0, 1, 0, {
        effects: [
          { type: "vignette", enabled: true, params: { amount: 0.9 } },
          { type: "videoDenoise", enabled: true, params: { amount: 0.4 } },
        ],
      })],
    }]), { start: 0, end: 1 / FPS });
    expect(pixelAt(vignetteFrame, 0, 160, 90)[0]).toBeGreaterThan(pixelAt(vignetteFrame, 0, 5, 5)[0] + 20);

    const grainFrame = await renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      clips: [makeMediaClip("gray", 0, 1, 0, {
        effects: [{ type: "grain", enabled: true, params: { amount: 0.8 } }],
      })],
    }]), { start: 0, end: 1 / FPS });
    expect(regionContrast(grainFrame, 40, 40, 280, 140)).toBeGreaterThan(3);

    // Audio polish: pan hard-right puts >10x more energy on right channel than left; deesser/declick/reverb run cleanly.
    const polishedAudio = await renderAudioPcm(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      clips: [makeMediaClip("rgb", 0, 1, 0, {
        effects: [
          { type: "deesser", enabled: true, params: { intensity: 0.5 } },
          { type: "declick", enabled: true, params: { threshold: 2 } },
          { type: "reverb", enabled: true, params: { mix: 0.25, decay: 0.4, delay: 40 } },
          { type: "pan", enabled: true, params: { value: 1 } },
        ],
      })],
    }]), { start: 0, end: 1.0 });
    const rms = channelRms(polishedAudio, 2400, 45600);
    expect(rms.right).toBeGreaterThan(0.1);
    expect(rms.right).toBeGreaterThan(rms.left * 10);
  });

  it("preserves decoded reversed and hard-panned audio through picture sync", async () => {
    const project = makeBaseProject();
    const before = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"),
      effects: [{ type: "pan", enabled: true, params: { value: -1 } }],
      clips: [makeMediaClip("rgb", 0.2, 2.8, 0, { reverse: true })] }]);
    const synced = applyOps(before, pictureSyncOps(before, project.media, "rgb", 0.1).ops);
    const range = { start: 0, end: 2.5 };
    const original = await renderAudioPcm(project, before, range), actual = await renderAudioPcm(project, synced, range);
    expect(channelRms(original).left).toBeGreaterThan(0.01);
    expect(channelRms(original).right).toBeLessThan(0.00001);
    const bytes = (pcm: Float32Array) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    expect(bytes(actual).equals(bytes(original))).toBe(true);
  });

  it("applies Track.effects and master Timeline.audioEffects across buildFilterGraph, segmentKey, and renderProgramAudio (>16 clips)", async () => {
    const project = makeBaseProject();
    // Track-level flipX applies to clips on the track without per-clip transform.
    const trackFlip = await renderRgbFrames(project, makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      effects: [{ type: "flip", enabled: true, params: { horizontal: true } }],
      clips: [makeMediaClip("quads", 0, 1, 0)],
    }]), { start: 0, end: 1 / FPS });
    expect(pixelAt(trackFlip, 0, 40, 30)[1]).toBeGreaterThan(180); // TL is green

    // Master Timeline.audioEffects pans the combined two-track audio hard-right and invalidates audio segmentKey (not pictureOnly).
    const baseTl = makeTimeline(project.id, [
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("rgb", 0, 1, 0)] },
      { ...makeTrack("audio", "A2", "a2"), effects: [{ type: "pan", enabled: true, params: { value: -1 } }], clips: [makeMediaClip("rgb", 1, 2, 0)] },
    ]);
    const masterTl = makeTimeline(project.id, baseTl.tracks, [
      { type: "limiter", enabled: true, params: { limitDb: -1 } },
      { type: "pan", enabled: true, params: { value: 1 } },
    ]);

    expect(segmentKey(project, baseTl, { start: 0, end: 1 }, { pictureOnly: true }))
      .toBe(segmentKey(project, masterTl, { start: 0, end: 1 }, { pictureOnly: true }));
    expect(segmentKey(project, baseTl, { start: 0, end: 1 }, {}))
      .not.toBe(segmentKey(project, masterTl, { start: 0, end: 1 }, {}));

    const masterPcm = await renderAudioPcm(project, masterTl, { start: 0, end: 1.0 });
    const masterRms = channelRms(masterPcm, 2400, 45600);
    expect(masterRms.right).toBeGreaterThan(0.2);
    expect(masterRms.right).toBeGreaterThan(masterRms.left * 10);

    // Exercise renderProgramAudio > 16 clips segmented path with master Timeline.audioEffects!
    const manyClips = Array.from({ length: 18 }, (_, i) => makeMediaClip("rgb", 0, 0.2, i * 0.2, { id: `c_${i}` }));
    const busyTl = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: manyClips }], [
      { type: "limiter", enabled: true, params: { limitDb: -1.5 } },
      { type: "pan", enabled: true, params: { value: 1 } },
    ]);
    const cacheDir = path.join(dir, "audio-cache");
    await fs.mkdir(cacheDir, { recursive: true });
    const progFile = await renderProgramAudio(project, busyTl, cacheDir, { mediaRoot: dir, tempDir: dir });
    const { stdout } = await runCapture(resolveFfmpeg(), [
      ...FFMPEG_BASE_ARGS, "-i", progFile, "-f", "f32le", "-ac", "2", "-ar", "48000", "-",
    ], { maxStdout: 32 * 1024 * 1024 });
    const progPcm = new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
    const progRms = channelRms(progPcm, 4800, Math.floor(progPcm.length / 2) - 4800);
    expect(progRms.right).toBeGreaterThan(0.15);
    expect(progRms.right).toBeGreaterThan(progRms.left * 10);
  });

  it("previews a track's blur at the strength the export has, from the footage as shot and not its small copy", async () => {
    // Stripes 16 pixels wide, and the half-size copy a preview reads in their place.
    const bars = "if(mod(floor(X/16),2),240,20)";
    await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, "-y", "-f", "lavfi", "-i",
      `color=c=black:s=${W}x${H}:r=${FPS}:d=1,format=rgb24,geq=r='${bars}':g='${bars}':b='${bars}'`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "stripes.mp4")]);
    await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, "-y", "-i", path.join(dir, "stripes.mp4"), "-vf", `scale=${W / 2}:${H / 2}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "stripes-small.mp4")]);
    const project = makeBaseProject();
    project.media.push({ id: "stripes", kind: "video", name: "stripes.mp4", path: "stripes.mp4", duration: 1, width: W, height: H, fps: FPS, hasAudio: false, hasAlpha: false });
    /** How far apart the light and dark stripes are across the middle of a half-size preview, and whether it read the small copy. */
    const preview = async (effects: Timeline["tracks"][number]["effects"], small: boolean) => {
      let asked = 0;
      const timeline = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), effects, clips: [makeMediaClip("stripes", 0, 1, 0)] }]);
      const graph = await buildFilterGraph(project, timeline, { start: 0.4, end: 0.4 + 1 / FPS }, { mediaRoot: dir, pictureOnly: true, width: W / 2, height: H / 2,
        ...(small ? { pictureSource: async () => { asked++; return { file: path.join(dir, "stripes-small.mp4"), start: 0 }; } } : {}) });
      try {
        const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_BASE_ARGS, ...graph.args, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]);
        const row = Array.from({ length: W / 2 - 40 }, (_, i) => stdout[((H / 4) * (W / 2) + i + 20) * 3]!);
        return { contrast: Math.max(...row) - Math.min(...row), asked };
      } finally { await graph.cleanup(); }
    };
    const blur = [{ type: "blur", enabled: true, params: { sigma: 6 } }];
    const fromOriginal = await preview(blur, false), withCopy = await preview(blur, true);
    // On the original the stripes are softened and still there; on the copy the same blur all but wipes them out.
    expect(fromOriginal.contrast).toBeGreaterThan(80);
    expect(withCopy).toEqual({ contrast: fromOriginal.contrast, asked: 0 });
    // A look that doesn't work in pixels, and a track's sound effects, still preview from the small copy.
    expect((await preview([{ type: "saturation", enabled: true, params: { value: 1.2 } }, { type: "compressor", enabled: true, params: {} }], true)).asked).toBe(1);
    expect((await preview([{ type: "blur", enabled: false, params: { sigma: 6 } }], true)).asked).toBe(1);
  });
});
