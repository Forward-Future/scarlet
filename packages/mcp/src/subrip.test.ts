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

it("reads captions apart whatever blank lines are between them, with spaces on them or not", () => {
  for (const between of ["\n\n", "\n \n", "\n\n\n", "\n \n\n", "\n\n \n", "\n \n \n", "\n\t\n\n  \n\n"]) {
    expect(parseSubRip(`1\n00:00:01,000 --> 00:00:02,000\nFirst${between}2\n00:00:03,000 --> 00:00:04,000\nLast`), JSON.stringify(between)).toEqual([
      { timelineIn: 1, timelineOut: 2, text: "First" },
      { timelineIn: 3, timelineOut: 4, text: "Last" },
    ]);
  }
});

it("reads a caption whose words come after a blank line, as in captions YouTube made", () => {
  // The first and last blank line of a caption are empty or hold a space, depending on what wrote the file.
  for (const blank of ["", " "]) {
    expect(parseSubRip([
      "1", "00:00:00,160 --> 00:00:02,500", blank, "hello everyone welcome", "",
      "2", "00:00:02,500 --> 00:00:02,510", "hello everyone welcome", blank, "",
      "3", "00:00:02,510 --> 00:00:05,030", "hello everyone welcome", "to the show", "", "",
    ].join("\r\n"))).toEqual([
      { timelineIn: 0.16, timelineOut: 2.5, text: "hello everyone welcome" },
      { timelineIn: 2.5, timelineOut: 2.51, text: "hello everyone welcome" },
      { timelineIn: 2.51, timelineOut: 5.03, text: "hello everyone welcome\nto the show" },
    ]);
  }
});

it("takes words after a blank line that start with a number or a time", () => {
  for (const words of ["3", "2nd of May", "1999\nwas the year", "10:30 we met", "2:05:30 was the record"]) {
    expect(parseSubRip(`1\n00:00:01,000 --> 00:00:02,000\n\n${words}\n\n2\n00:00:03,000 --> 00:00:04,000\nLast`).map(cue => cue.text)).toEqual([words, "Last"]);
  }
});

it("refuses a cue with no words of its own instead of taking the next cue for them, however broken that one is", () => {
  const cues = ["00:00:03,000 --> 00:00:04,000\nLast", "00:00:03,000 -> 00:00:04,000\nLast", "00:00:03,000 - 00:00:04,000\nLast", "00:00:03,000\nLast"];
  for (const next of [...cues, ...cues.map(cue => `2\n${cue}`), `7\n${cues[1]}`, `2\n\n${cues[0]}`, "2\n00:00:3 --> 00:00:4\nLast", "2\n00:03 -> 00:04\nLast", "2\nLast", "2"]) {
    for (const between of ["\n\n", "\n \n\n"]) {
      expect(() => parseSubRip(`1\n00:00:01,000 --> 00:00:02,000${between}${next}`), JSON.stringify(between + next)).toThrow("cue 1");
    }
  }
  // Words that end like a line of times are words, and what follows them is no part of the cue.
  const comment = "1\n00:00:01,000 --> 00:00:02,000\n<!-- menu -->\n\n";
  expect(parseSubRip(`${comment}2\n00:00:03,000 --> 00:00:04,000\nLast`).map(cue => cue.text)).toEqual(["<!-- menu -->", "Last"]);
  expect(() => parseSubRip(`${comment}bad`)).toThrow("cue 2");
});
