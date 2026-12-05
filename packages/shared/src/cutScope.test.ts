import { describe, expect, it } from "vitest";
import { emptyTimeline, frameAligned, makeMediaClip, type TimelineOp } from "@scarlet/timeline";
import { boundedRippleOps, cutScope, driftOp, rippleDrift, selectedRange } from "./cutScope.js";

const ripple = (start: number, end: number): TimelineOp => ({ op: "rippleDelete", start, end });

describe("rippleDrift", () => {
  it("moves a later removal by what an earlier one, put on whole frames, left in", () => {
    // At 30 fps the first removal comes out as 10.0333–12.0: 1.9667 s, not the 2.010 s asked. The second was written
    // on the edit with 2.010 s out, so the footage it meant now sits 0.0433 s later.
    const drift = rippleDrift();
    const first = drift.place({ start: 10.01, end: 12.02 });
    expect(first).toEqual({ start: 10.01, end: 12.02 });
    const removed = frameAligned(first, 30);
    drift.removed({ start: 10.01, end: 12.02 }, removed);
    const second = drift.place({ start: 20, end: 21 });
    expect(second.start).toBeCloseTo(20.0433, 4);
    expect(second.end).toBeCloseTo(21.0433, 4);
    // Before the earlier removal nothing moved, and an end at its join is the footage before it.
    expect(drift.place({ start: 5, end: 10.01 })).toEqual({ start: 5, end: 10.01 });
    // A start at the join is the first footage kept after it.
    expect(drift.place({ start: 10.01, end: 11 }).start).toBeCloseTo(10.0533, 4);
  });

  it("moves any other timed op after a removal by what the removal's rounding left in, and nothing before it", () => {
    const drift = rippleDrift();
    drift.removed({ start: 10.01, end: 12.02 }, frameAligned({ start: 10.01, end: 12.02 }, 30));
    const caption = driftOp({ op: "addClip", trackId: "c", clip: { id: "c", kind: "caption", timelineIn: 20, timelineOut: 21, text: "x",
      words: [{ text: "x", start: 20, end: 21 }] } } as TimelineOp, drift) as Extract<TimelineOp, { op: "addClip" }>;
    expect(caption.clip.timelineIn).toBeCloseTo(20.0433, 4);
    expect((caption.clip as { timelineOut: number }).timelineOut).toBeCloseTo(21.0433, 4);
    expect((caption.clip as { words: Array<{ start: number }> }).words[0]!.start).toBeCloseTo(20.0433, 4);
    const marker = driftOp({ op: "addMarker", marker: { id: "m", time: 5, end: 30, kind: "note", text: "x", resolved: false } } as TimelineOp, drift) as Extract<TimelineOp, { op: "addMarker" }>;
    expect(marker.marker.time).toBe(5);
    expect(marker.marker.end).toBeCloseTo(30.0433, 4);
    expect(driftOp({ op: "splitClip", clipId: "a", at: 40 } as TimelineOp, drift)).toMatchObject({ at: expect.closeTo(40.0433, 4) });
    // A gap opened before the join moves it later for what comes after.
    drift.inserted(2, 1);
    expect(drift.place({ start: 10.5, end: 10.5 }).start).toBeCloseTo(10.5, 6);
    expect(drift.place({ start: 11.5, end: 11.5 }).start).toBeCloseTo(11.5433, 4);
  });

  it("follows each earlier removal in the edit it was written on", () => {
    const drift = rippleDrift();
    // 1 s asked, 0.9 s made; the next removal is written after that one, 2 s asked and 1.8 s made.
    drift.removed({ start: 10, end: 11 }, { start: 10.05, end: 10.95 });
    const placed = drift.place({ start: 4, end: 6 });
    expect(placed).toEqual({ start: 4, end: 6 });
    drift.removed({ start: 4, end: 6 }, { start: 4.1, end: 5.9 });
    // 10 s on the edit as asked is past both removals, so 0.1 + 0.2 s later on the edit as made.
    const after = drift.place({ start: 10, end: 12 });
    expect(after.start).toBeCloseTo(10.3, 9);
    expect(after.end).toBeCloseTo(12.3, 9);
    // 7 s is past the second removal but, with its 2 s back, still before the first: only the second's 0.2 s applies.
    expect(drift.place({ start: 7, end: 7.9 }).start).toBeCloseTo(7.2, 9);
  });
});

describe("boundedRippleOps", () => {
  it("places each later removal on the footage it was written for, not a frame earlier per cut before it", () => {
    const fps = 30;
    const placed = boundedRippleOps([ripple(10.01, 12.02), ripple(20, 21)], { start: 0, end: 60 }, fps, 60);
    expect(placed[0]!.start).toBeCloseTo(301 / 30, 9);
    expect(placed[0]!.end).toBeCloseTo(12, 9);
    // 20–21 s on the edit as asked is 20.0433–21.0433 s on the edit as made, and goes inward onto frames from there.
    expect(placed[1]!.start).toBeCloseTo(602 / 30, 9);
    expect(placed[1]!.end).toBeCloseTo(631 / 30, 9);
  });

  it("keeps the end of a removal that runs to the end of the selection as the earlier removals left it", () => {
    // 60 s selected to the edit's end; the first removal takes out 1.9667 s of the 2.010 asked.
    const placed = boundedRippleOps([ripple(10.01, 12.02), ripple(50, 60 - 2.01)], { start: 0, end: 60 }, 30, 60);
    expect(placed[1]!.end).toBeCloseTo(60 - (12 - 301 / 30), 9);
  });

  it("holds a later removal inside the selection when an earlier one rounded out to a whole frame", () => {
    // 10.005–10.020 s is under a frame, and goes out as the frame 10.0–10.0333 s. 10.005 s on the edit as asked is then
    // 9.9867 s, before the selection's start: it is placed at the start.
    const placed = boundedRippleOps([ripple(10.005, 10.02), ripple(10.005, 10.5)], { start: 10, end: 20 }, 30, 60);
    expect(placed[0]!.start).toBeCloseTo(10, 9);
    expect(placed[0]!.end).toBeCloseTo(301 / 30, 9);
    expect(placed[1]!.start).toBeCloseTo(10, 9);
    expect(placed[1]!.end).toBeLessThanOrEqual(10.5);
  });

  it("still refuses a removal outside the selection as it shortens", () => {
    expect(() => boundedRippleOps([ripple(9.9, 10.5)], { start: 10, end: 20 }, 30, 60)).toThrow(/inside the selected timeline range/);
    expect(() => boundedRippleOps([ripple(1, 2), ripple(3, 9.5)], { start: 0, end: 10 }, 30, 20)).toThrow(/inside the selected timeline range/);
  });

  it("closes a 2-frame sliver against an existing join inside scope without crossing outside scope", () => {
    const tl = emptyTimeline("project");
    // Existing joins at 9.95 (outside scope 10..20) and 15 (inside scope 10..20).
    tl.tracks[0]!.clips = [
      makeMediaClip("camera", 0, 9.95, 0),
      makeMediaClip("camera", 12, 17.05, 9.95),
      makeMediaClip("camera", 20, 40, 15),
    ];
    // End stops 2 frames short of join at 15 (inside scope) -> snaps to 15; start stops 2 frames past join at 9.95 (outside scope) -> stays at 10.
    const ops = boundedRippleOps([ripple(10, 15 - 2 / 30)], { start: 10, end: 20 }, 30, 35, tl);
    expect(ops).toEqual([ripple(10, 15)]);
  });
});

it("maps a selected source through playback speed and distinguishes separate placements", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 10, 14, 3, { speed: 2 }), makeMediaClip("camera", 10, 14, 8)];
  const selected = { mediaId: "camera", time: 11, end: 13 };
  for (const range of [{ start: 3.5, end: 4.5 }, { start: 9, end: 11 }]) {
    expect(cutScope(tl, selected, range)).toEqual(range);
  }
  expect(() => cutScope(tl, selected, { start: 3.5, end: 11 })).toThrow(/source placement/);
  expect(() => cutScope(tl, { mediaId: "camera", time: 11 }, { start: 5, end: 6 }, true)).toThrow(/source placement/);
});

it("reads a request sent from an applied edit as about that edit, not as a selection to stay inside", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0)];
  // The message box was aimed at an applied cut. Its context says where the cut plays: the join at 10 s and a moment either side.
  const aimed = { changeId: "change", editIndex: 0, time: 8.5, end: 11.5 };
  expect(cutScope(tl, aimed)).toEqual({ start: 0, end: 60 });
  // "Take out the sentence before this too" removes what plays before that range.
  expect(cutScope(tl, aimed, { start: 3, end: 8.4 })).toEqual({ start: 3, end: 8.4 });
  expect(selectedRange(aimed)).toBeUndefined();
  // /tighten-pauses-here sent from the edit names its own range, around where the edit starts.
  expect(() => cutScope(tl, aimed, undefined, true)).toThrow("Supply the local timeline range for the pause edit.");
  expect(cutScope(tl, aimed, { start: 8, end: 9 }, true)).toEqual({ start: 8, end: 9 });
  expect(() => cutScope(tl, aimed, { start: 3, end: 8.4 }, true)).toThrow("The local range must contain the pinned playhead.");
  // The same times as a range the editor selected, or beside a staged cut, still bound the request.
  for (const selection of [{ time: 8.5, end: 11.5 }, { changeId: "change", cutIndex: 0, time: 8.5, end: 11.5 }]) {
    expect(selectedRange(selection)).toEqual({ start: 8.5, end: 11.5 });
    expect(cutScope(tl, selection)).toEqual({ start: 8.5, end: 11.5 });
    expect(() => cutScope(tl, selection, { start: 3, end: 8.4 })).toThrow("Stay inside the selected timeline range.");
  }
  // A playhead alone selects nothing.
  expect(selectedRange({ time: 8.5 })).toBeUndefined();
  expect(selectedRange(undefined)).toBeUndefined();
});

it("snaps a later removal to a join made in the same batch without modifying the selection's original timeline", () => {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 30, 0)];
  const before = structuredClone(tl);
  const ops = boundedRippleOps([ripple(10, 11), ripple(10 + 2 / 30, 12)], { start: 5, end: 20 }, 30, 30, tl);
  expect(ops).toEqual([ripple(10, 11), ripple(10, 12)]);
  expect(tl).toEqual(before);
});
