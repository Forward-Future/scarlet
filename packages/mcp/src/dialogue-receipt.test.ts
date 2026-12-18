import { describe, expect, it } from "vitest";
import { fitRepeatPage, receiptChanges, receiptEdit, receiptGate, receiptOnFrames, shortWords, thousandthsText } from "./dialogue-receipt.js";

describe("dialogue_apply_cuts receipt", () => {
  it("names each saved edit by its summary and range, without the model's reason or the summary twice", () => {
    const summary = "Cut false start ‘And at that time, they put out’ before ‘and at that time, they all said’";
    expect(receiptEdit({ label: summary, summary, range: { start: 33.70033333333333, end: 33.70033333333333 },
      reason: "Removes the abandoned start so the sentence opens on the completed line.", check: "Listen to the join" }))
      .toEqual({ summary, range: { start: 33.7, end: 33.7 }, check: "Listen to the join" });
    // An earlier edit with no summary is named by its label.
    expect(receiptEdit({ label: "Cut a pause", range: { start: 1.23456, end: 2 } })).toEqual({ label: "Cut a pause", range: { start: 1.235, end: 2 } });
    const [change] = receiptChanges([{ id: "chg_1", state: "approved", fromVersion: "a", toVersion: "b", description: "Cut 6 s across 2 cuts.", intent: "requested",
      timelineEdits: [{ label: summary, summary, range: { start: 1, end: 1 }, reason: "Why" }] }]);
    expect(change).toEqual({ id: "chg_1", state: "approved", fromVersion: "a", toVersion: "b", description: "Cut 6 s across 2 cuts.", intent: "requested",
      timelineEdits: [{ summary, range: { start: 1, end: 1 } }] });
  });

  it("gives a long removal named by indices by its first and last words, and Scarlet's reading of seconds whole", () => {
    const long = "And so the company meter, and so the company meter, which is an, so the company meter, so,";
    expect(shortWords(long)).toBe("And so the company meter, and … an, so the company meter, so,");
    expect(shortWords("and got got nearly unfettered at,")).toBe("and got got nearly unfettered at,");
    const gate = receiptGate({ unchangedCuts: 0, decisions: [{ cut: 0, words: long, outcome: "cut" }, { cut: 1, removes: long, plays: "… a ‖ b …" }] });
    expect(gate.decisions).toEqual([{ cut: 0, words: "And so the company meter, and … an, so the company meter, so,", outcome: "cut" }, { cut: 1, removes: long, plays: "… a ‖ b …" }]);
  });

  it("says why cuts moved onto whole frames on the first save only", () => {
    const onFrames = { cuts: 4, largestShift: 0.014, why: "Cuts are saved on whole frames at 29.97 fps." };
    expect(receiptOnFrames(onFrames, false)).toEqual(onFrames);
    expect(receiptOnFrames(onFrames, true)).toEqual({ cuts: 4, largestShift: 0.014 });
    expect(receiptOnFrames(undefined, true)).toBeUndefined();
  });
});

describe("results within resultChars", () => {
  it("gives a JSON part's seconds to the millisecond and leaves other text alone", () => {
    expect(thousandthsText('{"start":154.92130908417218,"index":3,"words":[[658.8800000000001,659.48,"hands-on,"]],"db":-45}'))
      .toBe('{"start":154.921,"index":3,"words":[[658.88,659.48,"hands-on,"]],"db":-45}');
    expect(thousandthsText("Open this WAV file at 1.23456 s")).toBe("Open this WAV file at 1.23456 s");
    expect(thousandthsText("{not json")).toBe("{not json");
  });

  it("pages the repeat check's lists together in fewer than 25 when they don't fit", () => {
    const pair = (i: number) => ({ id: `rep_${i}`, phrase: "and so the company meter which is a well regarded", first: { start: i, end: i + 1 }, second: { start: i + 2, end: i + 3 } });
    const result = { version: "v1", remaining: 40, repeats: Array.from({ length: 25 }, (_, i) => pair(i)), fragments: [{ id: "frag_1" }],
      silences: Array.from({ length: 3 }, (_, i) => ({ id: `sil_${i}` })), nextOffset: 25 };
    const page = fitRepeatPage(result, 25, 2000);
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(2000);
    expect(page.repeats!.length).toBeLessThan(25);
    expect(page.repeats).toEqual(result.repeats.slice(0, page.repeats!.length));
    // The next page starts after what this one shows; the lists not paged by offset stay whole.
    expect(page.nextOffset).toBe(25 + page.repeats!.length);
    expect(page.fragments).toEqual(result.fragments);
    expect(page.silences).toEqual(result.silences);
    expect(fitRepeatPage(result, 25, 100_000)).toBe(result);

    // Oversized readBack entries are paged by the same offset and nextOffset.
    const rb = Array.from({ length: 25 }, (_, i) => ({
      id: `rb_${i}`, at: i * 10, mediaId: "m1", out: i * 10, in: i * 10 + 2,
      heard: "for you to also review it ‖ that we have today are going to need to be rethought",
      expected: "for you to also review it ‖ lot we're gonna open math a lot of",
      missing: ["lot", "we're"], extra: ["that", "we", "have", "today"],
    }));
    const rbPage = fitRepeatPage({ version: "v1", remaining: 25, repeats: [], readBack: rb }, 0, 2000);
    expect(JSON.stringify(rbPage).length).toBeLessThanOrEqual(2000);
    expect(rbPage.readBack!.length).toBeGreaterThan(0);
    expect(rbPage.readBack!.length).toBeLessThan(25);
    expect(rbPage.nextOffset).toBe(rbPage.readBack!.length);
  });

  it.each([
    ["nearly the limit", { repeats: 8, shortPieces: 22, joins: 0 }, "", 2],
    ["just over the limit", { repeats: 8, shortPieces: 25, joins: 0 }, "", 2],
    ["far over it", { repeats: 30, shortPieces: 25, joins: 45 }, " and then the one after that, which is where the whole thing starts to make sense to anyone new", 12],
  ] as const)("pages every list when the ones given whole are %s by themselves, counts what it leaves out and brings it with the next offset", (_name, count, more, answers) => {
    const words = { before: `and that is how the whole thing fits together${more}`, after: `so let me show you the next part of it${more}` };
    const list = (kind: string, length: number) => Array.from({ length }, (_, i) => ({ id: `${kind}_${i}`, start: i * 10, end: i * 10 + 1.5, seconds: 1.5, mediaId: "m1", ...words }));
    const open = { repeats: list("rep", count.repeats), silences: list("sil", 25), shortPieces: list("short", count.shortPieces), joins: list("join", count.joins), openFlags: list("flag", 2) };
    const names = ["repeats", "silences", "shortPieces", "joins", "openFlags"] as const;
    // As the engine answers: the repeats and flags 25 from the offset, the others from the first each time.
    const read = (offset: number) => fitRepeatPage({ version: "v1", remaining: 80, repeats: open.repeats.slice(offset, offset + 25), ...(offset + 25 < open.repeats.length && { nextOffset: offset + 25 }),
      silences: open.silences, shortPieces: open.shortPieces, joins: open.joins, ...(offset < open.openFlags.length && { openFlags: open.openFlags.slice(offset, offset + 25) }) }, offset, 9_000);
    const seen = { repeats: new Set<string>(), silences: new Set<string>(), shortPieces: new Set<string>(), joins: new Set<string>(), openFlags: new Set<string>() };
    for (let offset: number | undefined = 0, pages = 1; offset !== undefined; pages++) {
      expect(pages).toBeLessThanOrEqual(answers);
      const page = read(offset) as ReturnType<typeof read> & { leftOut?: Record<string, number>; leftOutNext?: string };
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(9_000);
      expect(page.remaining).toBe(80);
      for (const name of names) {
        for (const item of page[name] ?? []) seen[name].add(item.id);
        // What this page had no room for is counted, list by list.
        const had = name === "repeats" || name === "openFlags" ? offset + 25 : Infinity;
        expect(seen[name].size + (page.leftOut?.[name] ?? 0), name).toBe(Math.min(open[name].length, had));
      }
      if (page.nextOffset !== undefined) {
        expect(page.nextOffset).toBeGreaterThan(offset);
        if (page.leftOut) expect(page.leftOutNext).toContain(`offset ${page.nextOffset}`);
      }
      offset = page.nextOffset;
    }
    for (const name of names) expect([...seen[name]]).toEqual(open[name].map(item => item.id));
  });

  it("goes on from the end of the engine's own page, even when more of another list fits", () => {
    const list = (kind: string, from: number, length: number) => Array.from({ length }, (_, i) => ({ id: `${kind}_${from + i}` }));
    const result = { version: "v1", repeats: list("rep", 30, 25), nextOffset: 55, joins: list("join", 0, 100) };
    const page = fitRepeatPage(result, 30, JSON.stringify({ ...result, repeats: result.repeats.slice(0, 1) }).length - 1);
    expect(page).toMatchObject({ repeats: result.repeats, nextOffset: 55, joins: list("join", 30, 25), leftOut: { joins: 45 } });
  });
});
