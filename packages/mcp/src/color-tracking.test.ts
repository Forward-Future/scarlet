import { expect, it } from "vitest";
import { Grade } from "@scarlet/timeline";
import { trackColor } from "./color-tracking.js";

function moving(time: number, x: number) {
  const rgb = new Uint8Array(100 * 80 * 3);
  for (let i = 0; i < 20; i++) for (let j = 0; j < 24; j++) {
    const value = 20 + ((i * 39 + j * 17) % 191);
    const k = ((j + 24) * 100 + i + x) * 3;
    rgb.fill(value, k, k + 3);
  }
  return { time, rgb, width: 100, height: 80 };
}

it("keeps the tracked area in original source coordinates and reports uncertainty", () => {
  const t = trackColor([moving(4, 10), moving(4.5, 16), moving(5, 22)], [10, 30, 30, 60], 10);
  expect(Grade.parse({ mask: t.mask }).mask?.keyframes).toEqual([
    { time: 4, box: [.1, .3, .3, .6] }, { time: 4.5, box: [.16, .3, .36, .6] }, { time: 5, box: [.22, .3, .42, .6] },
  ]);
  expect(t.scores.every(s => s.correlation === 1 && s.margin > 0)).toBe(true);
  const lost = trackColor([moving(4, 10), moving(5, 77)], [10, 30, 30, 60], 10);
  expect(lost.scores[0]?.correlation).toBe(0);
  expect(() => trackColor([moving(4, 10), moving(5, 11)], [55, 10, 70, 30], 10)).toThrow(/uniform/);
});

it("holds an ambiguous stationary pattern in place without hiding the tie", () => {
  const rgb = Uint8Array.from({ length: 100 * 100 * 3 }, (_, i) => 255 * (Math.floor(i / 3) % 2));
  const frames = [0, 1, 2, 3].map(time => ({ width: 100, height: 100, time, rgb }));
  const { mask, scores } = trackColor(frames, [35, 35, 65, 65], 10);
  for (const k of mask.keyframes) expect(k.box).toEqual([.35, .35, .65, .65]);
  expect(scores.map(s => s.margin)).toEqual([0, 0, 0]);
});
