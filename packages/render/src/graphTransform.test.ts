import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { speedRampSlices, type KeyframeEase, type MediaAsset, type MediaClip } from "@scarlet/timeline";
import { ffmpegMajor, resolveFfmpeg, runCapture } from "./exec.js";
import {
  animatedCropFilter,
  easeExpr,
  fittedLayerSize,
  hasAnimatedCrop,
  hasAnimatedTransform,
  holdsFrame,
  keyframeExpr,
  maskFilter,
  needsPerspectiveStage,
  pictureEase,
  previewCopyHeight,
  proxyHeightForClip,
  resolveTransform,
  roundedCanvasAspect,
  smoothTransformStages,
  smoothWorkingSize,
  speedRampPtsExpr,
  stopsShort,
  transformChain,
  usesExtendedMotion,
} from "./graphTransform.js";

it("asks for a full-size picture, not a negative one, when a clip's crops add up past the whole frame", () => {
  const asset = { id: "a", kind: "video", name: "A", path: "a.mp4", width: 1920, height: 1080 } as MediaAsset;
  const clip = (crop: Partial<NonNullable<MediaClip["transform"]>>) => ({ kind: "media", effects: [],
    transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...crop } }) as unknown as MediaClip;
  expect(proxyHeightForClip(clip({}), asset, 1920, 1080)).toBe(1080);
  // Drawn as a sliver of the frame (the render keeps at least 1 percent each way), so it needs the most detail.
  for (const crop of [{ cropLeft: 0.7, cropRight: 0.6 }, { cropTop: 0.5, cropBottom: 0.5 }, { cropTop: 1, cropBottom: 1 }]) {
    expect(proxyHeightForClip(clip(crop), asset, 1920, 1080)).toBeGreaterThanOrEqual(1080);
  }
});

it("holds a frame longer only the pictures that would end a frame early", () => {
  const fps = 30;
  const held = (start: number, end: number) => ({ local0: 0, pos: start / fps, vis: (end - start) / fps, clipDur: (end - start) / fps });
  const short = (start: number, end: number, card = false) => stopsShort(held(start, end), fps, card);
  // On whole frames, or ending more than half a frame into one, it lasted: its recipe and its cached sections stand.
  expect([[0, 10], [3, 9], [0, 10.6], [3.7, 9.6]].map(([a, b]) => short(a!, b!))).toEqual([false, false, false, false]);
  // The two charts of the 2026-12-15 edit, one that rounded down at both ends, and a sliver at a section's start.
  expect([[0, 10.408], [3.49, 8.98], [0, 0.408]].map(([a, b]) => short(a!, b!))).toEqual([true, true, true]);
  expect(holdsFrame(held(0, 0.408), fps)).toBe(true);
  // A colour card's length is rounded up, so only one that starts early in a frame and ends early in another stops short.
  expect([[0, 10.408], [3.49, 8.98], [3.4, 9.1], [3.7, 9.3]].map(([a, b]) => short(a!, b!, true))).toEqual([false, false, true, false]);
  // Ending within a millisecond of a frame's time is not into it.
  expect([short(0, 10.02), holdsFrame(held(0, 0.02), fps)]).toEqual([false, false]);
});

it("asks a moving or zooming clip for the picture its closest pose needs, which a preview may stretch a little", () => {
  const asset = { id: "a", kind: "video", name: "A", path: "a.mp4", width: 3840, height: 2160 } as MediaAsset;
  const transform = { x: 0, y: 0, scale: 1, rotation: 0 };
  const zoom = { kind: "media", effects: [], transform,
    keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 2, transform: { scale: 1.28 }, ease: "linear" }] } as unknown as MediaClip;
  // Before, any keyframe sent the clip to the 4K original.
  expect(proxyHeightForClip(zoom, asset, 1280, 720)).toBe(Math.ceil(720 * 1.28));
  // An animated crop counts at its tightest.
  const crop = { ...zoom, keyframes: [{ time: 0, transform: {}, ease: "linear" }, { time: 1, transform: { cropLeft: 0.25, cropRight: 0.25 }, ease: "linear" }] } as unknown as MediaClip;
  expect(proxyHeightForClip(crop, asset, 1280, 720)).toBe(Math.ceil(Math.min(720, 1280 * 2160 / (3840 * 0.5))));
  // A 720 copy serves that punch-in in the player.
  expect(previewCopyHeight(proxyHeightForClip(zoom, asset, 1280, 720)!)).toBeLessThanOrEqual(720);
  expect(previewCopyHeight(720)).toBe(534);
  // Reversed or speed-ramped clips still read the original.
  expect(proxyHeightForClip({ ...zoom, reverse: true } as MediaClip, asset, 1280, 720)).toBeUndefined();
});

it("asks for the original picture, not a smaller copy, under a track effect that works in pixels", () => {
  const asset = { id: "a", kind: "video", name: "A", path: "a.mp4", width: 3840, height: 2160 } as MediaAsset;
  const clip = { kind: "media", effects: [] } as unknown as MediaClip;
  const on = (type: string, enabled = true) => [{ type, enabled, params: {} }];
  expect(proxyHeightForClip(clip, asset, 960, 540)).toBe(540);
  // A blur's reach is in pixels of the picture it is given: on a copy a quarter the size it would be four times as strong.
  for (const type of ["blur", "spotBlur", "pixelate", "sharpen", "grain", "videoDenoise"]) {
    expect(proxyHeightForClip(clip, asset, 960, 540, on(type)), type).toBeUndefined();
    expect(proxyHeightForClip({ ...clip, effects: on(type) }, asset, 960, 540), type).toBeUndefined();
  }
  // A look that is the same at any size, a track's sound, and an effect switched off leave the copy usable.
  for (const effects of [on("color"), on("lut"), on("vignette"), on("flip"), on("compressor"), on("blur", false), []]) {
    expect(proxyHeightForClip(clip, asset, 960, 540, effects)).toBe(540);
    expect(proxyHeightForClip({ ...clip, effects }, asset, 960, 540)).toBe(540);
  }
});

describe("long tracks of keyframes", () => {
  /** What FFmpeg makes of an expression at every hundredth of a second. */
  const evaluated = async (expr: string, seconds: number) => {
    // Read from a file, as a render's is: Windows takes no command this long.
    const dir = await mkdtemp(join(tmpdir(), "scarlet-expression-")), file = join(dir, "graph.txt");
    try {
      await writeFile(file, `aevalsrc='${expr}':s=100:d=${seconds}[a]`);
      const flag = (await ffmpegMajor() ?? 7) >= 7 ? "-/filter_complex" : "-filter_complex_script";
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", flag, file, "-map", "[a]", "-f", "f64le", "-"]);
      return Array.from({ length: stdout.length / 8 }, (_, i) => stdout.readDoubleLE(i * 8));
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
  const furthest = (values: number[], wanted: (at: number) => number) => Math.max(...values.map((value, i) => Math.abs(value - wanted(i / 100))));

  it("reach FFmpeg as an expression it can read, with each moment's own value", async () => {
    // FFmpeg reads an expression about a hundred levels deep and refuses the rest.
    const eases: KeyframeEase[] = ["linear", "easeInOut", "hold", "expoOut", [0.2, 0.8, 0.3, 1]];
    const keys = Array.from({ length: 260 }, (_, i) => ({ time: 0.5 + i * 0.37, value: (i * 7) % 11 - 5, ease: eases[i % eases.length]! }));
    const values = await evaluated(keyframeExpr(keys, "t"), 100);
    expect(values).toHaveLength(10_000);
    expect(furthest(values, at => {
      const next = keys.findIndex(key => key.time > at);
      if (next <= 0) return keys.at(next)!.value;
      const from = keys[next - 1]!, to = keys[next]!;
      return from.value + (to.value - from.value) * pictureEase(from.ease)((at - from.time) / (to.time - from.time));
    })).toBeLessThan(1e-4);
  });

  it("reach FFmpeg for a shot that speeds up over twenty seconds, with each picture's own time", async () => {
    const ramp = { speed: 1, speedKeyframes: [{ time: 0, speed: 1, ease: "easeInOut" as const }, { time: 20, speed: 3, ease: "linear" as const }] };
    const slices = speedRampSlices(ramp, 0, 20);
    expect(slices).toHaveLength(250);
    const length = slices.at(-1)!.srcEnd;
    const times = await evaluated(speedRampPtsExpr(slices).replaceAll("T", "t"), length);
    expect(times).toHaveLength(Math.round(length * 100));
    expect(furthest(times, at => {
      const slice = slices.find(s => at < s.srcEnd) ?? slices.at(-1)!;
      return slice.outStart + (at - slice.srcStart) / slice.speed;
    })).toBeLessThan(1e-4);
  });
});

describe("smooth animated transforms", () => {
  it("detects when keyframes actually animate x, y or scale", () => {
    expect(hasAnimatedTransform({})).toBe(false);
    expect(hasAnimatedTransform({
      keyframes: [
        { time: 0, transform: { scale: 1.1 }, ease: "linear" },
        { time: 2, transform: { scale: 1.1 }, ease: "linear" },
      ],
    })).toBe(false);
    expect(hasAnimatedTransform({
      keyframes: [
        { time: 0, transform: { scale: 1 }, ease: "linear" },
        { time: 4.5, transform: { scale: 1.065 }, ease: "linear" },
      ],
    })).toBe(true);
    expect(hasAnimatedTransform({
      keyframes: [
        { time: 0, transform: { x: 0 }, ease: "linear" },
        { time: 2, transform: { x: -0.02 }, ease: "linear" },
      ],
    })).toBe(true);
  });

  it("picks an aspect-exact working canvas that preserves source detail without exceeding 4K or 2x", () => {
    // Subtle 1.065x zoom on 4K source in 540p preview: snaps to aspect-exact 1024x576 (16:9).
    const subtle540 = smoothWorkingSize(960, 540, 1.065, { width: 3840, height: 2160 });
    expect(subtle540).toEqual({ width: 1024, height: 576, sRel: 1 });
    expect(subtle540.width * 540).toBe(subtle540.height * 960);

    // 4K export on a 4K source has headroom 1x: stays at 3840x2160.
    expect(smoothWorkingSize(3840, 2160, 1.2, { width: 3840, height: 2160 })).toEqual({
      width: 3840, height: 2160, sRel: 1,
    });

    // Deep 3x zoom on 4K source in 540p preview caps at 2x (1920x1080).
    expect(smoothWorkingSize(960, 540, 3, { width: 3840, height: 2160 })).toEqual({
      width: 1920, height: 1080, sRel: 1,
    });

    // Zoomed-out sliding inset stays at canvas size and pre-scales down cleanly.
    expect(smoothWorkingSize(960, 540, 0.35, { width: 1920, height: 1080 })).toEqual({
      width: 960, height: 540, sRel: 0.35,
    });
  });

  it("uses the fast unpadded yuva420p perspective path for opaque full-canvas zooms", () => {
    const tf = resolveTransform({
      id: "broll",
      keyframes: [
        { time: 0, transform: { x: 0, y: 0, scale: 1 }, ease: "linear" },
        { time: 4.5, transform: { x: -0.012, y: 0.006, scale: 1.065 }, ease: "easeInOut" },
      ],
    }, () => {});
    const stages = smoothTransformStages(tf, 960, 540, {
      fps: 30,
      startTime: 0,
      source: { width: 3840, height: 2160, hasAlpha: false },
    });
    expect(stages.prepare.some((f) => f.includes("format=yuva420p"))).toBe(true);
    expect(stages.prepare.some((f) => f.startsWith("pad="))).toBe(false);
    expect(stages.animate[0]).toMatch(/^perspective=.*:interpolation=cubic:sense=source:eval=frame$/);
    expect(stages.animate).toContain("scale=960:540:flags=bicubic");
  });

  it("fits non-square pixels by their displayed shape on the perspective path", () => {
    const tf = resolveTransform({
      id: "dv",
      keyframes: [
        { time: 0, transform: { scale: 1 }, ease: "linear" },
        { time: 2, transform: { scale: 1.05 }, ease: "linear" },
      ],
    }, () => {});
    // 720x480 at SAR 8:9 shows 640x480, so on a 720x480 canvas it leaves bars and needs the transparent pad.
    const narrow = smoothTransformStages(tf, 720, 480, { fps: 30, startTime: 0, source: { width: 720, height: 480, hasAlpha: false, sar: 8 / 9 } });
    expect(narrow.prepare[0]).toBe("scale=w='max(2,trunc(iw*sar*min(720/(iw*sar),480/ih)/2+1e-9)*2)':h='max(2,trunc(ih*min(720/(iw*sar),480/ih)/2+1e-9)*2)':flags=bicubic");
    expect(narrow.prepare.some((f) => f.startsWith("pad="))).toBe(true);
    // 720x480 at SAR 32:27 shows 16:9, so it fills a 960x540 canvas and keeps the fast unpadded path.
    const wide = smoothTransformStages(tf, 960, 540, { fps: 30, startTime: 0, source: { width: 720, height: 480, hasAlpha: false, sar: 32 / 27 } });
    expect(wide.prepare.some((f) => f.startsWith("pad="))).toBe(false);
  });

  it("uses premultiplied transparent padding when edges, alpha, portrait aspect, corners or rotation can show", () => {
    const cases: Array<{ name: string; clip: Parameters<typeof resolveTransform>[0]; source?: { width?: number; height?: number; hasAlpha?: boolean } }> = [
      {
        name: "portrait source on 16:9 canvas",
        clip: { id: "p", keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 2, transform: { scale: 1.1 }, ease: "linear" }] },
        source: { width: 1080, height: 1920, hasAlpha: false },
      },
      {
        name: "pan exposing canvas edge",
        clip: { id: "pan", keyframes: [{ time: 0, transform: { x: 0, scale: 1 }, ease: "linear" }, { time: 2, transform: { x: 0.1, scale: 1.05 }, ease: "linear" }] },
        source: { width: 1920, height: 1080, hasAlpha: false },
      },
      {
        name: "source with alpha",
        clip: { id: "a", keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 2, transform: { scale: 1.1 }, ease: "linear" }] },
        source: { width: 1920, height: 1080, hasAlpha: true },
      },
      {
        name: "rounded corners",
        clip: { id: "r", transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, cornerRadius: 0.1 }, keyframes: [{ time: 0, transform: { scale: 1 }, ease: "linear" }, { time: 2, transform: { scale: 1.1 }, ease: "linear" }] },
        source: { width: 1920, height: 1080, hasAlpha: false },
      },
    ];
    for (const c of cases) {
      const tf = resolveTransform(c.clip, () => {});
      const stages = smoothTransformStages(tf, 960, 540, { fps: 30, startTime: 1.25, source: c.source });
      expect(stages.prepare, c.name).toContain("format=gbrap");
      expect(stages.prepare.some((f) => f.startsWith("pad=")), c.name).toBe(true);
      expect(stages.prepare, c.name).toContain("premultiply=inplace=1");
      expect(stages.animate[0], c.name).toContain("1.25+(on-1)/30");
      expect(stages.animate, c.name).toContain("unpremultiply=inplace=1");
      expect(stages.animate.at(-1), c.name).toBe("format=yuva420p");
    }
  });

  it("resolves keyframed rotation, animated crop, animated masks, and custom easing without warnings", () => {
    const warnings: string[] = [];
    const tf = resolveTransform({
      id: "hero",
      mask: { shape: "linear", angle: 15, feather: 0.02, invert: false },
      keyframes: [
        { time: 0, transform: { rotation: -6, cropRight: 0.5 }, mask: { progress: 0 }, ease: "expoOut" },
        { time: 1, transform: { rotation: 0, cropRight: 0 }, mask: { progress: 1 }, ease: [0.16, 1, 0.3, 1] },
      ],
    }, (m) => warnings.push(m));
    expect(warnings).toEqual([]);
    expect(tf.rotation).not.toBeNull();
    expect(tf.cropRight).not.toBeNull();
    expect(hasAnimatedCrop(tf)).toBe(true);
    expect(tf.mask?.animated).toBe(true);
    expect(tf.usesExtendedEase).toBe(true);
    expect(usesExtendedMotion({
      mask: { shape: "linear", angle: 15, feather: 0.02, invert: false },
      keyframes: [
        { time: 0, transform: { rotation: -6, cropRight: 0.5 }, mask: { progress: 0 }, ease: "expoOut" },
        { time: 1, transform: { rotation: 0, cropRight: 0 }, mask: { progress: 1 }, ease: [0.16, 1, 0.3, 1] },
      ],
    })).toBe(true);

    const stages = smoothTransformStages(tf, 960, 540, { fps: 30, startTime: 0, source: { width: 1920, height: 1080, hasAlpha: false } });
    // Animated crop runs per frame before premultiply & perspective, and canvas mask runs after unpremultiply.
    expect(stages.animate[0]).toBe(animatedCropFilter(tf));
    expect(stages.animate.some((f) => f.startsWith("perspective=") && f.includes("cos(") && f.includes("sin("))).toBe(true);
    // A moving mask is drawn per frame only between its keyframes, each hold once.
    expect(stages.animate.at(-1)!.endsWith(`${maskFilter(tf.mask!)}:enable='between(t,0,1)'`)).toBe(true);
  });

  it("skips perspective for mask-only or crop-only animations and prepares static masks once", () => {
    const staticMask = resolveTransform({
      id: "split",
      mask: { shape: "linear", angle: 0, progress: 0.5, feather: 0, invert: false },
    });
    expect(needsPerspectiveStage(staticMask)).toBe(false);
    const staticStages = smoothTransformStages(staticMask, 960, 540, { fps: 30, startTime: 0 });
    expect(staticStages.prepare.at(-1)).toContain("trim=end_frame=1,alphaextract,geq=");
    expect(staticStages.prepare.at(-1)).toContain("blend=all_mode=multiply");
    expect(staticStages.animate).toEqual([]);

    const constStages = smoothTransformStages(staticMask, 960, 540, { fps: 30, startTime: 0, constantAlpha: true });
    expect(constStages.prepare.at(-1)).toContain("trim=end_frame=1,alphaextract,geq=");
    expect(constStages.prepare.at(-1)).toContain("alphamerge");
    expect(constStages.animate).toEqual([]);

    const singleStages = smoothTransformStages(staticMask, 960, 540, { fps: 30, startTime: 0, singleFrame: true });
    expect(singleStages.prepare.at(-1)).toBe(maskFilter(staticMask.mask!));

    const animMask = resolveTransform({
      id: "iris",
      mask: { shape: "circle", centerX: 0.5, centerY: 0.5, feather: 0.02, invert: false },
      keyframes: [
        { time: 0, transform: {}, mask: { progress: 0 }, ease: "expoOut" },
        { time: 0.8, transform: {}, mask: { progress: 1 }, ease: "linear" },
      ],
    });
    expect(needsPerspectiveStage(animMask)).toBe(false);
    expect(animMask.mask?.animated).toBe(true);
    const animStages = smoothTransformStages(animMask, 960, 540, { fps: 30, startTime: 0 });
    expect(animStages.animate).toHaveLength(1);
    expect(animStages.animate[0]!.endsWith(`${maskFilter(animMask.mask!)}:enable='between(t,0,0.8)'`)).toBe(true);
    expect(animStages.animate[0]).toContain("hypot(");
  });

  it("caches stationary masks once while reserving crop+pad for hard even rects and per-frame geq for animated masks", () => {
    const mask = { shape: "rect" as const, width: 0.5, height: 1, feather: 0, invert: false };
    for (const change of [
      { feather: 0.01 }, { cornerRadius: 0.1 }, { invert: true }, { x: 0.8 }, { width: 0 },
      { x: 0.501 }, { width: 0.515625 }, // fractional edge, then odd chroma boundary
      { width: 1 / 3 }, // looks aligned until written to FFmpeg at six decimals
    ]) {
      const tf = resolveTransform({ id: "rect", mask: { ...mask, ...change } });
      const varying = smoothTransformStages(tf, 1920, 1080, { fps: 30, startTime: 0 });
      const lastVarying = [...varying.prepare, ...varying.animate].at(-1)!;
      expect(lastVarying).toContain("trim=end_frame=1,alphaextract,geq=");
      expect(lastVarying).toContain("blend=all_mode=multiply");
      expect(lastVarying).not.toContain("crop=");

      const fixed = smoothTransformStages(tf, 1920, 1080, { fps: 30, startTime: 0, constantAlpha: true });
      const lastFixed = [...fixed.prepare, ...fixed.animate].at(-1)!;
      expect(lastFixed).toContain("trim=end_frame=1,alphaextract,geq=");
      expect(lastFixed).toContain("alphamerge");
    }

    // Hard even-aligned stationary rectangle still skips geq even when the layer itself zooms.
    const movingLayer = resolveTransform({
      id: "rect",
      mask,
      keyframes: [
        { time: 0, transform: { scale: 1 }, mask: { x: 0.5 }, ease: "linear" },
        { time: 1, transform: { scale: 1.1 }, ease: "linear" },
      ],
    });
    const movingStages = smoothTransformStages(movingLayer, 1920, 1080, { fps: 30, startTime: 0 });
    const movingMask = movingStages.animate.at(-1)!;
    expect(movingMask).toContain("crop=960:1080:480:0");
    expect(movingMask).toContain("alphamerge");
    expect(movingMask).not.toContain("geq=");

    // Truly animated mask still evaluates per frame.
    const animatedMask = resolveTransform({
      id: "rect",
      mask,
      keyframes: [
        { time: 0, transform: { scale: 1 }, mask: { x: 0.5 }, ease: "linear" },
        { time: 1, transform: {}, mask: { x: 0.75 }, ease: "linear" },
      ],
    });
    const animStages = smoothTransformStages(animatedMask, 1920, 1080, { fps: 30, startTime: 0 });
    expect([...animStages.prepare, ...animStages.animate].at(-1)!.endsWith(`${maskFilter(animatedMask.mask!)}:enable='between(t,0,1)'`)).toBe(true);
  });

  it("caches stationary masks across transformed, zooming, cropped, shadowed, and 10-bit layers", () => {
    const circle = { shape: "circle" as const, centerX: 0.5, centerY: 0.5, radius: 0.4, feather: 0.02, invert: false };

    // Static transformed clip with constant alpha reuses frame 0's exact masked alpha.
    const pip = resolveTransform({ id: "pip", transform: { x: 0.25, y: 0.1, scale: 0.4, rotation: 5, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 }, mask: circle });
    const pip8 = smoothTransformStages(pip, 1920, 1080, { fps: 30, startTime: 0, constantAlpha: true });
    expect(pip8.animate.at(-1)).toContain("trim=end_frame=1,alphaextract,geq=");
    expect(pip8.animate.at(-1)).toContain("alphamerge");
    const pip10 = smoothTransformStages(pip, 1920, 1080, { fps: 30, startTime: 0, constantAlpha: true, tenBit: true });
    expect(pip10.animate.at(-1)).toContain("trim=end_frame=1,extractplanes=a,geq=");
    expect(pip10.animate.at(-1)).toContain("mergeplanes=0x00102030:yuva420p10le");

    // Full-canvas opaque zoom still has constant alpha at the mask step.
    const zoom = resolveTransform({
      id: "zoom",
      mask: circle,
      keyframes: [
        { time: 0, transform: { scale: 1 }, ease: "linear" },
        { time: 2, transform: { scale: 1.1 }, ease: "linear" },
      ],
    });
    const zoomStages = smoothTransformStages(zoom, 1920, 1080, {
      fps: 30,
      startTime: 0,
      constantAlpha: true,
      source: { width: 1920, height: 1080, hasAlpha: false },
    });
    expect(zoomStages.animate.at(-1)).toContain("trim=end_frame=1,alphaextract,geq=");
    expect(zoomStages.animate.at(-1)).toContain("alphamerge");

    // Animated crop under a stationary mask multiplies the 1-frame mask into each frame's changing alpha.
    const cropAnim = resolveTransform({
      id: "crop",
      mask: circle,
      keyframes: [
        { time: 0, transform: { cropLeft: 0 }, ease: "linear" },
        { time: 1, transform: { cropLeft: 0.2 }, ease: "linear" },
      ],
    });
    const cropStages = smoothTransformStages(cropAnim, 1920, 1080, { fps: 30, startTime: 0, constantAlpha: true });
    expect(cropStages.animate.at(-1)).toContain("trim=end_frame=1,alphaextract,geq=lum='255*");
    expect(cropStages.animate.at(-1)).toContain("blend=all_mode=multiply");

    // The multiply scale matches the layer's depth: a shadow keeps ten bits, and a rounded border leaves eight unless a shadow follows it.
    const still = { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 }, border = { borderWidth: 8, cornerRadius: 0.1 };
    for (const [extra, scale] of [[{ shadow: true }, 1023], [border, 255], [{ ...border, shadow: { opacity: 0 } }, 255], [{ ...border, shadow: true }, 1023]] as const) {
      const layer = resolveTransform({ id: "sh", transform: { ...still, ...extra }, mask: circle });
      const stages = smoothTransformStages(layer, 1920, 1080, { fps: 30, startTime: 0, tenBit: true });
      expect(stages.prepare.at(-1), JSON.stringify(extra)).toContain(`lum='${scale}*`);
      expect(transformChain(layer, 1920, 1080, { opaque: false, tenBit: true, name: () => "m" }).at(-1), JSON.stringify(extra)).toContain(`lum='${scale}*`);
    }
  });

  it("compiles expo, cubic, and custom cubic-bezier easing expressions without registers", () => {
    expect(easeExpr("expoOut", "p")).toContain("pow(2,10*(1-p))");
    expect(easeExpr("cubicInOut", "p")).toContain("pow(p,3)");
    const bez = easeExpr([0.16, 1, 0.3, 1], "p");
    expect(bez).toContain("if(lt(p,");
    expect(bez).not.toContain("st(");
    expect(easeExpr([0.25, 0.25, 0.75, 0.75], "p")).toBe("p");
  });

  it("fills even-rounded preview canvases edge-to-edge for footage matching the project aspect", () => {
    const portrait = { width: 2160, height: 3840 };
    const landscape = { width: 3840, height: 2160 };
    expect(roundedCanvasAspect(406, 720, portrait)).toEqual(portrait);
    expect(roundedCanvasAspect(304, 540, portrait)).toEqual(portrait);
    expect(roundedCanvasAspect(204, 360, portrait)).toEqual(portrait);
    expect(roundedCanvasAspect(608, 1080, portrait)).toEqual(portrait);
    expect(roundedCanvasAspect(854, 480, landscape)).toEqual(landscape);
    // Exact-aspect canvases and explicit different-aspect overrides stay untouched.
    expect(roundedCanvasAspect(2160, 3840, portrait)).toBeUndefined();
    expect(roundedCanvasAspect(960, 540, landscape)).toBeUndefined();
    expect(roundedCanvasAspect(120, 120, { width: 320, height: 180 })).toBeUndefined();

    for (const [W, H] of [[406, 720], [304, 540], [204, 360], [608, 1080]] as const) {
      expect(fittedLayerSize(1080, 1920, W, H, 1, portrait)).toEqual({ w: W, h: H, fracW: 1, fracH: 1 });
      // A 9:16 proxy with non-square SAR (406x720 at SAR 405:406) also fills the whole rounded canvas.
      expect(fittedLayerSize(406 * (405 / 406), 720, W, H, 1, portrait)).toEqual({ w: W, h: H, fracW: 1, fracH: 1 });
    }
    expect(fittedLayerSize(1920, 1080, 854, 480, 1, landscape)).toEqual({ w: 854, h: 480, fracW: 1, fracH: 1 });

    // transformChain uses reduced project aspect (9:16) on rounded portrait canvases.
    const identity = resolveTransform({ id: "broll" });
    expect(transformChain(identity, 406, 720, undefined, portrait)[0]).toBe(
      "scale=w='max(2,trunc(406*min(1,iw*sar*16/(ih*9))*1/2+1e-9)*2)':h='max(2,trunc(720*min(1,ih*9/(iw*sar*16))*1/2+1e-9)*2)':flags=bicubic",
    );

    // Animated full-frame 9:16 zoom on 406x720 stays on the unpadded full-canvas path.
    const zoom = resolveTransform({
      id: "zoom916",
      keyframes: [
        { time: 0, transform: { scale: 1 }, ease: "linear" },
        { time: 2, transform: { scale: 1.06 }, ease: "easeInOut" },
      ],
    });
    const stages = smoothTransformStages(zoom, 406, 720, {
      fps: 30,
      startTime: 0,
      source: { width: 1080, height: 1920, hasAlpha: false },
      frameAspect: portrait,
    });
    expect(stages.prepare.some((f) => f.includes("format=yuva420p"))).toBe(true);
    expect(stages.prepare.some((f) => f.startsWith("pad="))).toBe(false);
  });
});
