import { expect, it } from "vitest";
import { timelineFromKeepRanges } from "@scarlet/timeline";
import { expandCut } from "./expandedCut";

it("inserts only the original 1:18 into the current footage at its moved join", () => {
  const before = timelineFromKeepRanges("p", "old", [{ start: 10, end: 800 }]);
  const after = timelineFromKeepRanges("p", "new", [{ start: 20, end: 900 }]);
  const view = expandCut(after, before, { start: 600, end: 678 }, 450);
  expect(view.band).toEqual({ start: 450, end: 528 });
  expect(view.toBefore(489)).toBe(639);
  expect(view.waveform.tracks.flatMap(t => t.clips)).toMatchObject([
    { mediaId: "new", timelineIn: 0, sourceIn: 20, sourceOut: 470 },
    { mediaId: "old", timelineIn: 450, sourceIn: 610, sourceOut: 688 },
    { mediaId: "new", timelineIn: 528, sourceIn: 470, sourceOut: 900 },
  ]);
  expect(view.displayClock.sample(489)).toEqual({ time: 450, cutOffset: 39 });
  expect(view.displayClock.duration).toBe(880);
  expect(view.toView(449)).toBe(449);
  expect(view.toView(450)).toBe(528);
  expect(view.toMedia(529)).toBe(451);
  expect(view.expandGap({ start: 449, end: 451, call: true })).toEqual([
    { start: 449, end: 450, call: true }, { start: 528, end: 529, call: true },
  ]);
  expect(view.expandRange({ start: 445, end: 450 })).toEqual({ start: 445, end: 450 });
  expect(view.expandRange({ start: 450, end: 455 })).toEqual({ start: 528, end: 533 });
});

it.each([0, 5])("keeps a long cut visible at the edge of a short edit (join %s)", at => {
  const before = timelineFromKeepRanges("p", "old", [{ start: 0, end: 100 }]);
  const after = timelineFromKeepRanges("p", "new", [{ start: 0, end: 5 }]);
  const view = expandCut(after, before, { start: 5, end: 100 }, at);
  expect(view.band).toEqual({ start: at, end: at + 95 });
  expect(view.toMedia(view.duration)).toBe(5);
  expect(view.toView(at)).toBe(at + 95);
});
