import { describe, expect, it } from "vitest";
import {
  applyOps,
  ClipMask,
  cubicBezierAt,
  eased,
  emptyTimeline,
  isExtendedEase,
  makeMediaClip,
  TransformKeyframe,
  trimHead,
  splitClip,
} from "./index.js";

describe("easing curves", () => {
  it("evaluates all built-in presets cleanly with exact 0 and 1 endpoints", () => {
    const presets = [
      "linear", "easeIn", "easeOut", "easeInOut",
      "cubicIn", "cubicOut", "cubicInOut",
      "expoIn", "expoOut", "expoInOut",
    ] as const;
    for (const preset of presets) {
      expect(eased(preset, 0), preset).toBeCloseTo(0, 6);
      expect(eased(preset, 1), preset).toBeCloseTo(1, 6);
      expect(eased(preset, -0.5), preset).toBeCloseTo(0, 6);
      expect(eased(preset, 1.5), preset).toBeCloseTo(1, 6);
      // Monotonic increasing
      let prev = 0;
      for (let i = 1; i <= 20; i++) {
        const cur = eased(preset, i / 20);
        expect(cur, `${preset}@${i / 20}`).toBeGreaterThanOrEqual(prev - 1e-9);
        prev = cur;
      }
    }
    expect(eased("hold", 0)).toBe(0);
    expect(eased("hold", 0.5)).toBe(0);
    expect(eased("hold", 0.99)).toBe(0);
    // expoOut accelerates sharply at the start and settles slowly
    expect(eased("expoOut", 0.25)).toBeGreaterThan(0.8);
    expect(eased("expoOut", 0.5)).toBeGreaterThan(0.96);
    // expoIn stays low early and snaps late
    expect(eased("expoIn", 0.5)).toBeLessThan(0.04);
    expect(eased("expoIn", 0.75)).toBeLessThan(0.2);
    // expoInOut is symmetric around 0.5
    expect(eased("expoInOut", 0.5)).toBeCloseTo(0.5, 6);
    expect(eased("expoInOut", 0.25) + eased("expoInOut", 0.75)).toBeCloseTo(1, 6);
  });

  it("evaluates CSS-style cubic-bezier curves accurately including steep and overshoot curves", () => {
    // Diagonal control points = linear
    expect(cubicBezierAt(0.25, 0.25, 0.75, 0.75, 0.3)).toBeCloseTo(0.3, 6);
    expect(cubicBezierAt(0.25, 0.25, 0.75, 0.75, 0.7)).toBeCloseTo(0.7, 6);
    // Snappy expo-like ease-out [0.16, 1, 0.3, 1]
    expect(eased([0.16, 1, 0.3, 1], 0)).toBe(0);
    expect(eased([0.16, 1, 0.3, 1], 1)).toBe(1);
    expect(eased([0.16, 1, 0.3, 1], 0.25)).toBeGreaterThan(0.7);
    expect(eased([0.16, 1, 0.3, 1], 0.5)).toBeGreaterThan(0.92);
    // Vertical initial tangent (x1 = 0)
    expect(eased([0, 1, 0.5, 1], 0.1)).toBeGreaterThan(0.4);
    // Overshoot back-out curve [0.34, 1.56, 0.64, 1] exceeds 1 in mid-flight and lands at 1
    expect(eased([0.34, 1.56, 0.64, 1], 0.55)).toBeGreaterThan(1.05);
    expect(eased([0.34, 1.56, 0.64, 1], 1)).toBe(1);
  });

  it("identifies extended and custom eases", () => {
    expect(isExtendedEase("linear")).toBe(false);
    expect(isExtendedEase("easeInOut")).toBe(false);
    expect(isExtendedEase("hold")).toBe(false);
    expect(isExtendedEase("expoOut")).toBe(true);
    expect(isExtendedEase("cubicOut")).toBe(true);
    expect(isExtendedEase([0.16, 1, 0.3, 1])).toBe(true);
  });
});

describe("mask schema and keyframe ops", () => {
  it("parses mask-only keyframes and custom cubic-bezier easing, rejecting invalid x control points", () => {
    const kf = TransformKeyframe.parse({ time: 0.5, mask: { progress: 0.5 }, ease: [0.16, 1, 0.3, 1] });
    expect(kf.transform).toEqual({});
    expect(kf.mask).toEqual({ progress: 0.5 });
    expect(kf.ease).toEqual([0.16, 1, 0.3, 1]);

    expect(() => TransformKeyframe.parse({ time: 0, ease: [1.5, 0, 0.5, 1] })).toThrow();
    expect(() => TransformKeyframe.parse({ time: 0, ease: [-0.1, 0, 0.5, 1] })).toThrow();

    const mask = ClipMask.parse({ shape: "linear", angle: 45, progress: 0.5 });
    expect(mask.feather).toBe(0);
    expect(mask.invert).toBe(false);
  });

  it("applies, removes, trims, and splits clips with masks and animated mask keyframes", () => {
    const base = emptyTimeline("proj1");
    base.tracks[0]!.clips.push(makeMediaClip("m1", 0, 6, 0, { id: "c1" }));
    const masked = applyOps(base, [{
      op: "updateClip",
      clipId: "c1",
      patch: {
        mask: { shape: "linear", angle: 15, feather: 0.02 },
        keyframes: [
          { time: 1, mask: { progress: 0 }, ease: "expoOut" },
          { time: 3, mask: { progress: 1 }, ease: "linear" },
        ],
      },
    }]);
    const clip = masked.tracks[0]!.clips[0]!;
    expect(clip.kind).toBe("media");
    if (clip.kind === "media") {
      expect(clip.mask?.shape).toBe("linear");
      expect(clip.keyframes?.map(k => [k.time, k.mask?.progress, k.ease])).toEqual([[1, 0, "expoOut"], [3, 1, "linear"]]);
      const trimmed = trimHead(clip, 0.5);
      expect(trimmed.keyframes?.map(k => k.time)).toEqual([0.5, 2.5]);
      const [, right] = splitClip(clip, 2, "c2");
      expect(right.kind === "media" && right.keyframes?.map(k => k.time)).toEqual([-1, 1]);
    }

    const cleared = applyOps(masked, [{ op: "updateClip", clipId: "c1", patch: { mask: null, keyframes: null } }]);
    const unmasked = cleared.tracks[0]!.clips[0]!;
    expect(unmasked.kind === "media" && unmasked.mask).toBeUndefined();
    expect(unmasked.kind === "media" && unmasked.keyframes).toBeUndefined();
  });
});
