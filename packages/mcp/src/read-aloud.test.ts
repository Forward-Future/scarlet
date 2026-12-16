import { describe, expect, it } from "vitest";
import { round3 } from "./analysis.js";
import { placesOf, readAloud, type PictureLine } from "./read-aloud.js";

/** Lines of one column, a twentieth of the picture apart, each letter a hundredth of its width. */
const column = (...texts: string[]): PictureLine[] => texts.map((text, i) => ({ text, box: [0.1, round3(0.1 + i * 0.05), round3(0.1 + text.length * 0.01), round3(0.14 + i * 0.05)] }));
/** Words said one after another from `at`, half a second each. */
const said = (text: string, at = 0, each = 0.5) => text.split(" ").map((word, i) => ({ text: word, start: at + i * each, end: at + (i + 1) * each }));
const read = (words: ReturnType<typeof said>, lines: PictureLine[], aspect = 1) => readAloud(words, lines, aspect).map(r => [r.text, r.from, r.to]);

const page = column("Frontier labs have engaged with the", "government to disclose recent finds", "that affect some systems in use.");

describe("readAloud", () => {
  it("gives each line's box and the seconds it is read in", () => {
    const reads = readAloud(said("frontier labs have engaged with the government to disclose recent finds that affect some systems in use", 10), page, 1);
    expect(reads).toEqual([
      { line: 0, text: page[0]!.text, box: page[0]!.box, from: 10, to: 13 },
      { line: 1, text: page[1]!.text, box: page[1]!.box, from: 13, to: 15.5 },
      { line: 2, text: page[2]!.text, box: page[2]!.box, from: 15.5, to: 18.5 },
    ]);
  });

  it("gives a line twice when its sentence is begun again", () => {
    const words = [...said("frontier labs have engaged with the government to disclose", 0), ...said("government to disclose recent finds that affect some systems", 8)];
    expect(read(words, page)).toEqual([[page[0]!.text, 0, 3], ["government to disclose", 3, 4.5], [page[1]!.text, 8, 10.5], ["that affect some systems", 10.5, 12.5]]);
  });

  it("boxes only the words said of a line, by where its letters are", () => {
    // The letters of the first word stand twice as far apart as the rest.
    const text = "wide thin text runs here", at = [...text].map((_, i) => (i < 5 ? i * 2 : i + 5) / 30);
    const [only] = readAloud(said("thin text runs"), [{ text, at, box: [0.2, 0.5, 0.8, 0.55] }], 1);
    expect(only).toMatchObject({ text: "thin text runs", box: [round3(0.2 + 0.6 * 9 / 30), 0.5, round3(0.2 + 0.6 * 23.5 / 30), 0.55] });
  });

  it("takes a word misread or misheard, and what neither side matched, as read with its line", () => {
    const lines = column("Frontler labs have engaged with", "the US government in a joint plan");
    expect(read(said("frontier labs have engaged with thee us government in a joint plan"), lines)).toEqual([[lines[0]!.text, 0, 2.5], [lines[1]!.text, 2.5, 6]]);
  });

  it("follows a sentence down its own column, and along a row found in pieces", () => {
    const line = (text: string, x: number, y: number): PictureLine => ({ text, box: [x, y, x + text.length * 0.01, y + 0.02] });
    const columns = [line("The new algorithm is", 0.1, 0.1), line("Related reading today", 0.6, 0.1), line("much faster than before", 0.1, 0.125), line("and other stories here", 0.6, 0.125)];
    expect(read(said("the new algorithm is much faster than before"), columns, 16 / 9)).toEqual([["The new algorithm is", 0, 2], ["much faster than before", 2, 4]]);
    const pieces = [line("Joint statement from", 0.1, 0.1), line("Amazon and Google", 0.31, 0.101), line("on the transition", 0.1, 0.125)];
    expect(read(said("joint statement from amazon and google on the transition"), pieces, 16 / 9).map(r => r[0])).toEqual(pieces.map(p => p.text));
  });

  it("finds nothing in a comment, a few small words, or a page with no text", () => {
    expect(read(said("so what do I think about all of this well it is big"), page)).toEqual([]);
    expect(read(said("in use"), page)).toEqual([]);
    expect(read(said("frontier labs have engaged"), [])).toEqual([]);
    expect(read([], page)).toEqual([]);
  });

  it("leaves out the few words an aside shares with the lines around a reading", () => {
    const post = column("Introducing our most capable model yet. It is available", "today in the app and in the API for all paid users.",
      "It beats every other model on coding, math and reasoning", "and it costs a third of the price of the last one.");
    const third = said("it beats every other model on coding math and reasoning", 10, .3), whole = [[post[2]!.text, 10, 13]];
    // Said right after the line, after a breath, and before it.
    expect(read([...third, ...said("and I think it is a real thing", 13, .3)], post)).toEqual([[post[2]!.text, 10, 13], ["and", 13, 13.3]]);
    expect(read([...third, ...said("and I think it is a real thing", 13.4, .3)], post)).toEqual(whole);
    expect(read([...said("so for all of you users", 8, .3), ...third], post)).toEqual(whole);
    expect(read([...said("so what about the paid users", 7.6, .3), ...third], post)).toEqual(whole);
    // On the line itself: what follows a breath goes on with other words than the page's.
    expect(read([...said("it is available today in the app", 10, .3), ...said("so in the next few weeks we will see", 12.6, .3)], post)).toEqual([["it is available", 10, 10.9], ["today in the app", 10.9, 12.1]]);
    // A sentence that ends a word or two into the next line is read to its end, and one with a word misread in its last words too.
    expect(read(said("it is available today in the app", 10, .3), post)).toEqual([["it is available", 10, 10.9], ["today in the app", 10.9, 12.1]]);
    expect(read(said("introducing our most capable model yet it is available today", 10, .3), post)).toEqual([[post[0]!.text, 10, 12.7], ["today", 12.7, 13]]);
    expect(read(said("it beats every other model on coding maths and reasoning", 10, .3), post)).toEqual(whole);
  });

  it("keeps a passage read on after a comment as two readings", () => {
    const words = [...said("frontier labs have engaged with the", 0), ...said("which by the way is quite a big deal", 3), ...said("government to disclose recent finds", 8)];
    expect(read(words, page)).toEqual([[page[0]!.text, 0, 3], [page[1]!.text, 8, 10.5]]);
  });
});

describe("placesOf", () => {
  it("boxes words nobody reads from their first letter to their last, one box a line", () => {
    expect(placesOf("Recent finds, that affect", page, 1)).toEqual({ matches: [[[0.33, 0.15, 0.45, 0.19], [0.1, 0.2, 0.21, 0.24]]] });
    expect(placesOf(page[0]!.text, page, 1)).toEqual({ matches: [[page[0]!.box]] });
    expect(placesOf("labs that affect", page, 1)).toEqual({ matches: [] });
    expect(placesOf("…", page, 1)).toEqual({ matches: [] });
  });

  it("follows the letters, and finds words the reader ran together, parted or got a letter wrong in", () => {
    const text = "wide thin text", at = [...text].map((_, i) => (i < 5 ? i * 2 : i + 5) / 20);
    expect(placesOf("thin", [{ text, at, box: [0.2, 0.5, 0.8, 0.55] }], 1)).toEqual({ matches: [[[round3(0.2 + 0.6 * 9 / 20), 0.5, round3(0.2 + 0.6 * 13.5 / 20), 0.55]]] });
    expect(placesOf("1024-Bit RSA", column("Breaking 1024-BitRSA by 2028", "and 10 24 bit RSA"), 1)).toEqual({ matches: [[[0.19, 0.1, 0.3, 0.14]], [[0.14, 0.15, 0.27, 0.19]]] });
    expect(placesOf("Frontier labs", column("Frontler labs said", "a frontier"), 1)).toEqual({ matches: [[[0.1, 0.1, 0.23, 0.14]]], read: ["frontler labs"] });
    // Another word a letter off is told as what it is.
    expect(placesOf("$40 million", column("cost $40 billion"), 1).read).toEqual(["40 billion"]);
    // Written right somewhere, a word a letter off elsewhere is another word.
    expect(placesOf("disclosed", column("it was disclosed", "to disclose it"), 1)).toEqual({ matches: [[[0.17, 0.1, 0.26, 0.14]]] });
  });

  it("keeps a line's place on a page many screens tall, and tells three places of a word at most", () => {
    const tall = Array.from({ length: 5 }, (_, i): PictureLine => ({ text: "the central idea", box: [0.1, 0.41234 + i * 0.01, 0.3, 0.41434 + i * 0.01] }));
    expect(placesOf("central idea", tall, 0.1).matches.map(p => p[0]!.slice(1))).toEqual([[0.41234, 0.3, 0.41434], [0.42234, 0.3, 0.42434], [0.43234, 0.3, 0.43434]]);
    expect(readAloud(said("the central idea of it"), tall.slice(0, 1), 0.1)[0]!.box).toEqual([0.1, 0.41234, 0.3, 0.41434]);
  });
});
