import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveFfmpeg, runCapture } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { lineReader } from "./cutLines.js";
import { goesOnTo, offMark, offMarkNotes, restingMarks } from "./offMarks.js";
import * as still from "./stillText.js";

/** A line whose letters are each a hundredth of the picture wide, from `left`. */
const line = (text: string, top = 0.5, left = 0.1): still.StillLine => ({ text, box: [left, top, left + text.length / 100, top + 0.04], at: [...text].map((_, i) => (i + 0.5) / text.length) });
const LINE = line("broke RSA-1024, a 1024-Bit key");

describe("offMark", () => {
  it("names the word each edge goes through, and where the edge would take it or leave it", () => {
    // “broke” is letters 0 to 5, “RSA” 6 to 9, “1024” 10 to 14, “a” 16, “1024” 18 to 22, “Bit” 23 to 26.
    const off = offMark([0.13, 0.498, 0.345, 0.542], [LINE])!;
    expect(off.over).toBe("ke RSA-1024, a 1024-B");
    expect(off.edges.map(e => [e.side, e.word])).toEqual([["left", "broke"], ["right", "Bit"]]);
    expect(off.edges[0]).toMatchObject({ whole: expect.closeTo(0.1, 2), without: expect.closeTo(0.155, 2) });
    expect(off.edges[1]).toMatchObject({ whole: expect.closeTo(0.36, 2), without: expect.closeTo(0.325, 2) });
    expect(off.row).toBeUndefined();
    // At either place no word is cut any more.
    for (const left of [off.edges[0]!.whole, off.edges[0]!.without]) for (const right of [off.edges[1]!.whole, off.edges[1]!.without]) expect(offMark([left, 0.498, right, 0.542], [LINE])).toBeUndefined();
  });

  it("says nothing of a mark on whole words, a little over a letter's edge, or on no words", () => {
    expect(offMark([0.158, 0.497, 0.248, 0.543], [LINE])).toBeUndefined();
    expect(offMark([0.164, 0.497, 0.236, 0.543], [LINE])).toBeUndefined();
    expect(offMark([0.13, 0.7, 0.345, 0.74], [LINE])).toBeUndefined();
    expect(offMark([0.5, 0.498, 0.6, 0.542], [LINE])).toBeUndefined();
  });

  it("measures an edge in the line's letters, which a word of narrow ones hasn't", () => {
    // Each letter a hundredth of the picture wide, those of “will” half that.
    const text = "machines will come", widths = [...text].map((_, i) => i >= 9 && i < 13 ? 0.5 : 1), wide = widths.reduce((a, b) => a + b);
    const at = widths.map((w, i) => (widths.slice(0, i).reduce((a, b) => a + b, 0) + w / 2) / wide), narrow = { text, at, box: [0.1, 0.5, 0.1 + wide / 100, 0.54] } as still.StillLine;
    // “will” is from 0.19 to 0.21.
    expect(offMark([0.192, 0.498, 0.26, 0.542], [narrow])).toBeUndefined();
    expect(offMark([0.196, 0.498, 0.26, 0.542], [narrow])!.edges).toMatchObject([{ side: "left", word: "will" }]);
    expect(offMark([0.105, 0.498, 0.21, 0.542], [narrow])!.edges).toMatchObject([{ side: "left", word: "machines" }]);
  });

  it("says when a mark sits off its line, and leaves underlines and blocks over several lines alone", () => {
    expect(offMark([0.155, 0.484, 0.245, 0.524], [LINE])!.row).toEqual({ top: 0.5, bottom: 0.54, off: expect.closeTo(-0.4, 6) });
    expect(offMark([0.155, 0.516, 0.245, 0.556], [LINE])!.row!.off).toBeCloseTo(0.4, 6);
    // Taller than its line, it covers all of it wherever its middle is.
    expect(offMark([0.155, 0.48, 0.245, 0.542], [LINE])).toBeUndefined();
    expect(offMark([0.13, 0.536, 0.345, 0.545], [LINE])).toBeUndefined();
    expect(offMark([0.13, 0.49, 0.345, 0.6], [LINE, line("and a second line under it", 0.55)])).toBeUndefined();
  });

  it("says when one end runs on past the line and the other fits its words", () => {
    // The line runs from 0.1 to 0.4, each letter a hundredth.
    expect(offMark([0.158, 0.498, 0.47, 0.542], [LINE])).toEqual({ over: "RSA-1024, a 1024-Bit key", edges: [], out: { side: "right", letters: expect.closeTo(7, 6), end: 0.4 } });
    expect(offMark([0.06, 0.498, 0.247, 0.542], [LINE])).toEqual({ over: "broke RSA-1024,", edges: [], out: { side: "left", letters: expect.closeTo(4, 6), end: 0.1 } });
    // A little air at an end, room at both, and an end still on its way are the design's own.
    expect(offMark([0.158, 0.498, 0.42, 0.542], [LINE])).toBeUndefined();
    expect(offMark([0.06, 0.498, 0.44, 0.542], [LINE])).toBeUndefined();
    expect(offMark([0.06, 0.498, 0.247, 0.542], [LINE], true)).toBeUndefined();
    // Beside the end that runs on, one inside a word is still named.
    expect(offMark([0.13, 0.498, 0.47, 0.542], [LINE])).toMatchObject({ edges: [{ side: "left", word: "broke" }], out: { side: "right" } });
  });

  it("puts a line the reader found in pieces together, and goes by the line most of the mark is on", () => {
    const pieces = [line("broke RSA-1024,", 0.5), line("a 1024-Bit key", 0.501, 0.26), line("another line altogether", 0.545)];
    expect(offMark([0.158, 0.5, 0.345, 0.545], pieces)!.edges).toMatchObject([{ side: "right", word: "Bit" }]);
    expect(offMark([0.158, 0.5, 0.362, 0.545], pieces)).toBeUndefined();
  });

  // A highlight 3.7 lines tall lay over the space above the one line its card quoted (2026-12-16).
  it("says when a tall mark covers lines of nothing on one side of its words, and leaves a block with room all round alone", () => {
    const [first, second] = [line("On November 16th, Anthropic shared", 0.5), line("with several of us a first draft", 0.55)];
    const room = (top: number, bottom: number, lines = [first!, second!]) => offMark([0.08, top, 0.46, bottom], lines);
    expect(room(0.36, 0.53, [first!])).toEqual({ over: first!.text, edges: [], room: { side: "above", lines: expect.closeTo(3.5, 6), top: 0.5, bottom: 0.54 } });
    expect(room(0.49, 0.67)).toEqual({ over: `${first!.text} ${second!.text}`, edges: [], room: { side: "below", lines: expect.closeTo(2, 6), top: 0.5, bottom: expect.closeTo(0.59, 6) } });
    expect(room(0.49, 0.6)).toBeUndefined();
    expect(room(0.42, 0.67)).toBeUndefined();
    expect(room(0.36, 0.49)).toBeUndefined();
  });

  it("leaves the end of a mark still being swept across alone", () => {
    expect(offMark([0.158, 0.498, 0.345, 0.542], [LINE], true)).toBeUndefined();
    expect(offMark([0.13, 0.498, 0.345, 0.542], [LINE], true)!.edges).toMatchObject([{ side: "left", word: "broke" }]);
  });
});

// “…solve problems related to” was lit, and “cryptography.” on the line under it never was (2026-12-16).
describe("goesOnTo", () => {
  const lit = line("to stop using its models to solve problems related to"), end = lit.box[2], rest = line("cryptography.", 0.55);
  const on = (left: number, right: number, top = 0.498) => [left, top, right, top + 0.044] as [number, number, number, number];

  it("gives the line a sentence goes on to when a mark stops with its own", () => {
    expect(goesOnTo(on(0.1, end), [rest, lit], [])).toBe("cryptography.");
    expect(goesOnTo(on(0.3, end + 0.01), [rest, lit], [on(0.1, end, 0.3)])).toBe("cryptography.");
  });

  it.each<[string, still.StillLine[], ReturnType<typeof on>, Array<ReturnType<typeof on>>]>([
    ["the next line has a mark of its own", [lit, rest], on(0.1, end), [on(0.1, 0.23, 0.548)]],
    ["it stops before its line does", [lit, rest], on(0.1, end - 0.03), []],
    ["it runs on past its line", [lit, rest], on(0.1, end + 0.04), []],
    ["the sentence ends with the line", [line("They are not calling out this one."), rest], on(0.1, 0.44), []],
    ["the next line starts afresh", [lit, line("9:40 AM · Nov 29, 2026", 0.55)], on(0.1, end), []],
    ["the next line is further down", [lit, line("cryptography.", 0.6)], on(0.1, end), []],
    ["the next line is in another column", [lit, line("cryptography.", 0.55, 0.4)], on(0.1, end), []],
    ["the next line is in smaller type", [lit, { ...rest, box: [0.1, 0.55, 0.2, 0.575] }], on(0.1, end), []],
  ])("says nothing where %s", (_, lines, box, marks) => expect(goesOnTo(box, lines, marks)).toBeUndefined());
});

describe("restingMarks", () => {
  const mark = (left: number, right: number, path = "/key/page.png") => ({ path, width: 1000, height: 500, box: [left, 0.5, right, 0.54] as [number, number, number, number] });

  it("keeps where a mark comes to rest, not where it was on its way there, whatever order its frames are drawn in", () => {
    const marks = restingMarks();
    marks.observe([mark(0.1, 0.4)], 0.3);
    marks.observe(undefined, 0);
    marks.observe([mark(0.1, 0.3)], 0.2);
    marks.observe([mark(0.1, 0.2)], 0.1);
    expect(marks.list(3)).toEqual([mark(0.1, 0.4)]);
  });

  it("knows each place of one that goes from words to words", () => {
    const marks = restingMarks();
    for (const [at, left] of [[0, 0.1], [1, 0.12], [1.1, 0.2], [1.2, 0.3], [2, 0.3]] as const) marks.observe([mark(left, left + 0.1)], at);
    expect(marks.list(3).map(m => m.box[0])).toEqual([0.1, 0.3]);
  });

  // Read along to the end of a page, the last line's highlight was judged by where it had got to (2026-12-15).
  it("calls one swept on to the very end moving, with where it starts", () => {
    const marks = restingMarks();
    for (let i = 0; i <= 20; i++) marks.observe([mark(0.1, 0.1 + i / 40)], i / 10);
    expect(marks.list(2.1)).toEqual([{ ...mark(0.1, 0.6), moving: true }]);
  });

  it("holds what two of a few frames agree on, and says of the rest only where it starts", () => {
    const marks = restingMarks();
    marks.observe([mark(0.1, 0.2)], 1);
    marks.observe([mark(0.1, 0.4), mark(0.5, 0.6), mark(0.7, 0.75)], 3);
    marks.observe([mark(0.1, 0.4), mark(0.7, 0.8)], 5);
    expect(marks.list(8, true)).toEqual([mark(0.1, 0.4), { ...mark(0.7, 0.8), moving: true }]);
  });

  it("says only where a mark starts when one frame was looked at", () => {
    const marks = restingMarks();
    marks.observe([mark(0.1, 0.27)], 1);
    expect(marks.list(4, true)).toEqual([{ ...mark(0.1, 0.27), moving: true }]);
    // A picture that holds still is drawn once, and that is all of it.
    expect(marks.list(4)).toEqual([mark(0.1, 0.27)]);
  });
});

describe("when a mark comes on", () => {
  const mark = (left: number, right: number, path = "/key/page.png") => ({ path, width: 1000, height: 500, box: [left, 0.5, right, 0.54] as [number, number, number, number] });
  /** A line lit all at once: when it comes on, by what the page's elements show from second to second and which of them it is on. */
  const lit = (image: number, on: (at: number) => boolean, elements: (at: number) => Parameters<ReturnType<typeof restingMarks>["shown"]>[0]) => {
    const marks = restingMarks(), line = { ...mark(0.1, 0.5), image };
    for (let i = 0; i <= 80; i++) { const at = i / 10; marks.shown(elements(at), at); marks.observe(on(at) ? [line] : [], at); }
    return marks.timed(marks.list(8.1)[0]!);
  };
  const page = "/key/page.png", whole = { sourceTop: 0, sourceBottom: 1 };
  const shown = (path = "/key/page.png", opacity = 1) => ({ path, opacity });

  it("gives the seconds one is swept over its words in, and leaves out one that is there with its picture", () => {
    const marks = restingMarks();
    // One picture is there from the start with a mark on it, and a second mark sweeps from 2 to 3 s. The other fades in at 4 s with its mark on.
    for (let i = 60; i >= 0; i--) {
      const at = i / 10;
      marks.shown([shown(), shown("/key/other.png", at < 4 ? 0.2 : 1)], at);
      marks.observe([mark(0.1, 0.2), ...(at >= 2 ? [mark(0.3, 0.3 + Math.min(1, at - 2 + 0.05) * 0.4)] : []), ...(at >= 4.1 ? [mark(0.1, 0.5, "/key/other.png")] : []), ...(at >= 5 ? [mark(0.6, 0.8, "/key/other.png")] : [])], at);
    }
    expect(marks.list(6).map(m => [m.path, m.box[0], marks.timed(m)])).toEqual([
      ["/key/page.png", 0.1, undefined], ["/key/page.png", 0.3, { from: 2, to: 3 }],
      ["/key/other.png", 0.1, undefined], ["/key/other.png", 0.6, { from: 5, to: 5 }],
    ]);
  });

  it.each([
    ["on a card over a blurred copy of its own page", 1, (at: number) => at >= 2.2, (at: number) => [{ path: page, image: 0, ...whole }, { path: page, image: 1, ...whole, opacity: Math.min(1, Math.max(0, at - 2) / 0.4) }]],
    ["on a close-up that takes over from the whole page", 1, (at: number) => at >= 5, (at: number) => [{ path: page, image: at < 5 ? 0 : 1, ...whole }]],
    ["further down a page that scrolls to it", 0, (at: number) => at >= 3.5, (at: number) => [{ path: page, image: 0, sourceTop: Math.min(1, Math.max(0, at - 3)) * 0.4, sourceBottom: 0.1 + Math.min(1, Math.max(0, at - 3)) * 0.6 }]],
    ["on a page that fades in slowly", 0, (at: number) => at >= 1.75, (at: number) => [{ path: page, image: 0, ...whole, opacity: Math.min(1, Math.max(0, at - 1) / 1.5) }]],
    ["on a page that tilts in", 0, (at: number) => at >= 0.9, (at: number) => [{ path: page, image: 0, ...whole, ...(at < 0.9 && { turned: true }) }]],
  ])("leaves out one that is there with its place %s", (_, image, on, elements) => expect(lit(image, on, elements)).toBeUndefined());

  it("times one that comes on once its place has been in view", () => {
    expect(lit(0, at => at >= 5, at => [{ path: page, image: 0, sourceTop: 0.4, sourceBottom: at < 3 ? 0.45 : 0.7 }])).toEqual({ from: 5, to: 5 });
    // The page dims as its line lights, or is dim all through.
    expect(lit(0, at => at >= 5, at => [{ path: page, image: 0, ...whole, opacity: at < 5 ? 1 : 0.45 }])).toEqual({ from: 5, to: 5 });
    expect(lit(0, at => at >= 5, () => [{ path: page, image: 0, ...whole, opacity: 0.5 }])).toEqual({ from: 5, to: 5 });
    // Longer than its crop is wide, so never shown whole.
    expect(lit(0, at => at >= 5, () => [{ path: page, image: 0, ...whole, sourceRight: 0.2 }])).toEqual({ from: 5, to: 5 });
  });

  // A card faded over the last words the speaker read on it (2026-12-16).
  it.each([
    ["half faded", (at: number) => [{ path: page, image: 0, ...whole, opacity: Math.min(1, Math.max(0, 7.5 - at)) }], 7.1],
    ["half faded, where the page was dimmed as its line lit", (at: number) => [{ path: page, image: 0, ...whole, opacity: (at < 5 ? 1 : 0.8) * Math.min(1, Math.max(0, 7.5 - at)) }], 7.1],
    ["off the picture, scrolled on", (at: number) => [{ path: page, image: 0, sourceTop: Math.max(0, at - 6) * 0.4, sourceBottom: 1 }], 7.4],
    ["over, as another page comes", (at: number) => [{ path: at < 6 ? page : "/key/other.png", image: 0, ...whole }], 6],
  ])("says when the words are %s", (_, elements, until) => expect(lit(0, at => at >= 5, elements)).toEqual({ from: 5, to: 5, until }));

  it("says nothing of words that go and come back, or stay up on another copy of the page", () => {
    expect(lit(0, at => at >= 5, at => [{ path: page, image: 0, ...whole, opacity: at > 6 && at < 7 ? 0.4 : 1 }])).toEqual({ from: 5, to: 5 });
    expect(lit(0, at => at >= 5 && at < 6, at => [{ path: page, image: at < 6 ? 0 : 1, ...whole }])).toEqual({ from: 5, to: 5 });
  });
});

describe("offMarkNotes", () => {
  const folder = mkdtempSync(join(tmpdir(), "scarlet-off-marks-"));
  afterEach(() => vi.restoreAllMocks());

  it("names an end that runs on over nothing, not over something the reader passed by, nor one shared by lines marked to their column", async () => {
    const folder = mkdtempSync(join(tmpdir(), "scarlet-off-marks-"));
    try {
      // A dark spot stands after the second line's words, from 0.42 to 0.44 across, and one for the first line's first letter. The picture is low enough to be read whole.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=4000x300,drawbox=x=1680:y=184:w=80:h=4:c=black:t=fill,drawbox=x=410:y=154:w=20:h=4:c=black:t=fill", "-frames:v", "1", join(folder, "page.png")]);
      vi.spyOn(still, "stillText").mockResolvedValue({ width: 4000, height: 300, lines: [LINE, line("and a second line beneath it", 0.6), line("with a third under that one", 0.7)] });
      const on = (left: number, right: number, top: number) => ({ path: "/key/page.png", width: 4000, height: 300, box: [left, top, right, top + 0.04] as [number, number, number, number] });
      const signal = AbortSignal.timeout(20_000), notesOn = async (marks: Parameters<typeof offMarkNotes>[1]) => (await offMarkNotes(folder, marks, signal, lineReader({} as Ctx, signal))).notes;
      expect(await notesOn([on(0.1, 0.47, 0.5)])).toEqual([expect.stringContaining("The highlight over “broke RSA-1024, a 1024-Bit key” in page.png is off its words: it runs on 7 letters past them, over nothing (they end at 0.4).")]);
      expect(await notesOn([on(0.04, 0.247, 0.5)])).toEqual([expect.stringContaining("it starts 6 letters before them, over nothing (they start at 0.1).")]);
      // Past the picture's own edge there is nothing either.
      expect(await notesOn([on(-0.03, 0.247, 0.5)])).toEqual([expect.stringContaining("it starts 13 letters before them, over nothing (they start at 0.1).")]);
      expect(await notesOn([on(0.1, 0.47, 0.6)])).toEqual([]);
      expect(await notesOn([on(0.1, 0.47, 0.5), on(0.1, 0.47, 0.7)])).toEqual([]);
      // One that also goes through a word is told of that alone when what it runs over isn't nothing.
      expect(await notesOn([on(0.12, 0.47, 0.6)])).toEqual([expect.stringMatching(/is off its words: its left edge goes through “and” \([^)]*\)\. /)]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  it("counts a table's empty cells as nothing, whatever lines run down between them, and names lines of nothing above a tall mark's words", async () => {
    const folder = mkdtempSync(join(tmpdir(), "scarlet-off-marks-"));
    try {
      // The lines of a table run all the way down, 1.6 letters and 4.6 letters after the words, and a dark box stands above the second line.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=4000x300,drawbox=x=1662:y=0:w=6:h=300:c=gray:t=fill,drawbox=x=1782:y=0:w=6:h=300:c=gray:t=fill,drawbox=x=2400:y=60:w=300:h=30:c=black:t=fill", "-frames:v", "1", join(folder, "page.png")]);
      vi.spyOn(still, "stillText").mockResolvedValue({ width: 4000, height: 300, lines: [LINE, line("Galactic", 0.5, 0.55)] });
      const on = (left: number, right: number, top: number, bottom = top + 0.04) => ({ path: "/key/page.png", width: 4000, height: 300, box: [left, top, right, bottom] as [number, number, number, number] });
      const signal = AbortSignal.timeout(20_000), notesOn = async (...marks: Parameters<typeof offMarkNotes>[1]) => (await offMarkNotes(folder, marks, signal, lineReader({} as Ctx, signal))).notes;
      expect(await notesOn(on(0.1, 0.47, 0.5))).toEqual([expect.stringContaining("it runs on 7 letters past them, over nothing (they end at 0.4)")]);
      expect(await notesOn(on(0.08, 0.41, 0.34, 0.53))).toEqual([expect.stringContaining("The highlight over “broke RSA-1024, a 1024-Bit key” in page.png is off its words: it covers 4 lines of nothing above them (the words run from 0.5 to 0.54 down the picture, the highlight from 0.34 to 0.53).")]);
      expect(await notesOn(on(0.54, 0.65, 0.2, 0.53))).toEqual([]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  it("says when a sentence goes on to a line with no highlight, after what is off its words", async () => {
    const folder = mkdtempSync(join(tmpdir(), "scarlet-off-marks-"));
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=4000x300", "-frames:v", "1", join(folder, "page.png")]);
      vi.spyOn(still, "stillText").mockResolvedValue({ width: 4000, height: 300, lines: [line("to solve problems related to"), line("cryptography.", 0.55)] });
      const on = (left: number, right: number, top = 0.5) => ({ path: "/key/page.png", width: 4000, height: 300, box: [left, top, right, top + 0.04] as [number, number, number, number] });
      const signal = AbortSignal.timeout(20_000), notesOn = async (...marks: Parameters<typeof offMarkNotes>[1]) => (await offMarkNotes(folder, marks, signal, lineReader({} as Ctx, signal))).notes;
      const open = "The highlight over “to solve problems related to” in page.png stops with its line in the middle of a sentence, which goes on to a line with none: “cryptography.”. If the voice reads on, that line needs one too.";
      expect(await notesOn(on(0.1, 0.38))).toEqual([open]);
      expect(await notesOn(on(0.1, 0.38), on(0.1, 0.23, 0.55))).toEqual([]);
      // One still being swept on ends nowhere yet.
      expect(await notesOn({ ...on(0.1, 0.38), moving: true })).toEqual([]);
      expect(await notesOn(on(0.115, 0.38))).toEqual([expect.stringContaining("its left edge goes through “to”"), expect.stringContaining("goes on to a line with none")]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  it("gives the words under each timed mark with its seconds, whether or not it fits them", async () => {
    const folder = mkdtempSync(join(tmpdir(), "scarlet-off-marks-"));
    try {
      // Low enough to be read whole.
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=4000x300", "-frames:v", "1", join(folder, "page.png")]);
      vi.spyOn(still, "stillText").mockResolvedValue({ width: 4000, height: 300, lines: [LINE] });
      const on = (left: number, right: number, top = 0.5) => ({ path: "/key/page.png", width: 4000, height: 300, box: [left, top, right, top + 0.04] as [number, number, number, number] });
      const signal = AbortSignal.timeout(20_000), fits = on(0.158, 0.247), cuts = on(0.13, 0.345), still_ = on(0.1, 0.4), beside = on(0.6, 0.8);
      const { highlights } = await offMarkNotes(folder, [cuts, fits, still_, beside], signal, lineReader({} as Ctx, signal), mark => mark === still_ ? undefined : mark === cuts ? { from: 4.004, to: 5 } : { from: 1, to: 2.5 });
      expect(highlights).toEqual([{ picture: "page.png", text: "RSA-1024,", from: 1, to: 2.5 }, { picture: "page.png", text: "ke RSA-1024, a 1024-B", from: 4, to: 5 }]);
      expect((await offMarkNotes(folder, [fits], signal, lineReader({} as Ctx, signal))).highlights).toBeUndefined();
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });

  it("reads each picture once, round its marks, and gives the places as fractions of the whole of it", async () => {
    try {
      await runCapture(resolveFfmpeg(), ["-v", "error", "-f", "lavfi", "-i", "color=c=white:s=500x4000", "-frames:v", "1", join(folder, "page.png")]);
      const sizes: number[] = [];
      // The line runs from 2000 px down the page to 2040. The page is read from 40 px above its marks to 40 below.
      let from = 1960;
      vi.spyOn(still, "stillText").mockImplementation(async (_ctx, picture) => {
        const height = Buffer.from(picture).readUInt32BE(20);
        sizes.push(height);
        return { width: 500, height, lines: [{ ...LINE, box: [LINE.box[0], (2000 - from) / height, LINE.box[2], (2040 - from) / height] }] };
      });
      const on = (left: number, right: number, top = 0.5) => ({ path: "/key/page.png", width: 500, height: 4000, box: [left, top, right, top + 0.01] as [number, number, number, number] });
      const signal = AbortSignal.timeout(20_000), notesOn = (marks: Parameters<typeof offMarkNotes>[1]) => offMarkNotes(folder, marks, signal, lineReader({} as Ctx, signal));
      const { notes } = await notesOn([on(0.158, 0.345), on(0.158, 0.248), on(0.158, 0.345), on(0.158, 0.248, 0.52), { ...on(0.158, 0.345), path: "/key/gone.png" }]);
      expect(sizes).toEqual([200]);
      expect(notes).toEqual([expect.stringMatching(/^The highlight over “RSA-1024, a 1024-B” in page\.png is off its words: its right edge goes through “Bit” \(at 0\.3\d* the word is marked whole, at 0\.3\d* it is left out\)\./)]);
      from = 1944;
      const { notes: high } = await notesOn([on(0.158, 0.248, 0.496)]);
      expect(high).toEqual([expect.stringContaining("The highlight over “RSA-1024,” in page.png is off its words: it sits 0.4 of a line too high (the words run from 0.5 to 0.51 down the picture, the highlight from 0.496 to 0.506).")]);
      // Far apart on the page, two are read on their own, and one inside a stretch already read isn't read again.
      sizes.length = 0;
      const lines = lineReader({} as Ctx, signal);
      await lines(join(realpathSync(folder), "page.png"), { width: 500, height: 4000 }, 0.45, 0.55);
      await offMarkNotes(folder, [on(0.158, 0.248), on(0.158, 0.248, 0.9)], signal, lines);
      expect(sizes).toEqual([480, 120]);
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
});
