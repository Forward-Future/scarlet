import { expect, it } from "vitest";
import { steersNote } from "./editor-steer.js";

it("says nothing when the editor steered nothing in, and lists each thing they said as their latest word", () => {
  expect(steersNote([])).toBeUndefined();
  expect(steersNote([{ text: "  " }])).toBeUndefined();
  const note = steersNote([{ text: "Keep it under two minutes" }, { text: "Leave the jokes in" }])!;
  expect(note.split("\n")).toEqual([
    "The editor sent these while you work on their request, as their latest word on it:",
    "- “Keep it under two minutes”",
    "- “Leave the jokes in”",
    expect.stringContaining("Where this differs from what they asked before, this wins."),
  ]);
});
