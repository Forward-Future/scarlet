import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProject, makeMediaClip, makeTrack, type Timeline } from "@scarlet/timeline";
import { buildFilterGraph } from "./graph.js";
import { effectFilters, hasActivePanEffect } from "./effects.js";
import { FFMPEG_BASE_ARGS, resolveFfmpeg, runCapture } from "./exec.js";
import { renderProgramAudio } from "./programAudio.js";
import { deliveryPicture, segmentKey } from "./segmentKey.js";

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

  // 5. 1-second mono 440Hz audio and 5.1 surround audio with 440Hz signal only in FC (center dialogue).
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1,volume=4",
    "-ac", "1", path.join(dir, "mono1s.wav"),
  ]);
  await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1,volume=4",
    "-af", "pan=5.1|FC=c0",
    path.join(dir, "fc51_1s.wav"),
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
    { id: "mono", kind: "audio", name: "mono1s.wav", path: "mono1s.wav", duration: 1, hasAudio: true, hash: "sha-mono1s" },
    { id: "fc51", kind: "audio", name: "fc51_1s.wav", path: "fc51_1s.wav", duration: 1, hasAudio: true, hash: "sha-fc51_1s" },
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
      ...FFMPEG_BASE_ARGS, ...graph.args, "-f", "f32le", "-ac", String(project.settings.audioChannels), "-ar", "48000", "-",
    ], { maxStdout: 32 * 1024 * 1024 });
    return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
  } finally {
    await graph.cleanup();
  }
}

async function decodeAudioPcm(file: string, channels: number): Promise<Float32Array> {
  const { stdout } = await runCapture(resolveFfmpeg(), [
    ...FFMPEG_BASE_ARGS, "-i", file, "-f", "f32le", "-ac", String(channels), "-ar", "48000", "-",
  ], { maxStdout: 32 * 1024 * 1024 });
  return new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.byteLength / 4));
}

function monoRms(pcm: Float32Array, startFrame = 0, endFrame?: number): number {
  const lo = Math.max(0, Math.min(pcm.length, startFrame));
  const hi = Math.max(lo, Math.min(pcm.length, endFrame ?? pcm.length));
  let sum = 0;
  for (let i = lo; i < hi; i++) sum += pcm[i]! * pcm[i]!;
  return Math.sqrt(sum / Math.max(1, hi - lo));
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

  it("pans mono clips, track-level pan, 5.1 center dialogue, and mono projects without silencing audio", async () => {
    const project = makeBaseProject();

    // 1. Mono clip + pan hard right (value: 1): strong signal on R, near silence on L (buildFilterGraph + renderProgramAudio).
    const monoHardRightTl = makeTimeline(project.id, [{
      ...makeTrack("audio", "A1", "a1"),
      clips: [makeMediaClip("mono", 0, 1, 0, {
        effects: [{ type: "pan", enabled: true, params: { value: 1 } }],
      })],
    }]);
    const monoHardRightRms = channelRms(await renderAudioPcm(project, monoHardRightTl, { start: 0, end: 1 }), 2400, 45600);
    expect(monoHardRightRms.right).toBeGreaterThan(0.1);
    expect(monoHardRightRms.right).toBeGreaterThan(monoHardRightRms.left * 10);

    const panCacheDir = path.join(dir, "pan-audio-cache");
    await fs.mkdir(panCacheDir, { recursive: true });
    const progPanFile = await renderProgramAudio(project, monoHardRightTl, panCacheDir, { mediaRoot: dir, tempDir: dir });
    const progPanRms = channelRms(await decodeAudioPcm(progPanFile, 2), 2400, 45600);
    expect(progPanRms.right).toBeGreaterThan(0.1);
    expect(progPanRms.right).toBeGreaterThan(progPanRms.left * 10);

    // 2. Mono clip + pan partial right (value: 0.5): both channels audible, right louder than left (~cos(pi/4)).
    const monoPartialRightTl = makeTimeline(project.id, [{
      ...makeTrack("audio", "A1", "a1"),
      clips: [makeMediaClip("mono", 0, 1, 0, {
        effects: [{ type: "pan", enabled: true, params: { value: 0.5 } }],
      })],
    }]);
    const monoPartialRms = channelRms(await renderAudioPcm(project, monoPartialRightTl, { start: 0, end: 1 }), 2400, 45600);
    expect(monoPartialRms.left).toBeGreaterThan(0.05);
    expect(monoPartialRms.right).toBeGreaterThan(monoPartialRms.left);
    expect(monoPartialRms.left / monoPartialRms.right).toBeCloseTo(Math.SQRT1_2, 1);

    // 3. Mono clip + track-level pan hard right (verifies track.effects merge path).
    const monoTrackRightTl = makeTimeline(project.id, [{
      ...makeTrack("audio", "A1", "a1"),
      effects: [{ type: "pan", enabled: true, params: { value: 1 } }],
      clips: [makeMediaClip("mono", 0, 1, 0)],
    }]);
    const monoTrackRms = channelRms(await renderAudioPcm(project, monoTrackRightTl, { start: 0, end: 1 }), 2400, 45600);
    expect(monoTrackRms.right).toBeGreaterThan(0.1);
    expect(monoTrackRms.right).toBeGreaterThan(monoTrackRms.left * 10);

    // 4. 5.1 clip with signal only in FC (center dialogue) + pan hard right: center dialogue preserved on R.
    const fc51HardRightTl = makeTimeline(project.id, [{
      ...makeTrack("audio", "A1", "a1"),
      clips: [makeMediaClip("fc51", 0, 1, 0, {
        effects: [{ type: "pan", enabled: true, params: { value: 1 } }],
      })],
    }]);
    const fc51Rms = channelRms(await renderAudioPcm(project, fc51HardRightTl, { start: 0, end: 1 }), 2400, 45600);
    expect(fc51Rms.right).toBeGreaterThan(0.1);
    expect(fc51Rms.right).toBeGreaterThan(fc51Rms.left * 10);

    // 5. Mono project (audioChannels: 1) + mono clip + pan hard right still renders audible mono output.
    const monoProject = { ...project, settings: { ...project.settings, audioChannels: 1 as const } };
    expect(monoRms(await renderAudioPcm(monoProject, monoHardRightTl, { start: 0, end: 1 }), 2400, 45600))
      .toBeGreaterThan(0.1);

    // 6. Mono project (audioChannels: 1) + master-bus Timeline.audioEffects pan hard right stays audible
    // across buildFilterGraph, renderProgramAudio (<=16 clips), and renderProgramAudio (>16 clips).
    const monoMasterPanTl = makeTimeline(project.id, [
      { ...makeTrack("audio", "A1", "a1"), clips: [makeMediaClip("mono", 0, 1, 0)] },
    ], [{ type: "pan", enabled: true, params: { value: 1 } }]);
    expect(monoRms(await renderAudioPcm(monoProject, monoMasterPanTl, { start: 0, end: 1 }), 2400, 45600))
      .toBeGreaterThan(0.1);

    const monoProgShort = await renderProgramAudio(monoProject, monoMasterPanTl, panCacheDir, { mediaRoot: dir, tempDir: dir });
    expect(monoRms(await decodeAudioPcm(monoProgShort, 1), 2400, 45600)).toBeGreaterThan(0.1);

    const monoManyClips = Array.from({ length: 18 }, (_, i) => makeMediaClip("mono", 0, 0.2, i * 0.2, { id: `mc_${i}` }));
    const monoMasterBusyTl = makeTimeline(project.id, [
      { ...makeTrack("audio", "A1", "a1"), clips: monoManyClips },
    ], [{ type: "pan", enabled: true, params: { value: 1 } }]);
    const monoProgBusy = await renderProgramAudio(monoProject, monoMasterBusyTl, panCacheDir, { mediaRoot: dir, tempDir: dir });
    const monoProgBusyPcm = await decodeAudioPcm(monoProgBusy, 1);
    expect(monoRms(monoProgBusyPcm, 4800, monoProgBusyPcm.length - 4800)).toBeGreaterThan(0.1);
  });

  it("prefixes stereo normalization in pan, detects active pan, and keeps pictureOnly keys isolated", () => {
    const project = makeBaseProject();
    const monoProject = { ...project, settings: { ...project.settings, audioChannels: 1 as const } };
    const ctx = { mediaRoot: dir, warn: () => {} };

    // Active pan (including aliases) prefixes stereo normalization; zero, sub-threshold, and disabled emit nothing.
    expect(effectFilters([{ type: "pan", enabled: true, params: { value: 1 } }], "audio", ctx))
      .toEqual(["aformat=channel_layouts=stereo,pan=stereo|c0=0*c0|c1=1*c1"]);
    expect(effectFilters([{ type: "pan", enabled: true, params: { pan: -1 } }], "audio", ctx))
      .toEqual(["aformat=channel_layouts=stereo,pan=stereo|c0=1*c0|c1=0*c1"]);
    expect(effectFilters([{ type: "pan", enabled: true, params: { balance: 0.5 } }], "audio", ctx))
      .toEqual(["aformat=channel_layouts=stereo,pan=stereo|c0=0.7071*c0|c1=1*c1"]);
    expect(effectFilters([{ type: "pan", enabled: true, params: { value: 0 } }], "audio", ctx)).toEqual([]);
    expect(effectFilters([{ type: "pan", enabled: true, params: { value: 1e-5 } }], "audio", ctx)).toEqual([]);
    expect(effectFilters([{ type: "pan", enabled: false, params: { value: 1 } }], "audio", ctx)).toEqual([]);

    // Direct unit checks for hasActivePanEffect (aliases, thresholds, disabled, non-pan, undefined).
    expect(hasActivePanEffect(undefined)).toBe(false);
    expect(hasActivePanEffect([])).toBe(false);
    expect(hasActivePanEffect([{ type: "limiter", enabled: true, params: { limitDb: -1 } }])).toBe(false);
    expect(hasActivePanEffect([{ type: "pan", enabled: false, params: { value: 1 } }])).toBe(false);
    expect(hasActivePanEffect([{ type: "pan", enabled: true, params: { value: 0 } }])).toBe(false);
    expect(hasActivePanEffect([{ type: "pan", enabled: true, params: { value: 1e-5 } }])).toBe(false);
    expect(hasActivePanEffect([{ type: "pan", enabled: true, params: {} }])).toBe(false);
    expect(hasActivePanEffect([{ type: "pan", enabled: true, params: { value: 1 } }])).toBe(true);
    expect(hasActivePanEffect([{ type: "pan", enabled: true, params: { pan: -0.5 } }])).toBe(true);
    expect(hasActivePanEffect([{ type: "pan", enabled: true, params: { balance: 1e-4 } }])).toBe(true);

    // pictureOnly: true ignores track pan, mono-project master-bus pan, and deliveryPicture-filtered clip pan.
    const monoPlainTl = makeTimeline(project.id, [{ ...makeTrack("audio", "A1", "a1"), clips: [makeMediaClip("mono", 0, 1, 0)] }]);
    const monoTrackRightTl = makeTimeline(project.id, [{
      ...makeTrack("audio", "A1", "a1"),
      effects: [{ type: "pan", enabled: true, params: { value: 1 } }],
      clips: [makeMediaClip("mono", 0, 1, 0)],
    }]);
    const monoMasterPanTl = makeTimeline(project.id, monoPlainTl.tracks, [{ type: "pan", enabled: true, params: { value: 1 } }]);
    const videoPlainTl = makeTimeline(project.id, [{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("rgb", 0, 1, 0)] }]);
    const videoPanTl = makeTimeline(project.id, [{
      ...makeTrack("video", "V1", "v1"),
      clips: [makeMediaClip("rgb", 0, 1, 0, { effects: [{ type: "pan", enabled: true, params: { value: 1 } }] })],
    }]);

    expect(segmentKey(project, monoTrackRightTl, { start: 0, end: 1 }, { quality: "preview", pictureOnly: true }))
      .toBe(segmentKey(project, monoPlainTl, { start: 0, end: 1 }, { quality: "preview", pictureOnly: true }));
    expect(segmentKey(monoProject, monoMasterPanTl, { start: 0, end: 1 }, { quality: "preview", pictureOnly: true }))
      .toBe(segmentKey(monoProject, monoPlainTl, { start: 0, end: 1 }, { quality: "preview", pictureOnly: true }));
    expect(segmentKey(project, deliveryPicture(project, videoPanTl), { start: 0, end: 1 }, { quality: "preview", pictureOnly: true }))
      .toBe(segmentKey(project, deliveryPicture(project, videoPlainTl), { start: 0, end: 1 }, { quality: "preview", pictureOnly: true }));
  });
});
