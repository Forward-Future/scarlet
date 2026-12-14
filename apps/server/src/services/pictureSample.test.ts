import { expect, it } from "vitest";
import { transientSample } from "./pictureSample.js";

const frame = () => new Uint8Array(192 * 108 * 3);
function patch(channel: number, value: number) {
  const rgb = frame();
  for (let y = 102; y < 108; y++) {
    for (let x = 186; x < 192; x++) rgb[(y * 192 + x) * 3 + channel] = value;
  }
  return rgb;
}

it("needs two neighbours on each side and measures each channel against both", () => {
  const samples = transientSample();
  for (const rgb of [patch(0, 180), frame(), frame(), frame()]) samples.push(rgb);
  expect(samples.best()).toBeUndefined();
  // The largest change is 120 on each side, but in different channels.
  samples.push(patch(1, 180));
  expect(samples.best()).toEqual({ index: 2, score: 60 });
});

it("ignores brightness alone and a colour change that stays", () => {
  const samples = transientSample();
  for (const grey of [0, 40, 255, 0, 50]) samples.push(frame().fill(grey));
  for (let i = 0; i < 8; i++) samples.push(patch(2, 255));
  expect(samples.best()).toBeUndefined();
});

it("averages over a local patch, keeps the first tie and accepts a reused input buffer", () => {
  const samples = transientSample(), rgb = frame();
  for (let i = 0; i < 30; i++) {
    rgb.fill(0);
    if (i === 2) rgb[0] = 255;
    if (i === 11 || i === 21) rgb.set(patch(2, 30));
    samples.push(rgb);
    if (i === 4) expect(samples.best()).toEqual({ index: 2, score: 170 / 36 });
  }
  expect(samples.best()).toEqual({ index: 11, score: 20 });
});
