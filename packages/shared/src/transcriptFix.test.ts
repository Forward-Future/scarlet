import { describe, expect, it } from "vitest";
import type { Transcript } from "@scarlet/timeline";
import { applyWordFix, applyWordFixes, wordsAddedAfter } from "./transcriptFix.js";
import { flattenWords } from "./transcriptSearch.js";

function transcript(...lines: Array<Array<[string, number, number]>>): Transcript {
  return { id: "t", mediaId: "m", segments: lines.map((words, i) => ({ id: `s${i}`, start: words[0]![1], end: words.at(-1)![2],
    text: words.map(w => w[0]).join(" "), words: words.map(([text, start, end]) => ({ text, start, end, speaker: "A" })) })) };
}
const texts = (t: Transcript) => flattenWords(t).map(w => w.text);

describe("applyWordFix", () => {
  const t = transcript(
    [["Welcome", 0, .4], ["to", .4, .5], ["Scarlett.", .5, 1]],
    [["Scarlett's", 2, 2.6], ["editor", 2.6, 3], ["is", 3, 3.1], ["scarlett,", 3.1, 3.5], ["new", 4, 4.2], ["ra", 4.2, 4.5]],
  );

  it("replaces every place with its times, punctuation, possessive and sentence case", () => {
    const { transcript: out, places, wordsAdded } = applyWordFix(t, { find: "scarlett", replace: "scarlet" });
    expect(texts(out)).toEqual(["Welcome", "to", "Scarlet.", "Scarlet's", "editor", "is", "scarlet,", "new", "ra"]);
    expect(places.map(p => [p.index, p.start, p.end, p.before, p.after])).toEqual([
      [2, .5, 1, "Scarlett.", "Scarlet."], [3, 2, 2.6, "Scarlett's", "Scarlet's"], [6, 3.1, 3.5, "scarlett,", "scarlet,"]]);
    expect(wordsAdded).toBe(0);
    expect(flattenWords(out).map(w => [w.start, w.end])).toEqual(flattenWords(t).map(w => [w.start, w.end]));
    expect(out.segments[0]!.text).toBe("Welcome to Scarlet.");
    expect(flattenWords(out)[2]!.speaker).toBe("A");
  });

  it("joins a phrase into fewer words over the same stretch", () => {
    const { transcript: out, places, wordsAdded } = applyWordFix(t, { find: "new ra", replace: "Neura" });
    expect(texts(out).slice(-2)).toEqual(["scarlett,", "Neura"]);
    expect(flattenWords(out).at(-1)).toMatchObject({ start: 4, end: 4.5 });
    expect(places).toEqual([{ index: 7, start: 4, end: 4.5, before: "new ra", after: "Neura" }]);
    expect(wordsAdded).toBe(-1);
  });

  it("matches a find that has its own 's, and keeps the 's only after the last word", () => {
    const said = transcript([["Scarlett's", 0, .6], ["editor", .6, 1], ["says", 1, 1.3], ["it's", 1.3, 1.6], ["new", 1.6, 1.9],
      ["ra,", 1.9, 2.2], ["and", 2.2, 2.5], ["that's", 2.5, 2.9], ["fine.", 2.9, 3.4]]);
    const fixed = (find: string, replace: string) => applyWordFix(said, { find, replace }).places.map(p => [p.before, p.after]);
    expect(fixed("Scarlett's", "Scarlet's")).toEqual([["Scarlett's", "Scarlet's"]]);
    expect(fixed("Scarlett", "Scarlet")).toEqual([["Scarlett's", "Scarlet's"]]);
    expect(fixed("it's", "its")).toEqual([["it's", "its"]]);
    expect(fixed("it's", "it is")).toEqual([["it's", "it is"]]);
    expect(fixed("it's new", "its new")).toEqual([["it's new", "its new"]]);
    expect(fixed("it's new ra", "it's Neura")).toEqual([["it's new ra,", "it's Neura,"]]);
    expect(fixed("that fine", "this fine")).toEqual([]);
  });

  it("keeps to a range, and leaves words that already read the fix", () => {
    expect(applyWordFix(t, { find: "Scarlett", replace: "Scarlet", from: 1.5, to: 3 }).places.map(p => p.index)).toEqual([3]);
    expect(applyWordFix(t, { find: "welcome", replace: "Welcome" }).places).toEqual([]);
    expect(applyWordFix(t, { find: "missing", replace: "x" }).transcript).toBe(t);
  });

  it("applies saved fixes in order to a transcription made again", () => {
    const fixes = [{ find: "scarlett", replace: "Scarlet" }, { find: "new ra", replace: "Neura" }];
    const out = applyWordFixes(t, fixes);
    expect(texts(out)).toEqual(["Welcome", "to", "Scarlet.", "Scarlet's", "editor", "is", "Scarlet,", "Neura"]);
    expect(out.wordFixes).toEqual(fixes);
    expect(applyWordFixes(t, undefined)).toBe(t);
  });
});

describe("applyWordFix where the transcript already reads the fix", () => {
  it("leaves a place alone that already says the longer replacement, so the fix doesn't double a word", () => {
    const said = transcript([["Claude", 0, .5], ["Code", .5, 1], ["and", 1, 1.2], ["Claude", 1.2, 2], ["code.", 2, 2.5], ["Claude", 3, 3.5]]);
    const { transcript: out, places, wordsAdded } = applyWordFix(said, { find: "Claude", replace: "Claude Code" });
    // The one that says it in lower case reads the fix's case, word for word, as any other place would.
    expect(texts(out)).toEqual(["Claude", "Code", "and", "Claude", "Code.", "Claude", "Code"]);
    expect(places.map(p => [p.index, p.before, p.after])).toEqual([[3, "Claude code.", "Claude Code."], [5, "Claude", "Claude Code"]]);
    expect(wordsAdded).toBe(1);
    // The same fix made again changes nothing, and so does one whose find ends the replacement.
    expect(applyWordFix(out, { find: "Claude", replace: "Claude Code" }).places).toEqual([]);
    expect(applyWordFix(out, { find: "code", replace: "Claude Code" }).places).toEqual([]);
  });
});

describe("applyWordFix writing in words that were said and never transcribed", () => {
  // "by noon. [So here is the] So here is the blue door": the false start is missing, its time taken by the words before it.
  const said = transcript([["by", 10, 10.4], ["noon.", 10.4, 13.1], ["So", 13.5, 13.7], ["here", 13.7, 13.9], ["is", 13.9, 14], ["the", 14, 14.1], ["blue", 14.1, 14.5]]);
  // The same words placed on the sound: those before the missing ones end where they were said to end.
  const placed = transcript([["by", 10, 10.4], ["noon.", 10.4, 10.9], ["So", 13.5, 13.7], ["here", 13.7, 13.9], ["is", 13.9, 14], ["the", 14, 14.1], ["blue", 14.1, 14.5]]);
  const fix = { find: "by noon", replace: "by noon. So here is the" };
  const timed = (t: Transcript) => flattenWords(t).map(w => [w.text, w.start, w.end]);

  it("leaves the place alone without addedAt, and says which words read the fix already", () => {
    for (const range of [{}, { from: 9, to: 13.2 }]) {
      const { transcript: out, places, already, wordsAdded } = applyWordFix(said, { ...fix, ...range });
      expect(out).toBe(said);
      expect([places, wordsAdded]).toEqual([[], 0]);
      expect(already).toEqual([{ index: 0, start: 10, end: 14.1, text: "by noon. So here is the" }]);
    }
    expect(applyWordFix(said, { find: "missing", replace: "x" }).already).toEqual([]);
  });

  it("starts them where addedAt says, in time the words found had taken over", () => {
    const { transcript: out, places, wordsAdded } = applyWordFix(said, { ...fix, addedAt: 11 });
    const words = flattenWords(out);
    expect(words.map(w => w.text)).toEqual(["by", "noon.", "So", "here", "is", "the.", "So", "here", "is", "the", "blue"]);
    expect(places.map(p => [p.index, p.start, p.end])).toEqual([[0, 10, 13.1]]);
    expect(wordsAdded).toBe(4);
    expect(timed(out).slice(0, 2)).toEqual([["by", 10, 10.4], ["noon.", 10.4, 11]]);
    expect([words[2]!.start, words[5]!.end]).toEqual([11, 13.1]);
    expect(words.slice(2, 6).every((w, i) => w.end > w.start && w.start === words[i + 1]!.end)).toBe(true);
    // The words said the second time keep their own times.
    expect(timed(out).slice(6)).toEqual(timed(said).slice(2));
    // Where a word found starts after it, those found share the time before it.
    const late = transcript([["by", 10, 12], ["noon.", 12, 13.1], ["So", 13.5, 13.7]]);
    expect(timed(applyWordFix(late, { find: "by noon", replace: "by noon. So", addedAt: 11 }).transcript)).toEqual([["by", 10, 10.286], ["noon.", 10.286, 11], ["So.", 11, 13.1], ["So", 13.5, 13.7]]);
  });

  it("gives them a time of their own in the gap after the words found", () => {
    const { transcript: out, places } = applyWordFix(placed, { ...fix, addedAt: 11.3 });
    const words = flattenWords(out);
    expect(words.map(w => w.text)).toEqual(["by", "noon.", "So", "here", "is", "the.", "So", "here", "is", "the", "blue"]);
    expect(timed(out).slice(0, 2)).toEqual(timed(placed).slice(0, 2));
    expect([words[2]!.start, words[5]!.end]).toEqual([11.3, 13.3]);
    expect(places.map(p => [p.start, p.end])).toEqual([[10, 13.3]]);
    // They end by `to` and by the next word, and a few of them before the gap does.
    expect(flattenWords(applyWordFix(placed, { ...fix, to: 13, addedAt: 11.3 }).transcript)[5]!.end).toBe(13);
    expect(timed(applyWordFix(placed, { find: "noon", replace: "noon. So", addedAt: 11.3 }).transcript)[2]).toEqual(["So.", 11.3, 11.8]);
    const close = transcript([["go", 0, .4], ["back", .4, .8], ["again", 1.2, 1.6]]);
    expect(timed(applyWordFix(close, { find: "back", replace: "back so", addedAt: .9 }).transcript)).toEqual([["go", 0, .4], ["back", .4, .8], ["so", .9, 1.2], ["again", 1.2, 1.6]]);
    // A line that ended with the words found reaches the ones added.
    const lines = { ...close, segments: [{ ...close.segments[0]!, end: .8, words: close.segments[0]!.words.slice(0, 2) }, { ...close.segments[0]!, start: 1.2, end: 1.6, words: close.segments[0]!.words.slice(2) }] };
    expect(applyWordFix(lines, { find: "back", replace: "back so", addedAt: .9 }).transcript.segments.map(s => [s.start, s.end])).toEqual([[0, 1.2], [1.2, 1.6]]);
  });

  it("doesn't squeeze them into the end of the last word found when addedAt falls just before it", () => {
    const words = flattenWords(applyWordFix(placed, { ...fix, addedAt: 10.88 }).transcript);
    expect([words[1]!.end, words[2]!.start, words[5]!.end]).toEqual([10.88, 10.88, 12.88]);
  });

  it("changes only the place that holds addedAt, and lists the others", () => {
    const twice = transcript([["by", 2, 2.4], ["noon", 2.4, 3], ["we", 3, 3.2]], [...placed.segments[0]!.words.map((w): [string, number, number] => [w.text, w.start, w.end])]);
    const one = applyWordFix(twice, { ...fix, addedAt: 11.3 });
    expect(one.places.map(p => p.index)).toEqual([3]);
    expect(one.apart).toEqual([{ index: 0, start: 2, end: 3, text: "by noon" }]);
    expect(texts(one.transcript).slice(0, 3)).toEqual(["by", "noon", "we"]);
    // In none of them, nothing is written anywhere.
    const none = applyWordFix(twice, { ...fix, addedAt: 14.3 });
    expect(none.transcript).toBe(twice);
    expect(none.apart.map(p => [p.index, p.start, p.end])).toEqual([[0, 2, 3], [3, 10, 10.9]]);
  });

  it("says which word is laid over the missing ones where they have no room of their own", () => {
    // "back [so we] again": the transcript has "again" from the moment the missing ones start, or a hair after it.
    for (const start of [.8, .9, .93]) {
      const laid = transcript([["go", 0, .4], ["back", .4, .8], ["again", start, 1.9], ["there", 1.9, 2.3]]);
      const { transcript: out, places, apart } = applyWordFix(laid, { find: "back", replace: "back so we", addedAt: .9 });
      expect([out, places]).toEqual([laid, []]);
      expect(apart).toEqual([{ index: 1, start: .4, end: .8, text: "back", over: { text: "again", start, end: 1.9 } }]);
    }
    // Past that word they were said elsewhere.
    const elsewhere = applyWordFix(transcript([["go", 0, .4], ["back", .4, .8], ["again", .8, 1.9], ["there", 1.9, 2.3]]), { find: "back", replace: "back so we", addedAt: 2 });
    expect(elsewhere.apart).toEqual([{ index: 1, start: .4, end: .8, text: "back" }]);
  });

  it("writes them in once, made again or on a transcription that heard them", () => {
    for (const saved of [{ ...fix, addedAt: 11.3 }, { ...fix, from: 11.3, to: 11.4, addedAt: 11.3 }]) {
      const once = applyWordFix(placed, saved);
      expect(once.places).toHaveLength(1);
      const again = applyWordFix(once.transcript, saved);
      expect([again.places, again.already.map(p => p.index)]).toEqual([[], [0]]);
    }
    for (const at of [11.1, 11.5]) {
      const heard = transcript([["by", 10, 10.4], ["noon.", 10.4, 10.9], ["So", at, 11.7], ["here", 11.7, 12], ["is", 12, 12.2], ["the", 12.2, 12.5], ["So", 13.5, 13.7], ["here", 13.7, 13.9]]);
      expect(applyWordFixes(heard, [{ ...fix, addedAt: 11.3 }]).segments).toEqual(heard.segments);
      expect(applyWordFix(heard, { ...fix, addedAt: 11.3 }).already.map(p => p.index)).toEqual([0]);
    }
  });

  it("knows a transcription that heard them since by how often they are said, however far off it places them", () => {
    // Said once more after the place when the fix was made. Heard since, half a second later than the fix says, they are said twice.
    expect(applyWordFix(placed, { ...fix, addedAt: 11.3 }).again).toBe(1);
    const saved = { ...fix, addedAt: 11.3, again: 1 };
    const heard = transcript([["by", 10, 10.4], ["noon.", 10.4, 10.9], ["So", 11.9, 12], ["here", 12, 12.2], ["is", 12.2, 12.4], ["the", 12.4, 12.7], ["So", 13.5, 13.7], ["here", 13.7, 13.9], ["is", 13.9, 14], ["the", 14, 14.2], ["blue", 14.2, 14.5]]);
    expect(texts(applyWordFixes(heard, [saved]))).toEqual(texts(heard));
    // Still said once, as without them: they are written in again.
    expect(texts(applyWordFixes(placed, [saved]))).toEqual(["by", "noon.", "So", "here", "is", "the.", "So", "here", "is", "the", "blue"]);
    // Nothing said them again when this one was made, so once is heard since.
    const close = transcript([["go", 0, .4], ["back", .4, .8], ["again", 1.5, 1.9]]), so = { find: "back", replace: "back so", addedAt: .9 };
    expect(applyWordFix(close, so).again).toBe(0);
    const late = transcript([["go", 0, .4], ["back", .4, .8], ["so", 1.2, 1.4], ["again", 1.5, 1.9]]);
    expect(texts(applyWordFixes(late, [{ ...so, again: 0 }]))).toEqual(["go", "back", "so", "again"]);
    // The same words elsewhere are another place's.
    const twice = transcript([["back", .4, .8], ["So", 1.2, 1.4], ["go", 5, 5.4], ["back", 5.4, 5.8], ["again", 6.5, 6.9]]);
    expect(texts(applyWordFixes(twice, [{ ...so, addedAt: 5.9, again: 0 }]))).toEqual(["back", "So", "go", "back", "so", "again"]);
  });

  it("reads a dash or dots standing alone in the fix as no word of it", () => {
    for (const mark of ["—", "…", "...", "-"]) {
      const dash = { find: "by noon", replace: `by noon ${mark} so here is the` };
      expect(wordsAddedAfter(dash)).toBe(4);
      // Sent twice, with a second to start at or without one, it is written in once.
      for (const [t, sent] of [[placed, { ...dash, addedAt: 11.3 }], [transcript([["by", 10, 10.4], ["noon", 10.4, 10.9], ["we", 13.5, 13.7]]), dash]] as const) {
        const once = applyWordFix(t, sent);
        expect(texts(once.transcript).slice(0, 6).map(w => w.replace(/\.$/, ""))).toEqual(["by", `noon ${mark}`.replace(/\.$/, ""), "so", "here", "is", "the"]);
        expect(once.wordsAdded).toBe(4);
        const twice = applyWordFix(once.transcript, sent);
        expect([twice.places, twice.already.map(p => p.index)]).toEqual([[], [0]]);
      }
      // On a transcription that heard them since, soon after or late, every word keeps a length and none is said twice.
      for (const at of [10.95, 11.1, 11.3, 11.5]) {
        const heard = transcript([["by", 10, 10.4], ["noon.", 10.4, 10.9], ["So", at, at + .05], ["here", at + .05, at + .1], ["is", at + .1, at + .15], ["the", at + .15, at + .3],
          ["So", 13.5, 13.7], ["here", 13.7, 13.9], ["is", 13.9, 14], ["the", 14, 14.1], ["blue", 14.1, 14.5]]);
        const words = flattenWords(applyWordFixes(heard, [{ ...dash, addedAt: 11.3, again: 1 }]));
        expect(words).toHaveLength(11);
        expect(words.every(w => w.end > w.start)).toBe(true);
      }
    }
    // One at the start goes with the word after it. Alone, it can take a word's place.
    expect(texts(applyWordFix(placed, { find: "blue", replace: "— blue" }).transcript).at(-1)).toBe("— blue");
    expect(texts(applyWordFix(placed, { find: "blue", replace: "…" }).transcript).at(-1)).toBe("…");
    // A sign is said, and keeps the time of the word it stands for.
    const talk = transcript([["Q", 0, .3], ["and", .3, .5], ["A", .5, .9], ["time", .9, 1.3]]), sign = { find: "Q and A", replace: "Q & A" };
    const signed = applyWordFix(talk, sign).transcript;
    expect(timed(signed)).toEqual([["Q", 0, .3], ["&", .3, .5], ["A", .5, .9], ["time", .9, 1.3]]);
    const longer = applyWordFix(talk, { find: "time", replace: "time & place" }).transcript;
    expect(texts(applyWordFix(longer, { find: "time", replace: "time & place" }).transcript)).toEqual(["Q", "and", "A", "time", "&", "place"]);
  });

  it("counts the words a fix adds only where it starts with the ones it finds", () => {
    expect(wordsAddedAfter(fix)).toBe(4);
    expect(wordsAddedAfter({ find: "by noon", replace: "is by noon" })).toBe(0);
    expect(wordsAddedAfter({ find: "by noon", replace: "By noon." })).toBe(0);
    expect(applyWordFix(said, { find: "by noon", replace: "is by noon", addedAt: 11 }).transcript).toEqual(applyWordFix(said, { find: "by noon", replace: "is by noon" }).transcript);
  });
});

describe("applyWordFix limited to a stretch", () => {
  it("doesn't double a word that starts where the stretch ends", () => {
    const said = transcript([["Lantern", 12, 12.5], ["Studio", 12.5, 13]]);
    expect(applyWordFix(said, { find: "Lantern", replace: "Lantern Studio", to: 12.5 }).transcript).toBe(said);
  });
});

describe("applyWordFix where the fix brings its own punctuation", () => {
  const said = transcript([["“Harbor", 0, .4], ["5.5", .4, .8], ["at", .8, 1], ["30.", 1, 1.5], ["Larch", 2, 2.4], ["4.7.", 2.4, 3], ["Yeah.", 3, 3.4], ["Ann's,", 4, 4.5]]);
  const fixed = (find: string, replace: string, t = said) => applyWordFix(t, { find, replace }).places.map(p => p.after);

  it("puts it in place of the word's own, never beside it", () => {
    expect(fixed("at 30", "at 31.")).toEqual(["at 31."]);
    expect(fixed("at 30", "at 30!")).toEqual(["at 30!"]);
    expect(fixed("Larch 4.7. Yeah.", "Larch 4.7.")).toEqual(["Larch 4.7."]);
    expect(fixed("at 30.", "at 30. Then")).toEqual(["at 30. Then."]);
    expect(fixed("Harbor 5.5", "“Harbor 5.5,")).toEqual(["“Harbor 5.5,"]);
    expect(fixed("Ann", "Anne.")).toEqual(["Anne's."]);
    // With none of its own, the word's stays, as before.
    expect(fixed("at 30", "at 31")).toEqual(["at 31."]);
    expect(fixed("Harbor", "Haven")).toEqual(["“Haven"]);
    expect(fixed("Ann", "Anne")).toEqual(["Anne's,"]);
  });

  it("keeps the sentence's own mark after the dot of initials", () => {
    const initials = transcript([["the", 0, .2], ["US?", .2, .6], ["the", 1, 1.2], ["US,", 1.2, 1.6], ["the", 2, 2.2], ["US.", 2.2, 2.6], ["the", 3, 3.2], ["US's", 3.2, 3.6], ["the", 4, 4.2], ["“US.”", 4.2, 4.6]]);
    expect(fixed("US", "U.S.", initials)).toEqual(["U.S.?", "U.S.,", "U.S.", "U.S.'s", "“U.S.”"]);
    // A dot after a figure or a site's name ends the sentence, in place of what did.
    expect(fixed("US", "4.7.", initials).slice(0, 2)).toEqual(["4.7.", "4.7."]);
    expect(fixed("US", "Site.com.", initials).slice(0, 2)).toEqual(["Site.com.", "Site.com."]);
  });

  it("reads a sign as part of the word, not as its punctuation", () => {
    const signs = transcript([["30", 0, .4], ["percent.", .4, .9], ["C", 1, 1.2], ["plus", 1.2, 1.4], ["plus.", 1.4, 1.8], ["Nova", 2, 2.4], ["plus's", 2.4, 2.8],
      ["“20", 3, 3.4], ["dollars", 3.4, 3.8], ["45%.", 4, 4.5]]);
    expect(fixed("30 percent", "30%", signs)).toEqual(["30%."]);
    expect(fixed("C plus plus", "C++", signs)).toEqual(["C++."]);
    expect(fixed("Nova plus", "Nova+", signs)).toEqual(["Nova+'s"]);
    expect(fixed("20 dollars", "$20", signs)).toEqual(["“$20"]);
    expect([fixed("45", "46", signs), fixed("45", "46%", signs), fixed("45", "46!", signs)]).toEqual([["46%."], ["46%."], ["46%!"]]);
  });
});

describe("applyWordFix across two lines", () => {
  it("keeps each word of a same-length fix in its own line, with that line's speaker", () => {
    const said: Transcript = { id: "t", mediaId: "m", segments: [
      { id: "s0", start: 0, end: 1, speaker: "A", text: "is new", words: [{ text: "is", start: 0, end: .5 }, { text: "new", start: .5, end: 1 }] },
      { id: "s1", start: 1, end: 2, speaker: "B", text: "ra today", words: [{ text: "ra", start: 1, end: 1.5 }, { text: "today", start: 1.5, end: 2 }] },
    ] };
    const out = applyWordFix(said, { find: "new ra", replace: "New Ra" }).transcript;
    expect(out.segments.map(s => s.text)).toEqual(["is New", "Ra today"]);
    expect(flattenWords(out).map(w => [w.text, w.speaker])).toEqual([["is", "A"], ["New", "A"], ["Ra", "B"], ["today", "B"]]);
  });
});
