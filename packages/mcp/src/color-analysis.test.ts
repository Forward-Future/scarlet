import { describe, expect, it } from "vitest";
import { Grade, gradePixel } from "@scarlet/timeline";
import { analyzeColor, colorScopes, compareColor, fitColor, shadowDetail, summarizeColor, type ColorFrame } from "./color-analysis.js";

type RGB = [number, number, number];
function strip(...colors: RGB[]): ColorFrame {
  return { width: colors.length, height: 1, rgb: Uint8Array.from(colors.flat()) };
}
const gray = (level: number): RGB => [level, level, level];

describe("display-referred color readings", () => {
  it("separates opposing casts even when the average is neutral", () => {
    const frame = strip([76, 64, 52], gray(128), [180, 192, 204]);
    const result = analyzeColor(frame);
    expect(result.meanRGB).toEqual([.502, .502, .502]);
    expect(result.tones.shadows!.redMinusBlue).toBeCloseTo(24 / 255, 3);
    expect(result.tones.midtones!.redMinusBlue).toBe(0);
    expect(result.tones.highlights!.redMinusBlue).toBeCloseTo(-24 / 255, 3);
    expect(result.luma.p50).toBeCloseTo(128 / 255);
    expect(result.scopes).toBeUndefined();
  });

  it("distinguishes clipped channels from fully black or white pixels", () => {
    const result = analyzeColor(strip([0, 255, 0], gray(0), gray(255), [51, 25, 51]));
    expect(result.clipPct).toEqual({ black: 25, white: 25, lowRGB: [50, 25, 50], highRGB: [25, 50, 25] });
    expect(result.saturation).toBeCloseTo((1 + 26 / 51) / 4, 4);
    expect(result.luma.p01).toBe(0);
    expect(result.luma.p99).toBe(1);
  });

  it("counts a channel as full from 252, where one that is full comes back from the video its picture was drawn as", () => {
    const { clipPct } = analyzeColor(strip(gray(251), [252, 251, 251], [251, 253, 254], gray(252)));
    expect(clipPct).toMatchObject({ white: 25, highRGB: [50, 50, 50] });
  });

  it("reports hue coherence of the chosen patch without assuming a skin hue", () => {
    const frame = { width: 2, height: 2, rgb: Uint8Array.from([255, 0, 0, 0, 255, 255, 10, 10, 10, 10, 10, 10]) };
    const region = (area: number[]) => analyzeColor({ ...frame, area }, { skin: true });
    expect(region([0, 0, 50, 50])).toMatchObject({ pixels: 1, meanRGB: [1, 0, 0], skin: { coherence: 1 } });
    expect(region([0, 0, 100, 50]).skin).toMatchObject({ angle: null, coherence: 0 });
    expect(region([0, 50, 100, 100]).skin).toMatchObject({ angle: null, coherence: null });
    expect(region([0, 50, 100, 100]).tones.highlights).toBeNull();
  });

  it("preserves spatial information in scopes and total pixels in each histogram", () => {
    const ramp = strip(...Array.from({ length: 16 }, (_, i) => gray(i * 17)));
    const { waveform, paradeRGB, histogram, vectorscope } = analyzeColor(ramp, { scopes: true }).scopes!;
    expect(waveform[0]).toBe("000000000000000f");
    expect(waveform.at(-1)).toBe("f000000000000000");
    expect(paradeRGB).toEqual([waveform, waveform, waveform]);
    for (const bins of Object.values(histogram)) expect(bins).toEqual(Array(16).fill(1));
    expect(vectorscope.join("").replaceAll("0", "")).toBe("f");
  });

  it("pools actual scope counts across different crop sizes without losing horizontal position", () => {
    const totals = colorScopes(8);
    const ramp = strip(...Array.from({ length: 8 }, (_, i) => gray(i * 36)));
    analyzeColor(ramp, { totals });
    analyzeColor({ ...ramp, area: [0, 0, 25, 100] }, { totals });
    const plots = totals.read();
    expect(plots.histogram.luma).toEqual([2, 2, 1, 1, 1, 1, 1, 1]);
    expect(plots.paradeRGB).toEqual([plots.waveform, plots.waveform, plots.waveform]);
    expect(plots.waveform.at(-1)).toBe("f0f00000");
  });

  it("tracks the same shadow texture when a lift moves those pixels out of the shadow band", () => {
    const image = (values: number[]) => ({ ...strip(...values.map(gray)), width: 2, height: 2, time: 3 });
    const original = image([10, 20, 30, 40]);
    const lifted = image([100, 110, 120, 130]);
    const unchanged = shadowDetail(original, lifted);
    expect(unchanged).toMatchObject({ pixels: 4, pairs: 4, newBlackPct: 0 });
    expect(unchanged.contrast).toBeCloseTo(15 / 255, 4);
    expect(unchanged.before).toBe(unchanged.contrast);
    expect(shadowDetail(original, image([0, 0, 0, 0]))).toMatchObject({ contrast: 0, before: unchanged.before, newBlackPct: 100 });
    expect(shadowDetail(original, image([8, 8, 8, 8]))).toMatchObject({ contrast: 0, newBlackPct: 0 });
    expect(shadowDetail(lifted)).toEqual({ pixels: 0, pairs: 0, contrast: null, nearBlackPct: 0, nearWhitePct: 0 });
    expect(shadowDetail(original, image([252, 253, 254, 255]))).toMatchObject({ nearWhitePct: 75 });
    expect(shadowDetail(original, image([1, 2, 3, 100]))).toMatchObject({ nearBlackPct: 50, newBlackPct: 0 });
    expect(shadowDetail(strip([0, 0, 10], [0, 10, 0]))).toMatchObject({ nearBlackPct: 50 });
    expect(() => shadowDetail(original, { ...lifted, time: 9 })).toThrow(/same time/);
  });

  it("counts newly black pixels separately from existing black and excludes neighbors outside the selected patch", () => {
    const before = { ...strip(gray(130), gray(0), gray(40), gray(80)), area: [25, 0, 75, 100] };
    const after = { ...strip(gray(130), gray(0), gray(0), gray(0)), area: before.area };
    expect(shadowDetail(before, after)).toEqual({ pixels: 2, pairs: 1, before: .1569, contrast: 0, newBlackPct: 50, nearBlackPct: 100, nearWhitePct: 0 });
    expect(shadowDetail({ ...before, area: [50, 0, 75, 100] })).toEqual({ pixels: 1, pairs: 0, contrast: null, nearBlackPct: 0, nearWhitePct: 0 });
    expect(() => shadowDetail(before, { ...after, area: [0, 0, 75, 100] })).toThrow(/area/);
  });

  it("keeps timing and equally weights different-sized areas", () => {
    const frames = [{ ...strip(gray(0)), time: 2 }, { ...strip(gray(255), gray(255), gray(255)), time: 2.25 }];
    const sequence = summarizeColor(frames);
    expect(summarizeColor(frames, frames.map(f => analyzeColor(f)))).toEqual(sequence);
    expect(() => summarizeColor(frames, [])).toThrow(/one reading/);
    expect(sequence.meanLuma).toBe(.5);
    expect(sequence.changes).toEqual([{ from: 2, to: 2.25, luma: 1, rgb: [1, 1, 1], saturation: 0 }]);
  });

  it("does not fabricate measurements from empty, malformed, or reversed samples", () => {
    expect(() => summarizeColor([])).toThrow(/frame/);
    expect(() => analyzeColor({ ...strip(gray(100)), rgb: new Uint8Array(4) })).toThrow(/RGB/);
    for (const area of [[0, 0, 0, 100], [0, 100, 25, 99], [0, Number.NaN, 1, 1], [0, 0, 100, 101]]) {
      expect(() => analyzeColor({ ...strip(gray(100)), area })).toThrow(/area/);
    }
  });
});

describe("reference matching", () => {
  it("returns one editable correction, shared across moments, with measured residuals", () => {
    const source = [strip([76, 64, 52]), strip(gray(128)), strip([180, 192, 204])];
    const target = [strip(gray(64), gray(128), gray(192))];
    const fit = fitColor(source, target);
    expect(fit.effect?.type).toEqual("grade");
    const grade = Grade.parse(fit.effect!.params);
    expect(grade.shadows![0]).toBeLessThan(0);
    expect(grade.highlights![0]).toBeGreaterThan(0);
    expect(grade.saturation ?? 1).toBeGreaterThan(.9);
    expect(fit.predicted.rms).toBeLessThan(fit.before.rms / 4);
    const result = source.map(frame => {
      const pixel = gradePixel(grade, Array.from(frame.rgb, v => v / 255));
      return { ...frame, rgb: Uint8Array.from(pixel, v => Math.round(v * 255)) };
    });
    expect(compareColor(result, target).rms).toBeCloseTo(fit.predicted.rms, 2);
    expect(source[0]!.rgb).toEqual(Uint8Array.of(76, 64, 52));
  });

  it("does not use extreme corrections in unseen tones to match a narrow skin sample", () => {
    // A few shades of one material leave many possible fits. The same grade must also render outside the sample.
    const source = [strip([170, 112, 95], [178, 119, 102], [185, 125, 108])];
    const target = [strip([182, 120, 92], [188, 123, 95], [202, 137, 109])];
    const fit = fitColor(source, target, { color: 1, brightness: .6, saturation: .5 });
    const grade = Grade.parse(fit.effect!.params);
    expect(fit.predicted.rms).toBeLessThan(fit.before.rms);
    expect(Math.max(...gradePixel(grade, [0, 0, 0]))).toBeLessThan(.025);
    expect(Math.max(...(grade.shadows ?? [0]).map(Math.abs))).toBeLessThan(.025);
  });

  it("takes a new area at every time without turning the sampled region into a mask", () => {
    const source = [
      { ...strip(gray(120), [255, 0, 0]), area: [0, 0, 50, 100] },
      { ...strip([0, 255, 0], gray(120)), area: [50, 0, 100, 100] },
    ];
    const fit = fitColor(source, [strip(gray(190))], { brightness: .5, color: 0, saturation: 0 });
    expect(Object.keys(fit.effect!.params).every(k => k === "exposure" || k === "contrast")).toBe(true);
    expect(fit.predicted.luma[1]).toBeCloseTo(35 / 255, 1);
    expect(fit.before.redMinusLuma).toEqual([0, 0, 0]);
    expect(fit.sampledPixels).toEqual({ source: 2, reference: 1 });
    expect(fit.sampledLumaRange.source).toEqual([.4706, .4706]);
  });

  it("accepts no change, and can isolate the color, tonal and saturation controls", () => {
    const source = [strip([180, 120, 80])], target = [strip([146, 132, 115])];
    expect(fitColor(source, source).effect).toBeNull();
    expect(fitColor(source, target, { brightness: 0, color: 0, saturation: 0 }).effect).toBeNull();
    const sat = fitColor(source, target, { brightness: 0, color: 0 });
    expect(Object.keys(sat.effect!.params)).toEqual(["saturation"]);
    const color = fitColor(source, target, { brightness: 0, saturation: 0 });
    expect(Object.keys(color.effect!.params).every(k => ["shadows", "midtones", "highlights"].includes(k))).toBe(true);
    expect(() => fitColor(source, [], {})).toThrow(/frame/);
    expect(() => fitColor(source, target, { color: -1 })).toThrow(/strength/);
  });

  it("bounds the samples even for a thin horizontal or vertical selection", () => {
    const rgb = new Uint8Array(20_000 * 3).fill(128);
    const fit = fitColor([{ width: 20_000, height: 1, rgb }], [{ width: 1, height: 20_000, rgb }]);
    expect(fit.sampledPixels).toEqual({ source: 1536, reference: 1536 });
    expect(fit.effect).toBeNull();
  });
});
