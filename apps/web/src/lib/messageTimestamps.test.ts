import { describe, expect, it } from "vitest";
import { messageTimeSpans, messageTimestamps } from "./messageTimestamps";

describe("messageTimeSpans", () => {
  it("pairs dash- and 'to'-joined timestamps into clickable ranges", () => {
    const q = "At 2:35–2:36 you’re mid-sentence, or tighten 2:33-2:34 and 2:40 to 2:45.";
    expect(messageTimeSpans(q, 300)).toEqual([
      { start: 3, end: 12, text: "2:35–2:36", range: { start: 155, end: 156 } },
      { start: 45, end: 54, text: "2:33-2:34", range: { start: 153, end: 154 } },
      { start: 59, end: 71, text: "2:40 to 2:45", range: { start: 160, end: 165 } },
    ]);
  });

  it("keeps 'and'-separated timestamps and ranges distinct", () => {
    const q = "Compare 0:12–0:24 and 0:30–0:42, or check 1:05 and 1:20.";
    expect(messageTimeSpans(q, 120)).toEqual([
      { start: 8, end: 17, text: "0:12–0:24", range: { start: 12, end: 24 } },
      { start: 22, end: 31, text: "0:30–0:42", range: { start: 30, end: 42 } },
      { start: 42, end: 46, text: "1:05", range: { start: 65, end: 65 } },
      { start: 51, end: 55, text: "1:20", range: { start: 80, end: 80 } },
    ]);
  });

  it("handles spaces around dashes, em-dashes, fractional seconds, and hour-long clocks", () => {
    expect(messageTimeSpans("Check 2:35.4 – 2:35.5 and 59:55-1:00:05 and 1:02:10—1:02:20", 4000)).toEqual([
      { start: 6, end: 21, text: "2:35.4 – 2:35.5", range: { start: 155.4, end: 155.5 } },
      { start: 26, end: 39, text: "59:55-1:00:05", range: { start: 3595, end: 3605 } },
      { start: 44, end: 59, text: "1:02:10—1:02:20", range: { start: 3730, end: 3740 } },
    ]);
  });

  it("clamps a rounded end clock at the end of the video and ignores aspect ratios and out-of-range times", () => {
    expect(messageTimeSpans("Keep 0:08–0:10 or make it 9:16?", 9.8)).toEqual([
      { start: 5, end: 14, text: "0:08–0:10", range: { start: 8, end: 9.8 } },
    ]);
    expect(messageTimeSpans("At 5:00 should I cut it?", 120)).toEqual([]);
    expect(messageTimeSpans("Make a 9:16 or 16:9 crop?", 1000)).toEqual([]);
    expect(messageTimeSpans("At 2:35–2:36", 0)).toEqual([]);
  });

  it("does not pair backwards timestamps into a range", () => {
    expect(messageTimeSpans("Move 1:20 – 0:45", 120)).toEqual([
      { start: 5, end: 9, text: "1:20", range: { start: 80, end: 80 } },
      { start: 12, end: 16, text: "0:45", range: { start: 45, end: 45 } },
    ]);
  });

  it("preserves existing messageTimestamps behavior", () => {
    expect(messageTimestamps("At 2:35–2:36", 300)).toEqual([
      { start: 3, text: "2:35", time: 155 },
      { start: 8, text: "2:36", time: 156 },
    ]);
  });
});
