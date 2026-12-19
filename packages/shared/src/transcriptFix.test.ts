import { describe, expect, it } from "vitest";
import type { Transcript } from "@scarlet/timeline";
import { applyWordFix, applyWordFixes } from "./transcriptFix.js";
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

describe("applyWordFix with a spelling that has a form of its own", () => {
  const line = (text: string) => transcript(text.split(" ").map((w, i): [string, number, number] => [w, i, i + .9]));
  /** What the line reads after the fix, and that making the fix again changes nothing. */
  const fixed = (text: string, find: string, replace: string) => {
    const { transcript: out, places } = applyWordFix(line(text), { find, replace });
    const again = applyWordFix(out, { find, replace });
    expect(again.places, `${replace} again`).toEqual([]);
    expect(again.transcript).toBe(out);
    return [out.segments[0]!.text, places.length];
  };

  it("writes a name that starts with a small letter as given, wherever it stands", () => {
    expect(fixed("We wired it up in N8N and it ran.", "N8N", "n8n")).toEqual(["We wired it up in n8n and it ran.", 1]);
    expect(fixed("The new model from XAI is out.", "XAI", "xAI")).toEqual(["The new model from xAI is out.", 1]);
    expect(fixed("Serve it with VLLM on MacOS.", "VLLM", "vLLM")).toEqual(["Serve it with vLLM on MacOS.", 1]);
    expect(fixed("Serve it with vLLM on MacOS.", "MacOS", "macOS")).toEqual(["Serve it with vLLM on macOS.", 1]);
    expect(fixed("Iphone sales are up. My Iphone's fine.", "iphone", "iPhone")).toEqual(["iPhone sales are up. My iPhone's fine.", 2]);
    expect(fixed("Run it with Lama CPP on a laptop.", "Lama CPP", "llama.cpp")).toEqual(["Run it with llama.cpp on a laptop.", 1]);
  });

  it("takes a capital off, except where a sentence starts", () => {
    expect(fixed("The Internet is slow. Internet costs more.", "Internet", "internet")).toEqual(["The internet is slow. Internet costs more.", 1]);
    expect(fixed("We post on You Tube. You Tube pays.", "You Tube", "youtube")).toEqual(["We post on youtube. Youtube pays.", 2]);
    // Another word keeps the old one's capital, as a sentence's first word has to.
    expect(fixed("There app is live.", "there", "their")).toEqual(["Their app is live.", 1]);
    expect(fixed("Covid 19 came.", "covid 19", "covid-19")).toEqual(["Covid-19 came.", 1]);
  });

  it("writes a name's small words as given where another of its words was misheard", () => {
    expect(fixed("We asked Guido Van Rossem about it.", "Guido Van Rossem", "Guido van Rossum")).toEqual(["We asked Guido van Rossum about it.", 1]);
    expect(fixed("We asked Guido Fan Rossem.", "Guido Fan Rossem", "Guido van Rossum")).toEqual(["We asked Guido van Rossum.", 1]);
    expect(fixed("Charles De Gaul flew in. De Gaul left.", "De Gaul", "de Gaulle")).toEqual(["Charles de Gaulle flew in. De Gaulle left.", 2]);
    // A fix typed in small letters throughout says nothing about capitals.
    expect(fixed("We asked Guido Van Rossem.", "guido van rossem", "guido van rossum")).toEqual(["We asked Guido Van Rossum.", 1]);
  });

  it("writes the marks a spelling brings only once", () => {
    expect(fixed("We ship across the US. And in the US, too.", "US", "U.S.")).toEqual(["We ship across the U.S. And in the U.S., too.", 2]);
    expect(fixed("Is it in the US? The US's best.", "US", "U.S.")).toEqual(["Is it in the U.S.? The U.S.'s best.", 2]);
    expect(fixed("It opens at 8 AM. Then we film.", "AM", "a.m.")).toEqual(["It opens at 8 a.m. Then we film.", 1]);
    expect(fixed("I left C for C++, then C+ and C++.", "C", "C++")).toEqual(["I left C++ for C++, then C++ and C++.", 2]);
    expect(fixed("Try NET or .NET (.NET Core).", "NET", ".NET")).toEqual(["Try .NET or .NET (.NET Core).", 1]);
    expect(fixed("I like Yahoo and Yahoo! too.", "Yahoo", "Yahoo!")).toEqual(["I like Yahoo! and Yahoo! too.", 1]);
    expect(fixed("In Washington DC. In Washington, D.C. too.", "Washington DC", "Washington, D.C.")).toEqual(["In Washington, D.C. In Washington, D.C. too.", 1]);
    expect(fixed("McDonald is open. McDonald's closed, McDonald\u2019s, not.", "McDonald", "McDonald's"))
      .toEqual(["McDonald's is open. McDonald's closed, McDonald's, not.", 2]);
    expect(fixed("McDonald grew. McDonald's Corporation closed.", "McDonald", "McDonald's Corporation"))
      .toEqual(["McDonald's Corporation grew. McDonald's Corporation closed.", 1]);
  });

  it("applies saved fixes over a transcript that has them already", () => {
    const fixes = [{ find: "US", replace: "U.S." }, { find: "N8N", replace: "n8n" }, { find: "C", replace: "C++" }];
    const out = applyWordFixes(line("N8N is C from the US."), fixes);
    expect(out.segments[0]!.text).toBe("n8n is C++ from the U.S.");
    expect(applyWordFixes(out, fixes)).toEqual(out);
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

describe("applyWordFix across a dash the transcript holds as a word of its own", () => {
  const line = (text: string) => transcript(text.split(" ").map((w, i): [string, number, number] => [w, i, i + .9]));

  it("joins the words either side of it, and the dash goes with them", () => {
    const { transcript: out, places, wordsAdded } = applyWordFix(line("the new Open — AI model"), { find: "Open AI", replace: "OpenAI" });
    expect(flattenWords(out).map(w => [w.text, w.start, w.end])).toEqual([["the", 0, .9], ["new", 1, 1.9], ["OpenAI", 2, 4.9], ["model", 5, 5.9]]);
    expect(out.segments[0]!.text).toBe("the new OpenAI model");
    expect(places).toEqual([{ index: 2, start: 2, end: 4.9, before: "Open — AI", after: "OpenAI" }]);
    expect(wordsAdded).toBe(-2);
  });

  it("keeps each word's time, and the dash, where the fix has a word for each", () => {
    const { transcript: out, places, wordsAdded } = applyWordFix(line("ask new — ra, — then go"), { find: "new ra", replace: "New Ra" });
    expect(flattenWords(out).map(w => [w.text, w.start])).toEqual([["ask", 0], ["New", 1], ["—", 2], ["Ra,", 3], ["—", 4], ["then", 5], ["go", 6]]);
    expect(places).toEqual([{ index: 1, start: 1, end: 3.9, before: "new — ra,", after: "New — Ra," }]);
    expect(wordsAdded).toBe(0);
  });

  it("leaves alone a place that already reads the whole fix across it", () => {
    const said = line("ask Claude — Code and Claude");
    const { transcript: out, places } = applyWordFix(said, { find: "Claude", replace: "Claude Code" });
    expect(out.segments[0]!.text).toBe("ask Claude — Code and Claude Code");
    expect(places.map(p => p.index)).toEqual([5]);
  });

  it("still starts a sentence after a mark standing alone, and never reads a phrase across a line without word times", () => {
    // French is written with a space before its question mark, and Whisper saves the mark as a word.
    expect(applyWordFix(line("Et toi ? Internet marche. Un Internet lent."), { find: "Internet", replace: "internet" }).transcript.segments[0]!.text)
      .toBe("Et toi ? Internet marche. Un internet lent.");
    const said: Transcript = { id: "t", mediaId: "m", segments: [
      { id: "s0", start: 0, end: 1, text: "new", words: [{ text: "new", start: 0, end: 1 }] },
      { id: "s1", start: 1, end: 2, text: "one or", words: [] },
      { id: "s2", start: 2, end: 3, text: "ra", words: [{ text: "ra", start: 2, end: 3 }] },
    ] };
    expect(applyWordFix(said, { find: "new ra", replace: "Neura" }).transcript).toBe(said);
  });
});

describe("applyWordFix in a script whose vowels and tones are marks", () => {
  const line = (text: string) => transcript(text.split(" ").map((w, i): [string, number, number] => [w, i, i + .9]));
  const fixed = (text: string, find: string, replace: string) => applyWordFix(line(text), { find, replace }).transcript.segments[0]!.text;

  it("takes the marks after a word's last letter as part of the word", () => {
    // Hindi: "of" in its two forms. The vowel sign of the word that was there stayed on the one put in its place.
    expect(fixed("राम की किताब, सीता की।", "की", "के")).toBe("राम के किताब, सीता के।");
    // Thai: the tone mark belongs to the letter before it.
    expect(fixed("ไป ที่ บ้าน", "ที่", "ที")).toBe("ไป ที บ้าน");
    // An accent written as a letter and a mark.
    expect(fixed("one cafe\u0301, please", "cafe\u0301", "café")).toBe("one café, please");
  });

  it("leaves another word alone that only starts with the letters asked for", () => {
    // कमी (a lack) is not कम (less), and ไก่ (a chicken) is not ไก (a trigger).
    expect(fixed("कम लोग, पानी की कमी", "कम", "थोड़े")).toBe("थोड़े लोग, पानी की कमी");
    expect(fixed("ไก่ และ ไก", "ไก", "ไกปืน")).toBe("ไก่ และ ไกปืน");
  });

  it("still takes a picture after a word as a mark, not as part of it", () => {
    expect(fixed("I love scarlett❤️ so", "scarlett", "Scarlet")).toBe("I love Scarlet❤️ so");
  });
});
