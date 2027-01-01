import { describe, expect, it } from "vitest";
import { applyOps, crossfadeJoins, pictureSyncOps, timelineFromKeepRanges, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { besides, removedSince } from "./removedSince";

const clip = (id: string, timelineIn: number, sourceIn: number, sourceOut: number) => ({
  id, kind: "media" as const, mediaId: "med_a", timelineIn, sourceIn, sourceOut, speed: 1, opacity: 1, volume: 1, enabled: true, effects: [],
});
const base = {
  version: "v1", projectId: "prj", name: "Cut", markers: [], background: "#000", createdAt: "2026-11-13T00:00:00.000Z",
  tracks: [
    { id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips: [clip("a", 0, 100, 160)] },
    { id: "a1", kind: "audio", name: "A1", muted: false, hidden: false, clips: [clip("b", 0, 100, 160)] },
  ],
} as unknown as Timeline;

describe("removedSince", () => {
  it("answers each asker for itself, and anew for another version", () => {
    const now = applyOps(base, [{ op: "rippleDelete", start: 10, end: 12 }]);
    const later = applyOps(base, [{ op: "rippleDelete", start: 30, end: 33 }]);
    const first = removedSince(base, now, 30);
    first[0]!.removed.end = 99;
    first.pop();
    expect(removedSince(base, now, 30)).toEqual([{ removed: { start: 10, end: 12 }, at: 10 }]);
    expect(removedSince(base, later, 30)).toEqual([{ removed: { start: 30, end: 33 }, at: 30 }]);
    expect(removedSince(base, now, 30)).toEqual([{ removed: { start: 10, end: 12 }, at: 10 }]);
  });

  it("finds every passage a later version jumps over, in the earlier clock, with its join", () => {
    const now = applyOps(base, [
      { op: "rippleDelete", start: 40, end: 45 },
      { op: "rippleDelete", start: 20, end: 22.5 },
      { op: "rippleDelete", start: 0, end: 1 },
    ]);
    expect(removedSince(base, now, 30).map(r => [r.removed.start, r.removed.end, r.at])).toEqual([
      [0, 1, 0], [20, 22.5, 19], [40, 45, 36.5],
    ]);
  });

  it("finds a passage taken off the end, and nothing when the versions hold the same footage", () => {
    const now = applyOps(base, [{ op: "rippleDelete", start: 55, end: 60 }]);
    expect(removedSince(base, now, 30).map(r => r.removed)).toEqual([{ start: 55, end: 60 }]);
    expect(removedSince(base, { ...base, version: "v2" }, 30)).toEqual([]);
  });

  it("produces no ghost sliver next to an applied cut after a later picture-sync shift", () => {
    const media: MediaAsset[] = [{ id: "med_a", kind: "video", name: "Cam", path: "cam.mp4", duration: 120, hasAudio: true }];
    const before = crossfadeJoins(timelineFromKeepRanges("prj", "med_a", [{ start: 0, end: 40 }, { start: 45, end: 100 }]), media, [40], 0.067).timeline;
    const appliedCut = { start: 10, end: 22 };
    const afterCut = crossfadeJoins(applyOps(before, [{ op: "rippleDelete", ...appliedCut }]), media, [10], 0.067).timeline;
    const synced = applyOps(afterCut, pictureSyncOps(afterCut, media, "med_a", 0.2).ops);

    const removals = removedSince(before, synced, 30);
    expect(removals).toHaveLength(1);
    expect(removals[0]!.removed.start).toBeCloseTo(10, 5);
    expect(removals[0]!.removed.end).toBeCloseTo(22, 5);
    expect(removals[0]!.at).toBeCloseTo(10, 5);
    expect(besides(removals, [appliedCut], 30)).toEqual([]);
  });
});

describe("removedSince with footage in another order", () => {
  it("reads only what each join left out when a later take was moved to the front, not everything before it", () => {
    // The first cut opened at 10 and skipped 160–170; a later save played the second opening (170–177) first.
    const recording = timelineFromKeepRanges("prj", "med_a", [{ start: 0, end: 300 }]);
    const now = timelineFromKeepRanges("prj", "med_a", [{ start: 170, end: 177 }, { start: 30, end: 160 }, { start: 180, end: 300 }]);
    expect(removedSince(recording, now, 30).map(r => [r.removed.start, r.removed.end, r.at])).toEqual([
      [0, 30, 0], [160, 170, 137]]);
  });
});

describe("besides", () => {
  it("checks only nearby cuts in a long pass, including a non-overlapping cut shifted by a full second", () => {
    const gaps = Array.from({ length: 300 }, (_, i) => ({ at: i * 4, removed: { start: i * 5 + 1, end: i * 5 + 1.25 } }));
    let reads = 0;
    const shown = gaps.map(({ at, removed }) => ({ at, removed: {
      get start() { reads++; return removed.start - 1; }, end: removed.end - 1,
    } })).reverse();
    expect(besides(gaps, shown, 30)).toEqual([]);
    expect(reads).toBeLessThan(gaps.length * 10);
  });

  it("leaves out the passages already shown, and the slivers they leave", () => {
    const removals = [{ removed: { start: 10, end: 20 }, at: 10 }, { removed: { start: 30, end: 31 }, at: 20 }];
    expect(besides(removals, [{ start: 12, end: 19.95 }, { start: 30, end: 31 }], 30)).toEqual([
      { removed: { start: 10, end: 12 }, at: 10 },
    ]);
  });

  it("drops sync-shifted duplicates of an already-shown cut so no ghost sliver sits beside its edge", () => {
    // Lip-sync shifted the video track +0.20 s, so `removedSince` sees the same 10 s cut at 340.95 as [513.55..523.72]
    // instead of [513.35..523.52]. Neither with nor without `at` should that leave a 0.20 s ghost sliver at 523.52.
    const shifted = [{ removed: { start: 513.5462, end: 523.7231 }, at: 340.9543 }];
    expect(besides(shifted, [{ removed: { start: 513.346, end: 523.5229 }, at: 340.9543 }], 29.97)).toEqual([]);
    expect(besides(shifted, [{ start: 513.346, end: 523.5229 }], 29.97)).toEqual([]);
    // A genuinely longer cut at the same join (not just a rigid sync shift) still surfaces the extra removed stretch.
    const extended = [{ removed: { start: 513.5462, end: 526.7231 }, at: 340.9543 }];
    expect(besides(extended, [{ removed: { start: 513.346, end: 523.5229 }, at: 340.9543 }], 29.97)).toEqual([
      { removed: { start: 523.5229, end: 526.7231 }, at: 340.9543 },
    ]);
    // Separate nearby cuts (different length at a shared join, or disjoint equal-length cuts without `at`) stay visible.
    expect(besides([{ removed: { start: 8.5, end: 9.5 }, at: 8.5 }], [{ removed: { start: 10, end: 12.4 }, at: 8.5 }], 30)).toEqual([
      { removed: { start: 8.5, end: 9.5 }, at: 8.5 },
    ]);
    expect(besides([{ removed: { start: 10.3, end: 10.5 }, at: 10.1 }], [{ start: 10, end: 10.2 }], 30)).toEqual([
      { removed: { start: 10.3, end: 10.5 }, at: 10.1 },
    ]);
  });
});
