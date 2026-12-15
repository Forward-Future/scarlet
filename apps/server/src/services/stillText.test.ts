import { describe, expect, it } from "vitest";
import type { ScreenLine } from "../transcribe/screenTextModel.js";
import { joinPieces, smallWords, stillPieces, textTall } from "./stillText.js";

describe("stillPieces", () => {
  it("reads a screen's picture whole, no wider than a recording's is read", () => {
    expect(stillPieces(3840, 2160)).toEqual({ width: 1920, height: 1080, tall: 1080, tops: [0] });
    expect(stillPieces(800, 451)).toEqual({ width: 800, height: 452, tall: 452, tops: [0] });
  });
  it("reads a long page in pieces that share more than a line, down to its end", () => {
    const { width, height, tall, tops } = stillPieces(2160, 15_000);
    expect([width, height]).toEqual([1280, 8888]);
    expect(tops[0]).toBe(0);
    expect(tops.at(-1)! + tall).toBe(height);
    tops.slice(1).forEach((top, i) => expect(tops[i]! + tall - top).toBeGreaterThanOrEqual(160));
  });
});

describe("joinPieces", () => {
  const line = (text: string, box: ScreenLine["box"], confidence = 0.95): ScreenLine => ({ text, confidence, box, at: [...text].map((_, i) => (i + 0.5) / text.length) });

  it("gives each line once, in reading order, as fractions of the picture, from the piece that shows it whole", () => {
    const lines = joinPieces([
      { top: 0, lines: [line("The first line", [100, 20, 500, 60]), line("cut at the piece's foot", [100, 1060, 700, 1088])] },
      { top: 928, lines: [line("cut at the piece's foot", [100, 132, 700, 172]), line("The last line", [100, 200, 500, 240])] },
    ], 1000, 2000);
    expect(lines.map(l => [l.text, l.box])).toEqual([
      ["The first line", [0.1, 0.01, 0.5, 0.03]], ["cut at the piece's foot", [0.1, 0.53, 0.7, 0.55]], ["The last line", [0.1, 0.564, 0.5, 0.584]]]);
    expect(lines[0]!.at).toHaveLength("The first line".length);
  });
  it("leaves out icons and what the reader isn't sure of", () => {
    expect(joinPieces([{ top: 0, lines: [line("•••", [0, 0, 40, 20]), line("Q", [0, 40, 20, 60], 0.4)] }], 100, 100)).toEqual([]);
  });
});

describe("textTall", () => {
  const line = (text: string, tall: number) => ({ text, box: [0.1, 0.2, 0.9, 0.2 + tall] as [number, number, number, number] });

  it("is the height of the lines most of the letters are in, whatever a headline or a page's small print measures", () => {
    const page = [line("Immediate transition", 0.05), line("The advisory asks every vendor to move its systems now", 0.0214), line("and to list what it has not moved, by the end of the year", 0.0214), line("Home · About · Press", 0.012)];
    expect(textTall(page)).toBe(2.1);
  });
  it("says nothing of a name or a bare label", () => {
    expect(textTall([line("— 2026 —", 0.02), line("CEO", 0.03)])).toBeUndefined();
    expect(textTall([])).toBeUndefined();
  });
});

describe("smallWords", () => {
  const line = (text: string, tall: number) => ({ text, box: [0.1, 0.2, 0.4, 0.2 + tall] as [number, number, number, number] });
  const own = ["What “post-quantum” means", "Laptops, desktops & massive data centers", "Current lock holds", "RSA"];

  it("names the page's own words a phone can't show, smallest first, and leaves out the small print of a page it shows", () => {
    const frames = [
      [line("What \"post-quantum\" means", 0.05), line("Laptops, desktops &", 0.021), line("CURRENT LOCK HOLDS", 0.014), line("7:33 PM · Dec 2, 2026", 0.012)],
      [line("CURRENT LOCK HOLDS", 0.016), line("RSA", 0.03)],
    ];
    expect(smallWords(frames, own, 2.1)).toEqual([{ text: "CURRENT LOCK HOLDS", tall: 1.6 }, { text: "Laptops, desktops &", tall: 2.1 }]);
  });

  it("goes by the frame a line is tallest on, at the size the graphic has where it goes", () => {
    const frames = [[line("Current lock holds", 0.01)], [line("Current lock holds", 0.03)]];
    expect(smallWords(frames, own, 2.1)).toEqual([]);
    expect(smallWords(frames, own, 2.1, 0.6)).toEqual([{ text: "Current lock holds", tall: 1.8 }]);
  });
});
