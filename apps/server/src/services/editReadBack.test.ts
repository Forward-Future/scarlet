import { describe, expect, it } from "vitest";
import { compareReadBack, matchWords } from "./editReadBack.js";

/** Words read as text, a third of a second each from `at`, as either reading gives them. */
const said = (text: string, at = 0) => text.split(" ").map((t, i) => ({ text: t, start: at + i * .3, end: at + i * .3 + .25 }));

describe("reading the finished edit back", () => {
  it("lists a join that plays other words than the transcript says", () => {
    // The transcript put a burst of retakes 7 s late; the sign-off after the sponsor read played half a sentence.
    const expected = [...said("for you to also review it.", 0), ...said("lot we're gonna open math a lot of", 3)];
    const heard = [...said("for you to also review it,", 0), ...said("that we have today are going to need to be", 3)];
    expect(compareReadBack(expected, heard, 3, 6)).toMatchObject({ differs: true, missing: ["lot", "we're"], extra: ["that", "we", "have", "today"] });
  });

  it("passes how two transcriptions of one sound differ: spellings, figures, a word dropped at the edge", () => {
    expect(compareReadBack(said("people are so worried about it. And I'm gonna share my opinion"), said("people are so worried about it and I'm going to share my opinion"), 1.8, 4).differs).toBe(false);
    expect(compareReadBack(said("cryptography is solved. Here's Nadem Kobaysi."), said("cryptography is solved? Here's Natam Kobayese."), .9, 2).differs).toBe(false);
    expect(compareReadBack(said("behind it at sixty-five point seven. we don't have deep sweet"), said("behind it at 65.7 we don't have deep sui"), 2.1, 4).differs).toBe(false);
    expect(compareReadBack(said("can also be an incredible good. and one other thing is"), said("be an incredible good. And one of the thing is", .6), 1.8, 3).differs).toBe(false);
    // Whisper reading a short stretch alone can drop its first words: nothing else was heard in their place.
    expect(compareReadBack(said("Here's Charles Hawkinson who is a co-founder of"), said("who is a co-founder of", .9), .9, 3).differs).toBe(false);
  });

  it("matches the same words in two readings, a cut-off start with its word", () => {
    expect(matchWords(["we", "goi", "going", "to"], ["we", "going", "to"])).toMatchObject({ inA: new Set([0, 1, 3]), inB: new Set([0, 1, 2]) });
    // “we” is a word of its own, not the start of “were”.
    expect(matchWords(["were"], ["we"]).inA.size).toBe(0);
  });
});
