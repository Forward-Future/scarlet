import { expect, it } from "vitest";
import { envelope } from "./audio-sync.testkit.js";
import { syncScreen } from "./sync-screen.js";

const WIDTH = 150;

function variances(peaks: Float64Array) {
  return Float64Array.from({ length: peaks.length - WIDTH + 1 }, (_, i) => {
    let sum = 0, squares = 0;
    for (let j = 0; j < WIDTH; j++) { sum += peaks[i + j]!; squares += peaks[i + j]! ** 2; }
    return squares - sum * sum / WIDTH;
  });
}

it.each([5000, 9000, 13_337, 20_000])("visits every offset that scores above the floor in %i levels", length => {
  // Speech-like swells, a repeated passage, silence and a very quiet stretch.
  const noise = envelope(length, length);
  const peaks = Float64Array.from(noise, (n, i) => 0.5 + 0.4 * Math.sin(i / 23) + 0.1 * n);
  peaks.copyWithin(4100, 600, 1200);
  peaks.fill(0, 2000, 2600);
  for (let i = 3000; i < 3400; i++) peaks[i] = peaks[i]! * 1e-3;
  const variance = variances(peaks);
  const screen = syncScreen(peaks, variance, WIDTH)!;
  for (const start of [0, 700, 3100, length - WIDTH]) {
    const window = peaks.slice(start, start + WIDTH);
    const mean = window.reduce((sum, n) => sum + n, 0) / WIDTH;
    const centered = window.map(n => n - mean), energy = centered.reduce((sum, n) => sum + n * n, 0);
    const visited: number[] = [];
    screen(centered, energy, 0.69, i => visited.push(i));
    const expected: number[] = [];
    variance.forEach((v, i) => {
      let dot = 0;
      for (let j = 0; j < WIDTH; j++) dot += centered[j]! * peaks[i + j]!;
      if (v > 1e-8 && dot / Math.sqrt(v * energy) >= 0.69) expected.push(i);
    });
    expect(expected.length).toBeGreaterThan(0);
    expect(visited).toEqual([...visited].sort((a, b) => a - b));
    const seen = new Set(visited);
    expect(expected.filter(i => !seen.has(i))).toEqual([]);
    expect(visited.length).toBeLessThan(expected.length + 10);
  }
});

it("leaves levels it can't bound to the direct search", () => {
  const peaks = Float64Array.from(envelope(3, 5000));
  const variance = variances(peaks);
  expect(syncScreen(peaks, variance, WIDTH)).toBeDefined();
  for (const odd of [NaN, Infinity, 1e9]) {
    const changed = peaks.slice();
    changed[100] = odd;
    expect(syncScreen(changed, variance, WIDTH)).toBeUndefined();
  }
});
