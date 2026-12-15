import { describe, expect, it } from "vitest";
import { Effect, Grade, applyOp, emptyTimeline, makeMediaClip, gradeMaskBox, gradeMaskWeight, gradePixel, gradeQualifierWeight } from "./index.js";

describe("editable color settings", () => {
  it("checks nested grade settings on the timeline and in operations without restricting legacy effects", () => {
    const timeline = emptyTimeline("p");
    const clip = makeMediaClip("media", 0, 2, 0);
    timeline.tracks[0]!.clips.push(clip);
    for (const params of [
      { warmth: 2 }, { highlights: [0, 0] }, { gain: [0, 1, 1] }, { bogus: 1 }, { shadowRolloff: 1.01 },
      { curves: { red: [[0.7, 0.1], [0.2, 0.9]] } }, { hues: [{ hue: 30, width: -5 }] },
      { mask: {} }, { mask: { box: [0.6, 0.5, 0.1, 1] } }, { qualifier: { hue: 10 } },
      { mask: { keyframes: [{ time: 1, box: [0,0,1,1] }, { time: 1, box: [0,0,1,1] }] } },
    ]) {
      const effect = { type: "grade", params };
      expect(Effect.safeParse(effect).success).toBe(false);
      expect(() => applyOp(timeline, { op: "updateClip", clipId: clip.id, patch: { effects: [effect] } })).toThrow();
    }
    const legacy = { type: "color", enabled: true, params: { previousSetting: 1 } };
    expect(Effect.parse(legacy)).toEqual(legacy);
    const grade = { type: "grade", params: { shadows: [-0.05, 0.03, 0], mask: { box: [0,0,1,1] } } };
    expect(Effect.parse(grade)).toEqual({ ...grade, enabled: true });
  });

  it("leaves a neutral grade alone and separates signal levels around middle gray", () => {
    const settings = { shadows: [0.1, 0, 0], midtones: [0, 0.1, 0], highlights: [0, 0, -0.1] };
    expect(gradePixel(settings, [0,0,0])).toEqual([0.1,0,0]);
    expect(gradePixel(settings, [.5,.5,.5])).toEqual([.5,.6,.5]);
    expect(gradePixel(settings, [1,1,1])).toEqual([1,1,.9]);
    for (let i = 0; i <= 255; i++) {
      const rgb = [i/255, .2, 1-i/255];
      gradePixel({}, rgb).forEach((v, k) => expect(v).toBeCloseTo(rgb[k]!, 10));
      expect(gradePixel({ ...settings, mix: 0 }, rgb)).toEqual(rgb);
    }
  });

  it("retains texture under contrast with an optional shadow rolloff, without moving midtones or highlights", () => {
    const grade = { contrast: 1.12, exposure: .22, shadows: [-.006, -.002, .006] };
    const ramp = (x: number) => [x, x, x];
    const protectedGrade = { ...grade, shadowRolloff: 1 };
    expect(gradePixel(grade, ramp(.02))).toEqual([0, 0, 0]);
    expect(gradePixel(protectedGrade, ramp(.02))[0]).toBeGreaterThan(.019);
    for (const x of [.001, .05, .1, .2, .5, .8, 1]) {
      expect(gradePixel({ ...grade, shadowRolloff: 0 }, ramp(x))).toEqual(gradePixel(grade, ramp(x)));
      if (x >= .5) expect(gradePixel(protectedGrade, ramp(x))).toEqual(gradePixel(grade, ramp(x)));
    }
    const samples = Array.from({ length: 128 }, (_, i) => gradePixel(protectedGrade, ramp(i / 255))[0]);
    expect(samples.every((v, i) => !i || v > samples[i - 1]!)).toBe(true);
  });

  it("maps stops in linear light, scales channels, and composes curves and mix", () => {
    const input = [.4, .4, .4];
    expect(gradePixel({ exposure: 1 }, input)[0]).toBeCloseTo(.4 * 2 ** (1 / 2.4), 8);
    expect(gradePixel({ lift: [.5,0,0], gain: [1,1.25,1], gamma: [1,1,2] }, input)[0]).toBeCloseTo(.7, 8);
    expect(gradePixel({ gamma: [1,1,2] }, input)[2]).toBeCloseTo(Math.sqrt(.4), 8);
    expect(gradePixel({ curves: { rgb: [[0.4, 0.5]], blue: [[.5, .9]] }, mix: .5 }, input)).toEqual([.45,.45,.65]);
    const gray = gradePixel({ saturation: 0 }, [.2,.5,.7]);
    expect(gray[0]).toBeCloseTo(gray[2], 8);
  });

  it("wraps hue around red and softens, intersects and inverts color selections", () => {
    const q = { hue: 350, width: 30, saturation: [.5, 1], luma: [.1,.8] };
    expect(gradeQualifierWeight(q, [1, .1, 0])).toBe(1);
    expect(gradeQualifierWeight(q, [1, 1, 1])).toBe(0);
    expect(gradeQualifierWeight(q, [.8,.8,.8])).toBe(0);
    expect(gradeQualifierWeight({ ...q, invert: true }, [0,0,1])).toBe(1);
    expect(gradeQualifierWeight({ hue: 0, width: 60, softness: 1 }, [1,.5,0])).toBeCloseTo(.5, 7);
    const shift = { hues: [{ hue: 0, width: 15, shift: 120 }] };
    const [r, g] = gradePixel(shift, [.8,.1,.1]);
    expect(g).toBeGreaterThan(r);
    expect(gradePixel(shift, [.1,.8,.1])[1]).toBeCloseTo(.8, 7);
    expect(gradePixel({ qualifier: q, matte: true }, [1,0,0])).toEqual([1,1,1]);
    expect(gradePixel({ qualifier: q, matte: true }, [0,1,0])).toEqual([0,0,0]);
  });

  it("interpolates camera-space windows in source seconds, holding each end", () => {
    const mask = Grade.parse({ mask: { keyframes: [
      { time: 2, box: [0,0,.5,1] }, { time: 4, box: [.5,0,1,1] },
    ], feather: .5 } }).mask!;
    expect(gradeMaskBox(mask, 0)).toEqual([0,0,.5,1]);
    expect(gradeMaskBox(mask, 3)).toEqual([.25,0,.75,1]);
    expect(gradeMaskBox(mask, 5)).toEqual([.5,0,1,1]);
    expect(gradeMaskWeight(mask, .5,.5,3)).toBe(1);
    expect(gradeMaskWeight(mask, .6875,.5,3)).toBeCloseTo(.5, 7);
    expect(gradeMaskWeight(mask, .69,.9,3)).toBe(0);
    expect(gradeMaskWeight({ ...mask, shape: "rect", feather: 0 }, .69,.9,3)).toBe(1);
  });
});
