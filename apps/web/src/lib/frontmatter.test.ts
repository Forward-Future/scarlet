import { expect, it } from "vitest";
import { composeSkill, splitFrontmatter } from "./frontmatter";

it("preserves unknown skill metadata and comments during body and property edits", () => {
  const header = ["---", "name: custom-edit", "description: >-", "  Original description",
    "# shared provenance", "metadata:", "  license: MIT", "  tags:", "    - pacing", 'example: "a: b"', "---", ""].join("\r\n");
  const source = splitFrontmatter(header + "\r\nOriginal body");
  const fields = { name: "custom-edit", description: source.frontmatter.description! };
  expect(composeSkill(fields, "\r\nEdited body", source)).toBe(header + "\r\nEdited body");
  expect(composeSkill({ ...fields, description: "Shorter description" }, source.body, source)).toBe(
    (header + source.body).replace("description: >-\r\n  Original description", "description: Shorter description"));
});

it.each([
  ["folded", [">-", "  Cut long pauses and retakes", "  in interviews."], "Cut long pauses and retakes in interviews."],
  ["folded, in paragraphs", [">", "  Cut long pauses", "  and retakes.", "", "  Keep every laugh."], "Cut long pauses and retakes.\nKeep every laugh."],
  ["folded, with a list", [">2-", "  Use it to:", "    - cut pauses", "    - cut retakes", "  in interviews."], "Use it to:\n  - cut pauses\n  - cut retakes\nin interviews."],
  ["literal", ["|", "    Cut long pauses.", "      Keep every laugh.", ""], "Cut long pauses.\n  Keep every laugh."],
  ["literal, stripped", ["|- # as typed", "  Cut long pauses.", "  Keep every laugh."], "Cut long pauses.\nKeep every laugh."],
  ["run on", ["Cut long pauses and retakes", "  in interviews.", "", "  Keep every laugh."], "Cut long pauses and retakes in interviews.\nKeep every laugh."],
  ["on the next line", ["", "  Cut long pauses", "  and retakes."], "Cut long pauses and retakes."],
  ["run on in double quotes", ['"Use it when I say \\"tighten\\":', '  cut the pau\\', '  ses\\', '  \\ and retakes."'], 'Use it when I say "tighten": cut the pauses and retakes.'],
  ["run on in double quotes, in paragraphs", ['"Cut long pauses.', "", '  Keep every laugh."'], "Cut long pauses.\nKeep every laugh."],
  ["run on in single quotes", ["'Tighten: don''t cut a laugh", "  or a breath.'"], "Tighten: don't cut a laugh or a breath."],
  ["on one line, with a note under it", ['"Cut long pauses."', "  # for interviews"], "Cut long pauses."],
])("reads a description written %s as other tools do, and leaves its lines as they are", (_, lines, description) => {
  for (const eol of ["\n", "\r\n"]) {
    const content = ["---", "name: tighten", `description: ${lines[0]}`, ...lines.slice(1), "category: Dialogue", "metadata:", "  license: MIT", "---", "", "Cut pauses."].join(eol);
    const read = splitFrontmatter(content);
    expect(read.frontmatter).toEqual({ name: "tighten", description, category: "Dialogue", metadata: "" });
    expect(composeSkill({ name: "tighten", description }, read.body, read)).toBe(content);
  }
});

it("reads back a description with a quote, a backslash and a line break as it was written", () => {
  const fields = { name: "tighten", description: 'Use it when I say "tighten this".\nKeep C:\\clips as is.' };
  const written = composeSkill(fields, "Body");
  const read = splitFrontmatter(written);
  // Restoring a version puts this in the field, and Save stores it: escape codes would show in the library and double.
  expect(read.frontmatter.description).toBe(fields.description);
  expect(composeSkill(fields, read.body, read)).toBe(written);
});
