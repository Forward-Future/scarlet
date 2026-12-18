import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeMedia } from "@scarlet/render";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { readingIdentity, type VideoMedia } from "./pictureReading.js";
import { changedAreas, detailCells, screenMotion } from "./screenMotion.js";

describe("changedAreas", () => {
  it("makes one area of cells that touch or nearly do, and keeps a lone cell apart, largest first", () => {
    const cols = 10, rows = 6, cells = new Uint8Array(cols * rows);
    for (const [x, y] of [[1, 1], [2, 1], [4, 2], [2, 3], [8, 5]]) cells[y * cols + x] = 1;
    expect(changedAreas(cells, cols, rows)).toEqual([[0.1, 0.167, 0.5, 0.667, 0.067], [0.8, 0.833, 0.9, 1, 0.017]]);
  });
});

describe("detailCells", () => {
  it("marks the cells with something in them, and leaves a flat background and a soft gradient out", () => {
    const width = 40, height = 20, rgb = Buffer.alloc(width * height * 3, 20);
    // A gradient across the whole frame, a few levels from one cell to the next, and a white ring's edge in the cell at column 3, row 1 of a 4 × 2 grid.
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgb.fill(20 + Math.floor(x / 4), (y * width + x) * 3, (y * width + x) * 3 + 3);
    for (let y = 12; y < 15; y++) for (let x = 33; x < 36; x++) rgb.fill(240, (y * width + x) * 3, (y * width + x) * 3 + 3);
    const bits = detailCells(rgb, width, height, 4, 2);
    expect([...Array(8).keys()].map(i => (bits[i >> 3]! >> (i & 7)) & 1)).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
  });
});

describe("where a recording's picture changes", () => {
  let root: string, media: VideoMedia;
  const work: Array<Promise<unknown>> = [];
  const ctx = () => ({
    paths: { root, tmp: join(root, "tmp"), waveforms: () => join(root, "waveforms"), media: () => root },
    log: () => {}, track: <T>(p: Promise<T>) => { work.push(p); return p; }, settings: () => ({ render: { hwaccel: "none" } }),
    projectSignal: () => new AbortController().signal, mediaSignal: () => new AbortController().signal,
  }) as unknown as Ctx;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "screen-motion-"));
    // A box comes in the middle of a minute, goes just after one and comes back on one.
    await ffmpeg(["-f", "lavfi", "-i", "color=c=black:s=128x72:r=10:d=125,drawbox=x=33:y=17:w=64:h=40:c=white:t=fill:enable='mod(gte(n,301)+gte(n,601)+gte(n,1200),2)'",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-y", join(root, "screen.mp4")]);
    const { fps, duration, width, height, hasAlpha } = await probeMedia(join(root, "screen.mp4"));
    media = { id: "med_1", projectId: "prj_1", kind: "video", path: "screen.mp4", hash: "h1", fps, duration, width, height, hasAlpha } as VideoMedia;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("lists a change right on a minute as it does any other, once", async () => {
    const read = await screenMotion(ctx(), media, {}, { waitMs: 60_000 });
    expect(read.done).toBe(true);
    expect(read.seconds.map(s => s.at)).toEqual([29, 59, 119]);
    expect(read.seconds[1]!.areas).toEqual(read.seconds[0]!.areas);
    expect(read.detail.map(d => d.at)).toEqual([0, 30, 60, 120]);
  });

  it("answers from what the version before read, which missed those, and reads it again once", async () => {
    const nothing = { seconds: [], detail: [] };
    mkdirSync(join(root, "waveforms"));
    writeFileSync(join(root, "waveforms", "med_1.screen-motion.json"), JSON.stringify({ identity: readingIdentity(2, media, 4, 384, 64, 36, 8, 60),
      chunks: { 0: { ...nothing, seconds: [{ at: 29, areas: [] }] }, 1: nothing, 2: nothing } }));
    const ask = async () => { const read = await screenMotion(ctx(), media, {}, { waitMs: 0 }); return [read.done, read.seconds.map(s => s.at)]; };
    expect(await ask()).toEqual([true, [29]]);
    await Promise.all(work);
    expect(await ask()).toEqual([true, [29, 59, 119]]);
  });
});
