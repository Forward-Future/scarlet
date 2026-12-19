import { expect, it } from "vitest";
import { keepEndings, mergeText, takeChanges, textChanges } from "./mergeText.js";

const lines = (...l: string[]) => l.join("\n");
const windows = (text: string) => text.replace(/\n/g, "\r\n");
const base = lines("# Style", "", "Cut tight.", "", "Use blue.", "");

it("keeps both edits when they change different lines", () => {
  const a = base.replace("Cut tight.", "Cut loose."), b = base.replace("Use blue.", "Use green.");
  const both = lines("# Style", "", "Cut loose.", "", "Use green.", "");
  expect(mergeText(base, a, b)).toEqual({ text: both, other: both });
  expect(mergeText(base, b, a)).toEqual({ text: both, other: both });
});

it("keeps edits to two lines in a row", () => {
  expect(mergeText("- one\n- two\n", "- ONE\n- two\n", "- one\n- TWO\n").text).toBe("- ONE\n- TWO\n");
});

it("keeps what both added at the same place", () => {
  expect(mergeText(base, base + "From a.\n", base + "From b.\n")).toEqual({ text: base + "From a.\nFrom b.\n", other: base + "From a.\nFrom b.\n" });
});

it("says a line both added at the same place once, beside what only one of them added there", () => {
  const rule = "- Keep the first laugh.\n", more = "- End on the logo.\n";
  for (const longer of [rule + more, more + rule, rule + "\n" + more]) {
    const once = { text: base + longer, other: base + longer };
    expect(mergeText(base, base + rule, base + longer)).toEqual(once);
    expect(mergeText(base, base + longer, base + rule)).toEqual(once);
  }
});

it("says it once when only one of them put an empty line before it", () => {
  const rule = "- Keep the first laugh.\n", more = "- End on the logo.\n";
  for (const [a, b] of [["\n" + rule, rule + more], [rule, "\n" + rule + more]] as const) {
    expect(mergeText(base, base + a, base + b)).toEqual({ text: base + b, other: base + b });
    expect(mergeText(base, base + b, base + a)).toEqual({ text: base + b, other: base + b });
  }
  // What else went between the empty lines keeps its place among them.
  const both = base + rule + "\n" + more;
  expect(mergeText(base + "\n", base + "\n\n" + rule, both)).toEqual({ text: both, other: both });
});

it("leaves two additions that share lines and say different things to be settled", () => {
  const rules = (seconds: string) => `${base}- Cut breaths.\n- Cut pauses over ${seconds} s.\n- Keep laughs.\n`;
  expect(mergeText(base, rules("0.3"), rules("0.6"))).toEqual({ text: rules("0.3"), other: rules("0.6") });
  // With nobody to ask, neither is lost.
  expect(mergeText(base, rules("0.3"), rules("0.6"), false).text).toBe(rules("0.3") + rules("0.6").slice(base.length));
});

it("leaves the same words to be settled when only one of them has them after a line they can be about", () => {
  const rule = "- Keep them short.\n", section = "## Titles\n- Keep them short.\n";
  for (const [a, lead] of [...["## Titles", "Titles:", "**Titles**", "**Titles:**", "Titles", "When it is a short,", "- For titles:", "1. Titles"].map(l => [rule, l]),
    ["  " + rule, "- Titles"], [section, "# Shorts"]] as const) {
    expect(mergeText(base, base + a, `${base}${lead}\n${a}`), lead).toEqual({ text: base + a, other: `${base}${lead}\n${a}` });
  }
  // Another section before theirs says nothing about it.
  const both = base + "## Sound\n- Keep it low.\n" + section;
  expect(mergeText(base, base + section, both)).toEqual({ text: both, other: both });
});

it("keeps two additions whole when nothing they say is the same", () => {
  for (const lead of ["\n---\n\n", "## Titles\n", "Titles:\n", "**Titles**\n"]) {
    const a = lead + "From a.\n", b = lead + "From b.\n";
    expect(mergeText(base, base + a, base + b), lead).toEqual({ text: base + a + b, other: base + a + b });
  }
});

it("keeps what was added since the editor was asked, right beside the lines they were asked about", () => {
  const rule = (seconds: string) => `- Cut pauses over ${seconds} s.\n`, later = "- End on the logo.\n";
  const asked = base + rule("0.6"), other = base + rule("0.3");
  expect(mergeText(asked, asked + later, other, false).other).toBe(other + later);
  expect(mergeText(asked, base + later + rule("0.6"), other, false).other).toBe(base + later + rule("0.3"));
  // Those lines themselves, edited since, are still what the editor chooses between.
  expect(mergeText(asked, base + rule("0.5"), other, false).other).toBe(other);
  // Wording that only adds a line leaves the ones beside it as they were edited since.
  expect(mergeText(asked, base + rule("0.5"), base + later + rule("0.6"), false).other).toBe(base + later + rule("0.5"));
});

it("goes by the words, not the line endings, and keeps the first one's", () => {
  const a = base.replace("Cut tight.", "Cut loose."), b = base.replace("Use blue.", "Use green."), both = a.replace("Use blue.", "Use green.");
  expect(mergeText(windows(base), windows(a), b)).toEqual({ text: windows(both), other: windows(both) });
  expect(mergeText(windows(base), b, windows(a))).toEqual({ text: both, other: both });
  const c = b.replace("Cut tight.", "Never cut.");
  expect(mergeText(windows(base), windows(a), c)).toEqual({ text: windows(both), other: windows(c) });
});

it("keeps the line endings of the lines a revision left alone, and gives the ones it wrote the text's own", () => {
  expect(keepEndings(base, windows(base))).toBe(windows(base));
  const revised = base.replace("Cut tight.", "Cut loose.\nKeep laughs.");
  for (const ending of ["", "\n"]) {
    expect(keepEndings(windows(base) + "End." + windows(ending), revised + "End." + ending)).toBe(windows(revised) + "End." + windows(ending));
  }
  // A line saved with a plain ending by an earlier revision keeps that.
  expect(keepEndings("# Style\n" + windows("\nCut tight.\n"), "# Style\n\nCut loose.\n")).toBe("# Style\n" + windows("\nCut loose.\n"));
});

it("differs only in the lines both changed when they disagree", () => {
  const a = base.replace("Cut tight.", "Cut loose.").replace("# Style", "# My style"), b = base.replace("Cut tight.", "Never cut.").replace("Use blue.", "Use green.");
  const merged = (cut: string) => lines("# My style", "", cut, "", "Use green.", "");
  expect(mergeText(base, a, b)).toEqual({ text: merged("Cut loose."), other: merged("Never cut.") });
});

it("treats a line one side deleted and the other changed as a disagreement", () => {
  const { text, other } = mergeText(base, base.replace("Cut tight.\n\n", ""), base.replace("Cut tight.", "Cut loose."));
  expect(text).not.toBe(other);
  expect(text).not.toContain("Cut");
  expect(other).toContain("Cut loose.");
});

it("takes each side whole when they share no earlier text", () => {
  expect(mergeText(undefined, "One way.", "Another way.")).toEqual({ text: "One way.", other: "Another way." });
});

it("takes some of another text's changes and leaves the rest", () => {
  const other = base.replace("Cut tight.", "Cut loose.").replace("Use blue.", "Use green.");
  expect(textChanges(base, other)).toHaveLength(2);
  expect(takeChanges(base, other, i => i === 1)).toBe(base.replace("Use blue.", "Use green."));
  expect(takeChanges(base, other, () => true)).toBe(other);
  expect(takeChanges(base, other, () => false)).toBe(base);
});
