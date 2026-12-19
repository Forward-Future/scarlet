import { expect, it } from "vitest";
import { ownWords, ownWordsEnd, withReplyQuote } from "./replyQuote.js";
import { skillCommands } from "./skillCommands.js";
import { styleGuideCommands, styleGuideMentions } from "./styleGuides.js";

it("finds commands and styles in the editor's own words, each where it stands in the message", () => {
  const asked = withReplyQuote("No, /own in @house", "Run /dialogue-pass?\r\n@promo suits it.\n\nOr /tighten-pauses-here");
  // Messages already saved have the quote in exactly these words.
  expect(asked).toBe("No, /own in @house\n\nFrom Scarlet’s reply\n> Run /dialogue-pass?\n> @promo suits it.\n> \n> Or /tighten-pauses-here");
  const message = `${asked}\n\nThen /last in @studio`;
  expect(skillCommands(message).map(c => message.slice(c.start, c.end))).toEqual(["/own", "/last"]);
  expect(styleGuideCommands(message).map(c => message.slice(c.start, c.end))).toEqual(["@house", "@studio"]);
  expect(styleGuideMentions(message)).toEqual(["house", "studio"]);
});

it("keeps every word of a message without a quote", () => {
  for (const text of ["", withReplyQuote("Use /own"), "> /own in @house", "From Scarlet’s reply I liked /own"]) expect(ownWords(text)).toBe(text);
});

it("ends the editor's words before a quote under them, and at the very end of any other message", () => {
  const quoted = withReplyQuote("Make it bigger. ", "They sit low.");
  expect(quoted.slice(0, ownWordsEnd(quoted))).toBe("Make it bigger.");
  for (const text of ["", "Make it bigger", "Make it bigger, \n", `${quoted}\n\nAnd bolder `]) expect(ownWordsEnd(text)).toBe(text.length);
});
