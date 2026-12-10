import { expect, it } from "vitest";
import { waveformPauses } from "./waveformPauses.js";

it("pages long recordings without skipping or repeating a pause, even without a transcript", () => {
  const cache = { pointsPerSecond: 100, duration: 65, peaks: Float32Array.from({ length: 6500 }, (_, i) => i % 50 < 12 ? 0 : 1) };
  const page = (from: number) => waveformPauses(cache, from, 70, -30, 0.12, () => null);
  const first = page(0);
  expect(first.silences).toHaveLength(128);
  expect(first.moreSilencesFrom).toBe(64);
  expect(page(first.moreSilencesFrom!)).toEqual({ silences: [
    { start: 64, end: 64.12, duration: 0.12, suggestedCut: 64.06 },
    { start: 64.5, end: 64.62, duration: 0.12, suggestedCut: 64.56 },
  ] });
});

it("uses unrounded peaks, clips to the requested range and never counts padding past the audio", () => {
  const cache = { pointsPerSecond: 100, duration: 0.055, peaks: [0, 0, 0.0101, 0.0099, 0, 0] };
  expect(waveformPauses(cache, 0.005, 1, -40, 0, () => null).silences).toEqual([
    { start: 0.005, end: 0.02, duration: 0.015, suggestedCut: 0.0125 },
    { start: 0.03, end: 0.055, duration: 0.025, suggestedCut: 0.0425 },
  ]);
});
