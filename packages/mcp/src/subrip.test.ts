import { expect, it } from "vitest";
import { parseSubRip } from "./subrip.js";

it("reads numbered and unnumbered multiline cues on the edited clock", () => {
  expect(parseSubRip("\uFEFF1\r\n00:00:01,125 --> 00:00:02,500\r\nFirst\r\nline\r\n\r\n01:02:03.000 --> 01:02:04.000\r\nLast")).toEqual([
    { timelineIn: 1.125, timelineOut: 2.5, text: "First\nline" },
    { timelineIn: 3723, timelineOut: 3724, text: "Last" },
  ]);
});

it("rejects the complete import if a later cue is malformed", () => {
  const valid = "00:00:01,000 --> 00:00:02,000\nFirst\n\n";
  for (const bad of ["bad", "00:00:02,000 --> 00:00:01,000\nBackwards", "00:00:01,000 --> 00:00:02,000", "00:00:01,000 --> 00:00:02,000 junk\nExtra"]) {
    expect(() => parseSubRip(valid + bad)).toThrow("cue 2");
  }
});

it("accepts single-digit hours, SubRip box coordinates, and sorts out-of-order cues", () => {
  expect(parseSubRip(
    "2\n0:00:03,000 --> 0:00:04,500 X1:40 X2:600 Y1:20 Y2:50\nSecond\n\n1\n0:00:01,000 --> 0:00:02,000\nFirst",
  )).toEqual([
    { timelineIn: 1, timelineOut: 2, text: "First" },
    { timelineIn: 3, timelineOut: 4.5, text: "Second" },
  ]);
});
