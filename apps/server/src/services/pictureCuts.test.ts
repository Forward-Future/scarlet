import { describe, expect, it } from "vitest";
import { cutsIn } from "./pictureCuts.js";

const cols = 8, rows = 4, cells = cols * rows;
/** Frames 1/30 s apart whose cells are `grey(frame, cell)`. */
function frames(count: number, grey: (frame: number, cell: number) => number, size = cells) {
  const greys = Array.from({ length: count }, (_, f) => Float32Array.from({ length: size }, (_, c) => grey(f, c)));
  return { greys, times: greys.map((_, f) => 10 + f / 30) };
}
const bits = (cut: { cells: string }) => [...Buffer.from(cut.cells, "base64")].flatMap(b => Array.from({ length: 8 }, (_, i) => (b >> i) & 1)).slice(0, cells);

describe("cutsIn", () => {
  it("finds a switch to another window: much of the picture changes at once and holds either side", async () => {
    // The left half switches from dark to light at frame 10.
    const { greys, times } = frames(20, (f, c) => c % cols < cols / 2 && f >= 10 ? 200 : 20);
    const cuts = await cutsIn(greys, times, cols, rows);
    expect(cuts.map(c => [c.at, c.share])).toEqual([[10.333, 0.5]]);
    expect(bits(cuts[0]!)).toEqual(Array.from({ length: cells }, (_, c) => c % cols < cols / 2 ? 1 : 0));
  });

  it("counts a picture drawn over two frames once", async () => {
    const { greys, times } = frames(20, (f, c) => f >= 11 || (f === 10 && c < cells / 2) ? 200 : 20);
    expect((await cutsIn(greys, times, cols, rows)).map(c => [c.at, c.share])).toEqual([[10.333, 1]]);
  });

  it("finds nothing in a page that scrolls or a game that plays: its cells keep changing", async () => {
    const scroll = frames(30, (f, c) => ((Math.floor(c / cols) + f) % 2) * 120 + 40);
    expect(await cutsIn(scroll.greys, scroll.times, cols, rows)).toEqual([]);
    // A picture that updates every other frame keeps changing too.
    const choppy = frames(30, (f, c) => ((Math.floor(c / cols) + Math.floor(f / 2)) % 2) * 120 + 40);
    expect(await cutsIn(choppy.greys, choppy.times, cols, rows)).toEqual([]);
  });

  it("leaves out a change too small to be more than a pointer, and a change too faint to see", async () => {
    // One cell of 64 by 36 is the size of a pointer.
    const pointer = frames(20, (f, c) => c === 300 && f >= 10 ? 200 : 20, 64 * 36);
    expect(await cutsIn(pointer.greys, pointer.times, 64, 36)).toEqual([]);
    const faint = frames(20, (f) => f >= 10 ? 25 : 20);
    expect(await cutsIn(faint.greys, faint.times, cols, rows)).toEqual([]);
  });

  it("keeps the exact cut time and changed cells across a long run of frames", async () => {
    const { greys, times } = frames(140, f => f < 70 ? 20 : 200);
    const cuts = await cutsIn(greys, times, cols, rows);
    expect(cuts).toEqual([{ at: 12.333, exactAt: 12.333333, share: 1, cells: "/////w==" }]);
  });

  it("can stop while reading a long run of frames", async () => {
    const { greys, times } = frames(140, () => 20);
    const stop = new AbortController();
    const pending = cutsIn(greys, times, cols, rows, stop.signal);
    stop.abort();
    await expect(pending).rejects.toBe(stop.signal.reason);
  });

  it("finds 1- and 2-frame scene flashes at the very start or end of a clip", async () => {
    // 1-frame flash at start (frame 0 is Scene A, frames 1..19 are Scene B).
    const startOne = frames(20, (f) => f === 0 ? 180 : 30);
    expect((await cutsIn(startOne.greys, startOne.times, cols, rows)).map(c => c.at)).toEqual([10.033]);
    // 2-frame flash at end (frames 0..17 are Scene A, frames 18..19 are Scene B).
    const endTwo = frames(20, (f) => f >= 18 ? 190 : 35);
    expect((await cutsIn(endTwo.greys, endTwo.times, cols, rows)).map(c => c.at)).toEqual([10.6]);
    // 1-frame flash at the very last frame (frame 19).
    const endOne = frames(20, (f) => f === 19 ? 190 : 35);
    expect((await cutsIn(endOne.greys, endOne.times, cols, rows)).map(c => c.at)).toEqual([10.633]);
  });

  it("keeps both edges of a single-frame flash in the middle instead of merging them", async () => {
    const flash = frames(20, (f) => f === 10 ? 200 : 30);
    expect((await cutsIn(flash.greys, flash.times, cols, rows)).map(c => [c.at, c.share])).toEqual([
      [10.333, 1],
      [10.367, 1],
    ]);
  });

  it("detects a hard scene cut inside moving B-roll without firing on continuous camera pans", async () => {
    // Scene A moves steadily (+3 grey/frame), hard-cuts at frame 12 to Scene B (also moving steadily +3 grey/frame).
    const movingCut = frames(24, (f, c) => f < 12 ? 30 + (f * 3) + (c % cols) * 4 : 160 + ((f - 12) * 3) + ((cols - 1 - (c % cols)) * 4));
    expect((await cutsIn(movingCut.greys, movingCut.times, cols, rows)).map(c => c.at)).toEqual([10.4]);
    // Fast continuous pan across all frames has uniform high frame-to-frame motion and zero cuts.
    const pan = frames(24, (f, c) => 30 + ((f * 15 + (c % cols) * 20) % 160));
    expect(await cutsIn(pan.greys, pan.times, cols, rows)).toEqual([]);
  });
});
