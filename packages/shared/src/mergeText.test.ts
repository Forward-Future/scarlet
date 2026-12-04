import { expect, it } from "vitest";
import { mergeText, takeChanges, textChanges } from "./mergeText.js";

const lines = (...l: string[]) => l.join("\n");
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
