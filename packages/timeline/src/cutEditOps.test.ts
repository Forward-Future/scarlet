import { describe, expect, it } from "vitest";
import { applyOps } from "./ops.js";
import { expandCutEdits } from "./cutEditOps.js";
import { crossfadeJoins } from "./joinCrossfade.js";
import { adjustCut, putBackCut } from "./putBack.js";
import { emptyTimeline, makeMediaClip } from "./builders.js";
import { clipEnd, timelineDuration } from "./time.js";

const FPS = 30;

function multiTrackFixture() {
  const tl = emptyTimeline("prj_cut_ops");
  // Video + synced audio with two cuts: [10..12] removed at t=10, and [18..20] removed at t=16.
  tl.tracks[0]!.clips = [
    makeMediaClip("cam", 0, 10, 0),
    makeMediaClip("cam", 12, 18, 10),
    makeMediaClip("cam", 20, 30, 16),
  ];
  tl.tracks[1]!.clips = [
    makeMediaClip("mic", 0, 10, 0),
    makeMediaClip("mic", 12, 18, 10),
    makeMediaClip("mic", 20, 30, 16),
  ];
  tl.markers.push({ id: "mk1", time: 18, kind: "note", text: "after both cuts", resolved: false });
  return crossfadeJoins(tl, undefined, [], 2 / FPS).timeline;
}

describe("expandCutEdits", () => {
  it("restores a cut across synced tracks with crossfades and markers matching putBackCut", () => {
    const before = multiTrackFixture();
    const { ops, edits } = expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 10 }]);
    const applied = applyOps(before, ops as Parameters<typeof applyOps>[1]);
    const direct = putBackCut(before, 10, 2, FPS)!;

    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ op: "restoreCut", at: 10, shift: 2, restored: true, range: { start: 10, end: 12 } });
    expect(applied.tracks).toEqual(direct.tracks);
    expect(applied.markers).toEqual(direct.markers);
    expect(timelineDuration(applied)).toBeCloseTo(timelineDuration(before) + 2, 5);
  });

  it("handles multiple restoreCut ops in one call using base-version times in either order", () => {
    const before = multiTrackFixture();
    const asc = expandCutEdits(before, undefined, FPS, [
      { op: "restoreCut", at: 10 },
      { op: "restoreCut", at: 16 },
    ]);
    const desc = expandCutEdits(before, undefined, FPS, [
      { op: "restoreCut", at: 16 },
      { op: "restoreCut", at: 10 },
    ]);
    const tlAsc = applyOps(before, asc.ops as Parameters<typeof applyOps>[1]);
    const tlDesc = applyOps(before, desc.ops as Parameters<typeof applyOps>[1]);

    // Both cuts restored -> single unbroken clip [0..30] on each track.
    for (const tl of [tlAsc, tlDesc]) {
      expect(tl.tracks[0]!.clips).toHaveLength(1);
      expect(tl.tracks[1]!.clips).toHaveLength(1);
      expect(timelineDuration(tl)).toBeCloseTo(30, 5);
      expect(tl.markers[0]!.time).toBeCloseTo(22, 5);
    }
  });

  it("finds a join by its base time after a ripple earlier in the same save moved it", () => {
    const before = multiTrackFixture();
    const { ops, edits } = expandCutEdits(before, undefined, FPS, [
      { op: "rippleDelete", start: 2, end: 3 },
      { op: "restoreCut", at: 16 },
    ]);
    const applied = applyOps(before, ops as Parameters<typeof applyOps>[1]);
    const direct = putBackCut(applyOps(before, [{ op: "rippleDelete", start: 2, end: 3 }]), 15, 2, FPS)!;
    const noIds = (tl: typeof before) => tl.tracks.map(t => t.clips.map(({ id: _id, ...clip }) => clip));
    expect(noIds(applied)).toEqual(noIds(direct));
    expect(edits[0]).toMatchObject({ op: "restoreCut", at: 15, range: { start: 15, end: 17 } });
    // A gap opened before it moves it the other way, and a ripple after it moves where it's reported.
    const gap = expandCutEdits(before, undefined, FPS, [{ op: "rippleInsertGap", at: 2, duration: 1 }, { op: "restoreCut", at: 10 }]);
    expect(gap.edits[0]).toMatchObject({ at: 11, range: { start: 11, end: 13 } });
    const after = expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 16 }, { op: "rippleDelete", start: 2, end: 3 }]);
    expect(after.edits[0]).toMatchObject({ range: { start: 15, end: 17 } });
  });

  it("adjusts cut edges by deltaStart/deltaEnd and sourceOut/sourceIn, matching adjustCut", () => {
    const before = multiTrackFixture();
    const byDelta = expandCutEdits(before, undefined, FPS, [{ op: "adjustCut", at: 10, deltaStart: 0.5, deltaEnd: -0.5 }]);
    const bySource = expandCutEdits(before, undefined, FPS, [{ op: "adjustCut", at: 10, sourceOut: 10.5, sourceIn: 11.5 }]);
    const tlDelta = applyOps(before, byDelta.ops as Parameters<typeof applyOps>[1]);
    const tlSource = applyOps(before, bySource.ops as Parameters<typeof applyOps>[1]);
    const direct = adjustCut(before, 10, 2, 0.5, -0.5, FPS)!;

    expect(tlDelta.tracks).toEqual(direct.tracks);
    expect(tlSource.tracks).toEqual(direct.tracks);
    expect(timelineDuration(tlDelta)).toBeCloseTo(timelineDuration(before) + 1, 5);
    expect(byDelta.edits[0]).toMatchObject({ op: "adjustCut", at: 10.5, shift: 1 });
  });

  it("snaps slight rounding on `at` and reports the nearest join when no cut is at `at`", () => {
    const before = multiTrackFixture();
    // 10.01 is within tolerance of the join at 10.0.
    const { ops } = expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 10.01 }]);
    const restored = applyOps(before, ops as Parameters<typeof applyOps>[1]);
    expect(clipEnd(restored.tracks[0]!.clips[0]!)).toBeCloseTo(18, 5);

    // A check gives a join by where its incoming sound starts, half the crossfade early and rounded: a frame of
    // tolerance missed that by a hair, and two tries went on reading the right time back out of the refusal.
    for (const frames of [2, 6]) {
      const tl = crossfadeJoins(before, undefined, [10, 16], frames / FPS).timeline;
      const heard = 10 - frames / 2 / FPS;
      expect(tl.tracks.flatMap(t => t.clips).some(c => Math.abs(c.timelineIn - heard) < 1e-6)).toBe(true);
      const { edits } = expandCutEdits(tl, undefined, FPS, [{ op: "restoreCut", at: Math.floor(heard * 1000) / 1000 }]);
      expect(edits[0]).toMatchObject({ at: 10, restored: true });
    }

    expect(() => expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 13 }]))
      .toThrow(/No cut join at 13\.00 s\. The nearest cut join is at 10\.000 s\./);
  });
});
