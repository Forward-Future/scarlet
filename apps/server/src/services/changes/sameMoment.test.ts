import { expect, it } from "vitest";
import { mergeSameMomentEdits } from "./sameMoment.js";

const edit = (label: string, start: number, end: number, extra: Record<string, unknown> = {}) => ({ label, range: { start, end }, ...extra });

it("joins edits that overlap into one in the first one's place and leaves the rest as they were", () => {
  const merged = mergeSameMomentEdits([
    edit("Punch-in", 10, 18, { reason: "Closer on the point" }),
    edit("Elsewhere", 30, 32),
    edit("Caption", 11, 16, { reason: "Names the product.", summary: "Adds a caption." }),
    edit("Level", 12, 17),
  ]);
  expect(merged).toEqual([
    { label: "Punch-in + Caption + Level", range: { start: 10, end: 18 }, summary: "Adds a caption.", reason: "Closer on the point. Names the product." },
    edit("Elsewhere", 30, 32),
  ]);
});

it("joins only edits that share one stretch, so one long edit doesn't chain edits far apart into one row", () => {
  const bed = edit("Music bed", 0, 600), broll = edit("B-roll", 10, 15), punch = edit("Punch-in", 540, 545);
  const merged = mergeSameMomentEdits([bed, broll, punch]);
  expect(merged.map(e => [e.label, e.range.start, e.range.end])).toEqual([["Music bed + B-roll", 0, 600], ["Punch-in", 540, 545]]);
  // A sound effect that meets only the punch-in's tail, not the caption, is a moment of its own.
  const tail = mergeSameMomentEdits([edit("Punch-in", 10, 18), edit("Caption", 11, 16), edit("Sound effect", 17.5, 19)]);
  expect(tail.map(e => e.label)).toEqual(["Punch-in + Caption", "Sound effect"]);
});

it("keeps apart edits that only touch, cut points, flagged edits, revisions and what the caller names", () => {
  const edits = [
    edit("A", 10, 12),
    edit("B", 12.02, 14),
    edit("Cut", 11, 11),
    edit("Flagged", 10.5, 13, { check: "Listen" }),
    edit("Revision", 10.5, 13, { replaces: { changeId: "chg", spot: 0 } }),
    edit("To do", 11, 13),
  ];
  expect(mergeSameMomentEdits(edits, e => e.label === "To do")).toEqual(edits);
});

it("names many parts by their first two and a count, and the same title once", () => {
  expect(mergeSameMomentEdits([edit("Zoom", 0, 5), edit("zoom", 1, 4), edit("Caption", 1, 3), edit("Level", 2, 4), edit("Colour", 2, 5)])[0]!.label)
    .toBe("Zoom + Caption + 2 more");
});

it("preserves an agreed tag and never assigns a mixed row just the first part's tag", () => {
  const card = edit("Card", 10, 14, { kind: "graphic" });
  const merged = mergeSameMomentEdits([card, edit("Chart", 11, 15, { kind: "graphic" })]);
  expect(merged).toMatchObject([{ kind: "graphic", range: { start: 10, end: 15 } }]);
  expect(mergeSameMomentEdits([card, edit("Photo", 11, 15, { kind: "broll" })])[0]).not.toHaveProperty("kind");
});
