import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { cutsIn, pictureCuts } from "./pictureCuts.js";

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

describe("pictureCuts", () => {
  it("times a change at the frame it starts on, in a recording whose frames fall between whole seconds", async () => {
    const root = mkdtempSync(join(tmpdir(), "picture-cuts-"));
    try {
      const media = join(root, "media");
      mkdirSync(media);
      const rate = 30000 / 1001, changes = [40, 1830, 1875, 1920];
      // The picture turns from dark to light, or back, at each of these frames. The later ones are in the second minute read.
      const light = changes.map(n => `gte(n,${n})`).join("+");
      await ffmpeg(["-f", "lavfi", "-i", "color=black:s=64x36:r=30000/1001:d=70", "-vf", `lutyuv=y=40,drawbox=c=white:t=fill:enable='mod(${light},2)'`,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-y", join(media, "clip.mp4")]);
      const ctx = {
        paths: { root, tmp: join(root, "tmp"), waveforms: () => join(root, "waveforms"), media: () => media },
        log: () => {}, track: <T>(p: Promise<T>) => p, settings: () => ({ render: { hwaccel: "none" } }),
        projectSignal: () => new AbortController().signal, mediaSignal: () => new AbortController().signal,
      } as unknown as Ctx;
      const read = await pictureCuts(ctx, { id: "med_1", projectId: "prj_1", kind: "video", name: "clip", path: "clip.mp4", duration: 70, hash: "h1", fps: rate, width: 64, height: 36 } as never,
        {}, { waitMs: 60_000 });
      expect(read.done).toBe(true);
      expect(read.cuts.map(c => c.exactAt! * rate)).toEqual(changes.map(n => expect.closeTo(n, 3)));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
