import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg, runCapture, type GraphicImageSample } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { cutLineNotes as notesOf, cutLines, heldParts, lineReader, strayStrips, strokesAt, type HeldPart } from "./cutLines.js";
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

describe("strayStrips", () => {
  /** A page 400 px wide and 600 tall on `ground`, with what `draw` lays on it. */
  const page = (ground: number, draw: (fill: (x0: number, y0: number, x1: number, y1: number, shade: number | ((x: number, y: number) => number)) => void) => void) => {
    const grey = new Uint8Array(400 * 600).fill(ground);
    draw((x0, y0, x1, y1, shade) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) grey[y * 400 + x] = typeof shade === "number" ? shade : shade(x, y); });
    return grey;
  };
  const photo = (x: number) => 40 + (x * 7) % 150;
  const words = (fill: (x0: number, y0: number, x1: number, y1: number, shade: number) => void, top: number) => { for (let i = 0; i < 40; i++) fill(20 + i * 6, top, 23 + i * 6, top + 12, 20); };
  const all: [number, number, number, number] = [0, 0, 400, 600];

  it.each([["white", 252], ["near black", 24]])("finds the first rows of a photo under a page's last line, on a %s page", (_, ground) => {
    const shot = page(ground, fill => { words(fill as never, 570); fill(20, 592, 380, 600, x => ground < 100 ? 90 + photo(x) / 2 : photo(x)); });
    expect(strayStrips(shot, 400, all)).toEqual([undefined, undefined, undefined, 8]);
    // Ended before it, nothing shows.
    expect(strayStrips(shot, 400, [0, 0, 400, 591])).toEqual([undefined, undefined, undefined, undefined]);
    // The same along the head of a crop that starts inside it.
    const above = page(ground, fill => fill(20, 0, 380, 210, x => ground < 100 ? 90 + photo(x) / 2 : photo(x)));
    expect(strayStrips(above, 400, [0, 204, 400, 600])).toEqual([undefined, 6, undefined, undefined]);
  });

  it("finds two dark corners, and a picture that starts down one side", () => {
    expect(strayStrips(page(252, fill => { fill(0, 572, 48, 600, 12); fill(352, 572, 400, 600, 12); }), 400, all)[3]).toBe(28);
    expect(strayStrips(page(252, fill => fill(388, 100, 400, 500, (_x, y) => photo(y))), 400, all)).toEqual([undefined, undefined, 12, undefined]);
  });

  it("says nothing of letters along an edge, a border, a margin, a photo's own edge or a thing shown at its full height", () => {
    const none = [undefined, undefined, undefined, undefined];
    expect(strayStrips(page(252, fill => words(fill as never, 594)), 400, all)).toEqual(none);
    expect(strayStrips(page(252, fill => { fill(0, 0, 400, 4, 190); fill(0, 0, 4, 600, 190); fill(396, 0, 400, 600, 190); }), 400, all)).toEqual(none);
    // A quoted card with the page showing beside it.
    expect(strayStrips(page(20, fill => fill(0, 0, 12, 600, 252)), 400, all)).toEqual(none);
    expect(strayStrips(page(252, fill => { fill(0, 0, 400, 600, photo); fill(0, 588, 400, 600, 10); }), 400, all)).toEqual(none);
    expect(strayStrips(page(252, fill => fill(20, 500, 380, 600, photo)), 400, all)).toEqual(none);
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

  it("leaves out icons, faded edges, pictures that lie turned and the video's own edges, and knows a picture's own ends from a crop's", () => {
    const parts = tracked();
    parts.observe([
      sample({ path: "/key/icon.png", width: 90, height: 90 }), sample({ path: "/key/fade.png", faded: true }), sample({ path: "/key/leaning.png", turned: true }),
      sample({ path: "/key/full.png", x: 0, y: 0, width: 1920, height: 1080 })], 0);
    expect(parts.held(5)).toEqual([]);
    parts.observe([sample({ sourceTop: 0, sourceBottom: 1 })], 0);
    expect(parts.held(5)).toMatchObject([{ cropped: [false, false, false, false], seen: [true, true, true, true], scale: 0.05 }]);
    // A page that starts inside the frame and runs off its foot has one cropped edge.
    parts.observe([sample({ y: 300, height: 780 })], 0);
    expect(parts.held(5).map(p => [p.cropped, p.seen])).toEqual([[[false, true, false, false], [true, true, true, false]]]);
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
  const cutLineNotes = (parts: HeldPart[], signal = AbortSignal.timeout(20_000)) => notesOf(folder, parts, false, signal, lineReader({} as Ctx, signal));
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
      const part: HeldPart = { path: "/key/picture%201/page.png", width: 500, height: 4000, part: [0, 0.5, 1, 0.6], cropped: [false, true, false, true], seen: ALL, size: 1, scale: 1 };
      const { notes, unread } = await cutLineNotes([part, { ...part, path: "/key/gone.png" }]);
      expect(sizes).toEqual([480]);
      expect(unread).toBeUndefined();
      expect(notes).toEqual([expect.stringContaining("The crop of page.png slices text: its top edge goes through the line “The line the crop goes through” (at 0.49 the line shows whole, at 0.51 it is left out).")]);
      // Out of time on the second of three, it keeps what it found on the first and says what stopped it.
      const stop = new AbortController();
      vi.mocked(still.stillText).mockImplementationOnce(vi.mocked(still.stillText).getMockImplementation()!).mockImplementationOnce(async () => { stop.abort(new Error("Out of time")); throw new Error("Out of time"); });
      sizes.length = 0;
      expect(await cutLineNotes([part, { ...part, part: [0, 0.2, 1, 0.3] }, { ...part, part: [0, 0.8, 1, 0.9] }], stop.signal)).toEqual({ notes, unread: "Out of time" });
      expect(sizes).toEqual([480]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  // An article's card ended in 9 px of the photo under its byline, and another in two dark corners (2026-12-15).
  it("says when a picture ends in a strip of the next thing on the page, a crop of it or a file cut that way, and reads no text for the latter", async () => {
    await mkdir(folder, { recursive: true });
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=400x600", "-f", "lavfi", "-i", "testsrc2=s=360x100", "-filter_complex", "[0][1]overlay=20:560", "-frames:v", "1", join(folder, "article.png")]);
      const read = vi.spyOn(still, "stillText").mockResolvedValue({ width: 400, height: 600, lines: [] });
      const part = (bottom: number, over: Partial<HeldPart> = {}): HeldPart => ({ path: "/key/article.png", width: 400, height: 600, part: [0, 0, 1, bottom], cropped: [false, false, false, true], seen: ALL, size: 1, scale: 0.5, ...over });
      const notes = async (p: HeldPart) => (await cutLineNotes([p])).notes;
      expect(await notes(part(0.95))).toEqual(["article.png shows a strip of something else, 5 px deep, along its bottom edge: the next thing on the page, or part of its own design. Ended at 0.9317 of its height instead of 0.95, it leaves that out."]);
      expect(await notes(part(0.9317))).toEqual([]);
      // Along the video's own edge it isn't an edge anyone sees, and a pixel or less of it doesn't show.
      expect(await notes(part(0.95, { seen: [true, true, true, false] }))).toEqual([]);
      expect(await notes(part(0.95, { scale: 0.15 }))).toEqual([]);
      read.mockClear();
      await runCapture(resolveFfmpeg(), ["-v", "error", "-y", "-i", join(folder, "article.png"), "-vf", "crop=400:570:0:0", "-frames:v", "1", join(folder, "cut.png")]);
      expect(await notes(part(1, { path: "/key/cut.png", height: 570, cropped: [false, false, false, false] }))).toEqual(["cut.png shows a strip of something else, 5 px deep, along its bottom edge: the next thing on the page, or part of its own design. Ended at 0.9807 of its height instead of 1, it leaves that out."]);
      expect(read).not.toHaveBeenCalled();
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  it("keeps what it finds on one picture when another can't be opened, says so only of a crop, and leaves a vector logo alone", async () => {
    await mkdir(folder, { recursive: true });
    try {
      // In full colour from the start: an older FFmpeg makes a page of half-size colour 600 rows tall.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=400x601,format=gbrp", "-f", "lavfi", "-i", "testsrc2=s=360x100", "-filter_complex", "[0][1]overlay=20:561:format=gbrp", "-frames:v", "1", join(folder, "article.png")]);
      await runCapture(resolveFfmpeg(), ["-v", "error", "-i", join(folder, "article.png"), "-q:v", "2", "-pix_fmt", "yuvj420p", join(folder, "article.jpg")]);
      await writeFile(join(folder, "logo.svg"), "<svg xmlns='http://www.w3.org/2000/svg' width='400' height='100'><text y='50'>Acme</text></svg>");
      await writeFile(join(folder, "broken.png"), "not a picture");
      vi.spyOn(still, "stillText").mockImplementation(async (_ctx, picture) => {
        if (Buffer.from(picture).toString() === "not a picture") throw new Error("This file isn't a picture Scarlet can read.");
        return { width: 400, height: 601, lines: [] };
      });
      const part = (name: string, cropped: boolean): HeldPart => ({ path: `/key/${name}`, width: 400, height: 601, part: [0, 0, 1, 0.95], cropped: [false, false, false, cropped], seen: ALL, size: 1, scale: 1 });
      const notes = (...names: Array<[string, boolean]>) => cutLineNotes(names.map(([name, cropped]) => part(name, cropped)));
      const strip = (name: string) => expect.stringMatching(new RegExp(`^${name} shows a strip of something else, (9|10|11|12) px deep, along its bottom edge: `));
      expect(await notes(["broken.png", true], ["article.png", true])).toEqual({ notes: [strip("article.png")], unread: "This file isn't a picture Scarlet can read." });
      expect(await notes(["broken.png", false], ["logo.svg", true], ["logo.svg", false], ["article.png", true])).toEqual({ notes: [strip("article.png")] });
      // An odd number of rows of a photo whose colour is kept at half size.
      expect(await notes(["article.jpg", true])).toEqual({ notes: [strip("article.jpg")] });
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
