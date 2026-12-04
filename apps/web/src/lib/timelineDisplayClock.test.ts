import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, makeMediaClip, makeTimeMap, putBackPassages } from "@scarlet/timeline";
import { buildDisplayClock, displayClockParts, formatDisplayRange, formatDisplayTime } from "./timelineDisplayClock";

function singleTrackTimeline(version: string, duration: number) {
  const base = emptyTimeline("prj_1");
  const vid = makeMediaClip("med_1", 0, duration, 0, { id: "vid_1" });
  const aud = makeMediaClip("med_1", 0, duration, 0, { id: "aud_1" });
  return {
    ...base,
    version,
    tracks: [
      { ...base.tracks[0]!, clips: [vid] },
      { ...base.tracks[1]!, clips: [aud] },
    ],
  };
}

describe("timelineDisplayClock", () => {
  it("returns undefined when both timelines already share the same clock", () => {
    const a = singleTrackTimeline("v1", 60);
    const b = { ...a, version: "v2" };
    expect(buildDisplayClock(a, a, 30)).toBeUndefined();
    expect(buildDisplayClock(a, b, 30)).toBeUndefined();
    expect(buildDisplayClock(undefined, a, 30)).toBeUndefined();
  });

  it("maps an earlier before-cut timeline onto working-video times across multiple cuts", () => {
    // Reproduces the 1:53 vs 2:15 screenshot: 18.5s cut before 1:47, a 1.5s cut at 1:47, a 0.8s cut at 1:49,
    // and a 14s pause cut at 1:53 on a 44:02 recording.
    const before = singleTrackTimeline("v_before", 44 * 60 + 2);
    const cuts = [
      { op: "rippleDelete" as const, start: 133.8, end: 147.8 }, // 14.0s -> working 113.0 (1:53)
      { op: "rippleDelete" as const, start: 129.6, end: 130.4 }, // 0.8s -> working 109.6 (1:49)
      { op: "rippleDelete" as const, start: 126.1, end: 127.6 }, // 1.5s -> working 107.6 (1:47)
      { op: "rippleDelete" as const, start: 20, end: 38.5 },      // 18.5s earlier cut
    ];
    const working = { ...applyOps(before, cuts), version: "v_head" };
    const dc = buildDisplayClock(before, working, 30)!;

    expect(dc).toBeDefined();
    expect(dc.duration).toBeCloseTo(44 * 60 + 2 - 34.8, 3);

    // 1:47 gap sits at 2:06.1..2:07.6 in beforeTimeline -> maps to 1:47.6 (107.6)
    expect(dc.sample(126.1)).toEqual({ time: expect.closeTo(107.6, 4) });
    expect(dc.sample(126.8)).toEqual({ time: expect.closeTo(107.6, 4), cutOffset: expect.closeTo(0.7, 4) });
    expect(dc.sample(127.6)).toEqual({ time: expect.closeTo(107.6, 4) });

    // Playhead at 2:12.4 (1.4s before the 1:53 cut) -> working 1:51.6 (111.6)
    expect(dc.sample(132.4)).toEqual({ time: expect.closeTo(111.6, 4) });
    expect(formatDisplayTime(132.4, dc)).toBe("1:51.600");
    expect(displayClockParts(132.4, 44 * 60 + 2, 0, dc)).toEqual({ main: "1:51", total: "43:27" });

    // Start and end edges of the 14s cut at 1:53 map cleanly to 1:53.000
    expect(dc.sample(133.8)).toEqual({ time: expect.closeTo(113.0, 4) });
    expect(dc.sample(147.8)).toEqual({ time: expect.closeTo(113.0, 4) });
    expect(formatDisplayTime(133.8, dc)).toBe("1:53.000");

    // 4.2s inside the 14s cut stays anchored to 1:53 with a +0:04.200 cut offset
    expect(dc.sample(138.0)).toEqual({ time: expect.closeTo(113.0, 4), cutOffset: expect.closeTo(4.2, 4) });
    expect(formatDisplayTime(138.0, dc)).toBe("1:53 +0:04.200");
    expect(displayClockParts(138.0, 44 * 60 + 2, 0, dc)).toEqual({ main: "1:53", cutOffset: "+0:04", total: "43:27" });

    // Kept footage 2s after the cut resumes at 1:55.000
    expect(dc.sample(149.8)).toEqual({ time: expect.closeTo(115.0, 4) });
    expect(formatDisplayTime(149.8, dc)).toBe("1:55.000");

    // Reverse lookup (for typed timestamps and chat seeks) lands on the right view coordinate
    expect(dc.toView(110)).toBeCloseTo(130.8, 4); // 1:50 -> 2:10.8
    expect(dc.toView(113)).toBeCloseTo(133.8, 4); // 1:53 -> start of 14s cut
    expect(dc.toView(115)).toBeCloseTo(149.8, 4); // 1:55 -> 2s after cut
  });

  it("handles opening and closing cuts cleanly", () => {
    const before = singleTrackTimeline("v_before", 60);
    const working = {
      ...applyOps(before, [
        { op: "rippleDelete", start: 50, end: 60 },
        { op: "rippleDelete", start: 0, end: 15 },
      ]),
      version: "v_head",
    };
    const dc = buildDisplayClock(before, working, 30)!;
    expect(dc.duration).toBeCloseTo(35, 3);
    // Inside opening cut [0..15]: anchored at 0:00 with cutOffset
    expect(dc.sample(0)).toEqual({ time: 0 });
    expect(dc.sample(5)).toEqual({ time: 0, cutOffset: expect.closeTo(5, 4) });
    expect(dc.sample(15)).toEqual({ time: 0 });
    expect(dc.sample(20)).toEqual({ time: expect.closeTo(5, 4) });
    // Working 0:00 maps to where kept footage begins (15s on before)
    expect(dc.toView(0)).toBeCloseTo(15, 4);
    // Closing cut [50..60]: anchored at 0:35
    expect(dc.sample(50)).toEqual({ time: expect.closeTo(35, 4) });
    expect(dc.sample(54)).toEqual({ time: expect.closeTo(35, 4), cutOffset: expect.closeTo(4, 4) });
  });

  it("handles a later restoration before the open cut so times reflect the working video", () => {
    // v0 (60s) -> cut A [5..10] -> v1 (55s) -> cut B [20..25] on v1 (= 25..30 on v0) -> v2 (50s)
    // Now user rejects cut A, so working (v_head, 55s) has cut A back and cut B still removed (at working 25s).
    const v0 = singleTrackTimeline("v0", 60);
    const v1 = { ...applyOps(v0, [{ op: "rippleDelete", start: 5, end: 10 }]), version: "v1" };
    const working = { ...applyOps(v0, [{ op: "rippleDelete", start: 25, end: 30 }]), version: "v_head" };

    // Opening cut B shows v1 (55s), where cut B sits at [20..25], while in working it sits at 25s!
    const dc = buildDisplayClock(v1, working, 30)!;
    expect(dc.duration).toBeCloseTo(55, 3);
    expect(dc.sample(2)).toEqual({ time: expect.closeTo(2, 4) });
    // After v1's 5s seam, working is +5s ahead because cut A was restored
    expect(dc.sample(18)).toEqual({ time: expect.closeTo(23, 4) });
    expect(dc.sample(20)).toEqual({ time: expect.closeTo(25, 4) });
    expect(dc.sample(22)).toEqual({ time: expect.closeTo(25, 4), cutOffset: expect.closeTo(2, 4) });
    expect(dc.sample(25)).toEqual({ time: expect.closeTo(25, 4) });
    expect(dc.sample(30)).toEqual({ time: expect.closeTo(30, 4) });
  });

  it("maps accurately when a later clip was moved to the start (reorder + cuts)", () => {
    // Hook from [100..115] moved to [0..15], and [30..40] cut out of [0..100].
    const before = singleTrackTimeline("v_before", 150);
    const base = emptyTimeline("prj_1");
    const makeClips = (idPrefix: string) => [
      makeMediaClip("med_1", 100, 115, 0, { id: `${idPrefix}_hook` }),
      makeMediaClip("med_1", 0, 30, 15, { id: `${idPrefix}_a` }),
      makeMediaClip("med_1", 40, 100, 45, { id: `${idPrefix}_b` }),
      makeMediaClip("med_1", 115, 150, 105, { id: `${idPrefix}_c` }),
    ];
    const working = {
      ...base,
      version: "v_head",
      tracks: [
        { ...base.tracks[0]!, clips: makeClips("v") },
        { ...base.tracks[1]!, clips: makeClips("a") },
      ],
    };
    const dc = buildDisplayClock(before, working, 30)!;
    expect(dc.duration).toBeCloseTo(140, 3);
    // Original 20s sits at 35s in working (shifted +15s by the hook)
    expect(dc.sample(20)).toEqual({ time: expect.closeTo(35, 4) });
    // Cut [30..40] sits at working 45s
    expect(dc.sample(30)).toEqual({ time: expect.closeTo(45, 4) });
    expect(dc.sample(35)).toEqual({ time: expect.closeTo(45, 4), cutOffset: expect.closeTo(5, 4) });
    expect(dc.sample(40)).toEqual({ time: expect.closeTo(45, 4) });
    // Moved hook [100..115] sits at working [0..15]
    expect(dc.sample(105)).toEqual({ time: expect.closeTo(5, 4) });
    // Reverse lookup picks the exact segment
    expect(dc.toView(5)).toBeCloseTo(105, 4);
    expect(dc.toView(45)).toBeCloseTo(30, 4);
  });

  it("keeps reversed footage on the working clock in either direction", () => {
    const before = singleTrackTimeline("v_before", 20);
    const working = { ...before, version: "v_head", tracks: before.tracks.map(track => ({
      ...track, clips: [makeMediaClip("med_1", 0, 10, 0, { reverse: true }), makeMediaClip("med_1", 10, 20, 10)],
    })) };
    for (const [view, head] of [[before, working], [working, before]] as const) {
      const clock = buildDisplayClock(view, head, 30)!;
      expect(clock.sample(1)).toEqual({ time: expect.closeTo(9, 5) });
      expect(clock.toView(9)).toBeCloseTo(1, 5);
      expect(clock.toDisplay(9.99)).toBeCloseTo(0.01, 5);
      expect(clock.toDisplay(10)).toBeCloseTo(10, 5);
      expect(clock.toDisplay(11)).toBeCloseTo(11, 5);
    }
    const reversed = { ...working, tracks: before.tracks.map(track => ({
      ...track, clips: [makeMediaClip("med_1", 0, 20, 0, { reverse: true })],
    })) };
    const clock = buildDisplayClock(before, reversed, 30)!;
    expect(clock.sample(0)).toEqual({ time: 20 });
    expect(clock.sample(20)).toEqual({ time: 0 });
    expect(clock.toView(18)).toBe(2);
  });

  it("uses the incoming frame at an exact reorder boundary and round-trips seeks", () => {
    const before = singleTrackTimeline("v_before", 20);
    const working = { ...before, version: "v_head", tracks: before.tracks.map(track => ({
      ...track, clips: [makeMediaClip("med_1", 10, 20, 0), makeMediaClip("med_1", 0, 10, 10)],
    })) };
    const clock = buildDisplayClock(before, working, 30)!;
    expect(clock.toDisplay(9.99)).toBeCloseTo(19.99, 5);
    expect(clock.toDisplay(10)).toBe(0);
    expect(clock.toView(0)).toBe(10);
    for (const time of [0, 1, 10, 19.99, 20]) expect(clock.toDisplay(clock.toView(time)!)).toBeCloseTo(time, 5);
    expect(clock.toView(10, 20)).toBe(20);
  });

  it("maps a symmetric speed ramp with unchanged duration and midpoint in both directions", () => {
    const before = singleTrackTimeline("v_before", 20);
    const speedKeyframes = [0.5, 1.5, 0.5, 1.5, 0.5].map((speed, i) => ({ time: 5 * i, speed, ease: "linear" as const }));
    const working = { ...before, version: "v_head", tracks: before.tracks.map(track => ({
      ...track, clips: [makeMediaClip("med_1", 0, 20, 0, { speedKeyframes })],
    })) };
    for (const [view, head] of [[before, working], [working, before]] as const) {
      const clock = buildDisplayClock(view, head, 30)!;
      const map = makeTimeMap(view, head, 30);
      for (const time of [1, 3, 9, 10, 11, 17.25]) {
        const expected = map(time)!;
        expect(clock.sample(time)).toEqual({ time: expect.closeTo(expected, 5) });
        expect(clock.toView(expected)).toBeCloseTo(time, 5);
      }
    }
  });

  it("formats marked ranges in working time across kept footage and inside cuts", () => {
    const before = singleTrackTimeline("v_before", 120);
    const working = {
      ...applyOps(before, [
        { op: "rippleDelete", start: 60, end: 70 },
        { op: "rippleDelete", start: 10, end: 20 },
      ]),
      version: "v_head",
    };
    const dc = buildDisplayClock(before, working, 30)!;
    // Kept range [55..59] on before -> working [45..49]
    expect(formatDisplayRange(55, 59, dc)).toBe("0:45 – 0:49");
    // Exact cut range [60..70] -> both edges are working 0:50
    expect(formatDisplayRange(60, 70, dc)).toBe("0:50 – 0:50 +0:10.000");
    // Sub-cut range [60..60.3] -> distinct start and offset
    expect(formatDisplayRange(60, 60.3, dc)).toBe("0:50.000 – 0:50 +0:00.300");
  });

  it("keeps cut footage at its join where a card laid over the join runs on through it", () => {
    const before = singleTrackTimeline("v_before", 60);
    const cut = applyOps(before, [{ op: "rippleDelete", start: 10, end: 14 }]);
    const working = { ...cut, version: "v_head", tracks: [...cut.tracks, { ...cut.tracks[0]!, id: "card", clips: [makeMediaClip("card", 0, 20, 5, { id: "card" })] }] };
    const view = { ...putBackPassages(working, [{ base: before, removed: { start: 10, end: 14 }, at: 10 }], 30).timeline, version: "v_view" };
    const dc = buildDisplayClock(view, working, 30)!;
    expect(dc.sample(12)).toEqual({ time: expect.closeTo(10, 5), cutOffset: expect.closeTo(2, 5) });
    expect(dc.toDisplay(15)).toBeCloseTo(11, 5);
  });
});
