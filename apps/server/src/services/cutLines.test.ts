import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg, runCapture, type GraphicImageSample } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { cutLineNotes, cutLines, heldParts, strokesAt, type HeldPart } from "./cutLines.js";
import * as still from "./stillText.js";

const line = (text: string, top: number, bottom = top + 0.02, left = 0.1, right = 0.9) => ({ text, box: [left, top, right, bottom] as [number, number, number, number] });
const ALL: HeldPart["cropped"] = [true, true, true, true];
const page = [
  line("Wall Street rushed to sell, and the first line of the paragraph", 0.10), line("that one model wrote proofs of three open problems", 0.13),
  line("in a week, which nobody had expected", 0.16), line("Read more", 0.30, 0.31, 0.1, 0.2)];

describe("cutLines", () => {
  it("names the line each edge goes through, and where the edge would show it whole or leave it out", () => {
    const [top, bottom, ...rest] = cutLines(page, [0, 0.142, 1, 0.17], ALL);
    expect(rest).toEqual([]);
    expect(top).toEqual({ side: "top", text: page[1]!.text, whole: expect.closeTo(0.125, 6), without: expect.closeTo(0.155, 6) });
    // The next line is far off, so the edge goes no further than half a line past this one.
    expect(bottom).toEqual({ side: "bottom", text: page[2]!.text, whole: expect.closeTo(0.19, 6), without: expect.closeTo(0.155, 6) });
    // At either place no line is cut any more.
    for (const edge of [0.125, 0.155]) expect(cutLines(page, [0, edge, 1, 0.19], ALL)).toEqual([]);
  });

  it("says nothing of an edge in the air round a line, between two lines, or at the picture's or the video's own end", () => {
    expect(cutLines(page, [0, 0.1315, 1, 0.1585], ALL)).toEqual([]);
    expect(cutLines(page, [0, 0.125, 1, 0.155], ALL)).toEqual([]);
    expect(cutLines(page, [0, 0.142, 1, 0.17], [true, false, true, false])).toEqual([]);
  });

  it("leaves alone a line beside the crop, and finds the next line above by its middle where boxes touch", () => {
    expect(cutLines([line("A menu down the side", 0.13, 0.15, 0, 0.12)], [0.1, 0.14, 1, 0.5], ALL)).toEqual([]);
    const tight = [line("The line above it", 0.1, 0.122), line("and the one that is cut", 0.12, 0.142)];
    expect(cutLines(tight, [0, 0.131, 1, 0.5], ALL)).toMatchObject([{ side: "top", text: "and the one that is cut", whole: expect.closeTo(0.121, 6) }]);
  });

  it("goes by the letters where it has them: tops shaved off, or the next line's as a row of dots, but not a tail or two", () => {
    const at = (strokes: number | undefined) => () => strokes === undefined ? undefined : { at: strokes, most: 60 };
    // Hard against the box's top, where the box alone would pass for air.
    expect(cutLines(page, [0, 0.131, 1, 0.19], [false, true, false, false], at(9))).toMatchObject([{ side: "top", text: page[1]!.text }]);
    expect(cutLines(page, [0, 0.1, 1, 0.1595], [false, false, false, true], at(9))).toMatchObject([{ side: "bottom", text: page[2]!.text, without: expect.closeTo(0.155, 6) }]);
    expect(cutLines(page, [0, 0.1, 1, 0.146], [false, false, false, true], at(2))).toEqual([]);
    // Letters that can't be told from what is behind them leave it to the box.
    expect(cutLines(page, [0, 0.131, 1, 0.19], [false, true, false, false], at(undefined))).toEqual([]);
    expect(cutLines(page, [0, 0.14, 1, 0.19], [false, true, false, false], at(undefined))).toHaveLength(1);
    // Two strokes are all there is of “AI”.
    expect(cutLines([line("AI", 0.1)], [0, 0.112, 1, 0.5], [false, true, false, false], () => ({ at: 2, most: 3 }))).toHaveLength(1);
  });

  it("says when a side cuts the ends off lines, and how far they run", () => {
    expect(cutLines(page, [0, 0.09, 0.7, 0.2], ALL)).toEqual([{ side: "right", text: page[0]!.text, lines: 3, whole: 0.9 }]);
    expect(cutLines(page, [0.3, 0.09, 1, 0.2], ALL)).toEqual([{ side: "left", text: page[0]!.text, lines: 3, whole: 0.1 }]);
    // One long line beside others that fit may be a wide headline or a table's cell: only a run of them is said.
    expect(cutLines([line("A single wide line", 0.1), line("fits", 0.13, 0.15, 0.1, 0.4)], [0, 0.09, 0.7, 0.2], ALL)).toEqual([]);
  });
});

describe("strokesAt", () => {
  // Twenty letters 3 px wide, 20 px tall from row 20: five reach up to row 10, two down to row 48, and a rule runs under them all.
  const letters = (paper: number, ink: number) => {
    const grey = new Uint8Array(200 * 60).fill(paper);
    const draw = (x0: number, x1: number, y0: number, y1: number) => { for (let y = y0; y < y1; y++) grey.fill(ink, y * 200 + x0, y * 200 + x1); };
    for (let i = 0; i < 20; i++) draw(10 + i * 9, 13 + i * 9, i % 4 === 0 ? 10 : 20, i % 10 === 3 ? 48 : 40);
    draw(8, 192, 50, 52);
    return grey;
  };
  const box: [number, number, number, number] = [8, 9, 192, 49];

  it.each([["dark on light", 250, 20], ["light on dark", 15, 230]])("counts the letters a row goes through, %s", (_, paper, ink) => {
    const at = (y: number) => strokesAt(letters(paper, ink), 200, box, y);
    expect([4, 10, 15, 30, 44, 49, 51].map(y => at(y)!.at)).toEqual([0, 0, 5, 20, 2, 0, 1]);
    expect(at(15)!.most).toBe(20);
  });

  it("can't count letters as pale as the page, or off the picture", () => {
    expect(strokesAt(letters(250, 230), 200, box, 15)).toBeUndefined();
    expect(strokesAt(letters(250, 20), 200, [210, 9, 260, 49], 15)).toBeUndefined();
    expect(strokesAt(letters(250, 20), 200, box, 80)).toMatchObject({ at: 0 });
  });
});

describe("heldParts", () => {
  const sample = (over: Partial<GraphicImageSample> = {}): GraphicImageSample => ({
    path: "/key/page.png", sourceWidth: 2000, sourceHeight: 400, width: 850, height: 200, naturalWidth: 2000, naturalHeight: 4000,
    sourceLeft: 0, sourceTop: 0.2, sourceRight: 1, sourceBottom: 0.3, opacity: 1, x: 1000, y: 200, ...over });
  const tracked = () => heldParts({ width: 1920, height: 1080 });

  it("keeps the part a card rests on, whatever order its frames are drawn in, and not what slides past", () => {
    const parts = tracked();
    parts.observe([sample()], 0.7);
    parts.observe([sample({ sourceTop: 0.8, sourceBottom: 0.9 })], 6);
    parts.observe([sample({ sourceBottom: 0.25, height: 100 })], 0.3);
    parts.observe([sample({ opacity: 0.2 })], 0);
    parts.observe([sample({ sourceTop: 0.5, sourceBottom: 0.6 })], 5.8);
    expect(parts.held(9).map(p => [p.part, p.cropped])).toEqual([
      [[0, 0.2, 1, 0.3], [false, true, false, true]], [[0, 0.8, 1, 0.9], [false, true, false, true]]]);
  });

  it("leaves out pictures shown whole, icons, faded edges and the video's own edges", () => {
    const parts = tracked();
    parts.observe([
      sample({ sourceTop: 0, sourceBottom: 1 }), sample({ path: "/key/icon.png", width: 90, height: 90 }), sample({ path: "/key/fade.png", faded: true }),
      sample({ path: "/key/full.png", x: 0, y: 0, width: 1920, height: 1080 })], 0);
    expect(parts.held(5)).toEqual([]);
    // A page that starts inside the frame and runs off its foot has one cropped edge.
    parts.observe([sample({ y: 300, height: 780 })], 0);
    expect(parts.held(5).map(p => p.cropped)).toEqual([[false, true, false, false]]);
  });

  it("counts a part held for half of a graphic too short to hold one for a second", () => {
    const parts = tracked();
    parts.observe([sample()], 0.2);
    expect(parts.held(0.9)).toHaveLength(1);
    expect(parts.held(0.35)).toHaveLength(0);
  });

  it("goes by the frames themselves when only a few were drawn: what two of them show stays, and what one shows may be passing", () => {
    const parts = tracked(), passing = sample({ sourceTop: 0.5, sourceBottom: 0.6 });
    parts.observe([sample()], 0.4);
    parts.observe([sample()], 0.6);
    parts.observe([passing], 0.8);
    expect(parts.held(0.9, true).map(p => p.part[1])).toEqual([0.2]);
    // The time from the last one to the end was never seen.
    const late = tracked();
    late.observe([sample()], 1);
    late.observe([passing], 1.2);
    expect(late.held(9, true)).toEqual([]);
    const only = tracked();
    only.observe([passing], 1.2);
    expect(only.held(9, true)).toHaveLength(1);
  });
});

describe("cutLineNotes", () => {
  const folder = mkdtempSync(join(tmpdir(), "scarlet-cut-lines-"));
  afterEach(() => vi.restoreAllMocks());

  it("reads the picture round the crop alone and gives the edges as fractions of the whole picture", async () => {
    try {
      await mkdir(join(folder, "picture 1"), { recursive: true });
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=500x4000", "-frames:v", "1", join(folder, "picture 1", "page.png")]);
      await writeFile(join(folder, "page.png"), "another picture");
      const sizes: number[] = [];
      vi.spyOn(still, "stillText").mockImplementation(async (_ctx, picture) => {
        sizes.push(Buffer.from(picture).readUInt32BE(20));
        // Read from 1960 px (40 above the crop) to 2440.
        return { width: 500, height: 480, lines: [{ text: "The line the crop goes through", box: [0.1, 20 / 480, 0.9, 60 / 480], at: [] }] };
      });
      const part: HeldPart = { path: "/key/picture%201/page.png", width: 500, height: 4000, part: [0, 0.5, 1, 0.6], cropped: [false, true, false, true], size: 1 };
      const notes = await cutLineNotes({} as Ctx, folder, [part, { ...part, path: "/key/gone.png" }], false, AbortSignal.timeout(20_000));
      expect(sizes).toEqual([480]);
      expect(notes).toEqual([expect.stringContaining("The crop of page.png slices text: its top edge goes through the line “The line the crop goes through” (at 0.49 the line shows whole, at 0.51 it is left out).")]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
