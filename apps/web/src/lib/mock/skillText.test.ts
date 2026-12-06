import { expect, it } from "vitest";
import { withEditorRequest, withLearning } from "./skillText";

it("adds an editor's request as a section at the end of the instructions", () => {
  expect(withEditorRequest("# Pace\n\nKeep it tight.\n\n", "  Never cut a laugh. ")).toBe("# Pace\n\nKeep it tight.\n\n## From the editor\n\nNever cut a laugh.\n");
});

it("puts a rule in place of the first passage it replaces, drops the others, or adds it at the end", () => {
  const content = "Cut dead air.  Keep a second of pause. Trim every breath. End on the point.";
  expect(withLearning(content, "Keep a quarter second.", ["Keep a second of pause.", "Trim every breath."]))
    .toBe("Cut dead air. Keep a quarter second. End on the point.");
  // A passage the skill no longer has is skipped, so the next one takes the rule.
  expect(withLearning(content, "Keep a quarter second.", ["Gone already.", "Trim every breath."]))
    .toBe("Cut dead air.  Keep a second of pause. Keep a quarter second. End on the point.");
  expect(withLearning("# Pace\n", "Keep a laugh in.", undefined)).toBe("# Pace\n\nKeep a laugh in.\n");
});
