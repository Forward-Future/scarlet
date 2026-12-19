// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { applyOps, crossfadeJoins, makeMediaClip, pictureSyncOps, putBackPassages, timelineFromKeepRanges, type Change, type MediaAsset, type Timeline, type TimeRange } from "@scarlet/timeline";
import type { ThreadEdit } from "@scarlet/shared";
import { appliedCutClock } from "../../lib/appliedCutPlayback";
import { cutAudition } from "../../lib/cutAudition";
import { api } from "../../lib/client";
import { editToPrepare, prepareCut } from "./usePrepareNextCut";

const project = "project";
const timeline = (version: string, kept: TimeRange[]) => ({ ...timelineFromKeepRanges(project, "camera", kept), version });
const before = timeline("before", [{ start: 0, end: 30 }]);
const removed = { start: 10, end: 12 };
const neighbor = { start: 8.5, end: 9 };
const edit = (spot: number, range: TimeRange, version = before.version): ThreadEdit => ({ changeId: "change", spot,
  label: "Take", range, beforeCut: { version, removed: range }, previous: [], check: "Check the join." });

afterEach(() => vi.restoreAllMocks());

it.each([false, true])("prepares the edited version only when it includes the neighboring removal (covered: %s)", async covered => {
  const after = timeline("after", [...(covered ? [{ start: 0, end: neighbor.start }, { start: neighbor.end, end: removed.start }]
    : [{ start: 0, end: removed.start }]), { start: removed.end, end: 30 }]);
  const change: Change = { id: "change", projectId: project, author: { name: "Scarlet", type: "scarlet" }, description: "Cut a take.",
    state: "approved", noteIds: [], ranges: [], renders: [], fromVersion: before.version, toVersion: after.version,
    ops: (covered ? [removed, neighbor] : [removed]).map(r => ({ op: "rippleDelete", ...r })) };
  const selected = edit(0, removed);
  const otherEdits = [selected, edit(1, neighbor), edit(2, { start: 12.5, end: 13 }, "different-version"),
    edit(3, { start: 22, end: 23 })];
  const target = editToPrepare(selected, change, otherEdits)!;
  expect(target.nearby).toEqual([neighbor]);
  vi.spyOn(api, "timeline").mockImplementation(async (_project, version) => ({ timeline: version === before.version ? before : after }));
  const prepare = vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  await prepareCut(project, 30, target, new AbortController().signal);
  expect(prepare.mock.calls.map(([, version, times]) => [version, times])).toEqual([
    ...(covered ? [["after", [8, 9.5, 12.5 - 1 / 30]]] : []), ["before", [8, 12, 10]],
  ]);
});

it("prepares the same neighboring cuts that will be heard in the extended tail", () => {
  const selected = edit(0, removed);
  const first = { start: 13, end: 19 };
  const second = { start: 20, end: 22 };
  const later = { start: 24, end: 25 };
  const target = editToPrepare(selected, undefined, [selected, edit(1, first), edit(2, second), edit(3, later)]);
  expect(target?.nearby).toEqual([first, second]);
});

it("prepares just the playable positions at an unaligned final frame", async () => {
  const prepare = vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  const signal = new AbortController().signal;
  const original = timeline("before", [{ start: 0, end: 10.01 }]);
  const cut = { start: 9, end: 10.005 };
  const edited = timeline("after", [{ start: 0, end: cut.start }, { start: cut.end, end: 10.01 }]);
  await prepareCut(project, 30, { cut, before: original, after: { version: edited, removed: [cut] } }, signal);
  // Each network attempt has its own signal so a parked read can restart.
  expect(prepare.mock.calls).toEqual([[project, edited.version, [7], expect.any(AbortSignal)],
    [project, original.version, [7, 9], expect.any(AbortSignal)]]);

  prepare.mockClear();
  const short = timeline("subframe", [{ start: 0, end: 0.01 }]);
  await prepareCut(project, 30, { cut: { start: 0.001, end: 0.009 }, before: short }, signal);
  expect(prepare).not.toHaveBeenCalled();
});

it("prepares a rebased applied cut on its saved version, including the changed placement before the listen", async () => {
  // The version the editor approved removed 2 seconds at the start while the pass waited,
  // then removed this cut. The pass's original proposal removed another call the editor skipped.
  const after = timeline("applied", [{ start: 2, end: removed.start }, { start: removed.end, end: 30 }]);
  const change: Change = { id: "change", projectId: project, author: { name: "Scarlet", type: "scarlet" }, description: "Take",
    state: "approved", noteIds: [], ranges: [], renders: [], fromVersion: before.version, toVersion: "staged", appliedOnto: "trimmed",
    appliedVersion: after.version, restoredCuts: [1], ops: [{ op: "rippleDelete", start: 21, end: 22 }, { op: "rippleDelete", ...removed }] };
  const selected = edit(0, removed);
  const target = editToPrepare(selected, change, [selected])!;
  const read = vi.spyOn(api, "timeline").mockImplementation(async (_project, version) => ({ timeline: version === before.version ? before : after }));
  const warm = vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  await prepareCut(project, 30, target, new AbortController().signal);
  expect(read.mock.calls.map(([, version]) => version)).toEqual([before.version, after.version]);
  expect(warm.mock.calls.map(([, version, times]) => [version, times])).toEqual([
    [after.version, [6, 8, 11 - 1 / 30]], [before.version, [8, 12, 10]],
  ]);
});

it("prepares an applied cut on the video as it runs now once a later batch has changed it, stepping over that batch's cut too", async () => {
  // This cut came out in the pass's first batch. A later batch took out the neighbor, which is a cut on another version.
  const batch = timeline("batch", [{ start: 0, end: removed.start }, { start: removed.end, end: 30 }]);
  const head = timeline("head", [{ start: 0, end: neighbor.start }, { start: neighbor.end, end: removed.start }, { start: removed.end, end: 30 }]);
  const change: Change = { id: "change", projectId: project, author: { name: "Scarlet", type: "scarlet" }, description: "Cut a take.",
    state: "approved", noteIds: [], ranges: [], renders: [], fromVersion: before.version, toVersion: batch.version,
    ops: [{ op: "rippleDelete", ...removed }] };
  const selected = edit(0, removed);
  const target = editToPrepare(selected, change, [selected, edit(1, neighbor, batch.version)],
    (made, from) => made && made.version !== head.version && from !== head.version ? { version: head.version } : made)!;
  expect(target.after?.version).toBe(head.version);
  vi.spyOn(api, "timeline").mockImplementation(async (_project, version) => ({ timeline: version === before.version ? before : version === head.version ? head : batch }));
  const prepare = vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  await prepareCut(project, 30, target, new AbortController().signal);
  // The batch's own version, which still has the neighbor in it, is never prepared or played for this cut.
  expect(prepare.mock.calls.map(([, version, times]) => [version, times])).toEqual([
    ["head", [8, 9.5, 12.5 - 1 / 30]], ["before", [8, 12, 10]],
  ]);
});

it("rejects a saved version that takes extra footage or leaves in a neighboring removal inside the listen", () => {
  const wanted = cutAudition(removed, "after", 30);
  const extra = timeline("extra", [{ start: 0, end: 8.5 }, { start: 9, end: 10 }, { start: 12, end: 30 }]);
  expect(appliedCutClock(before, extra, undefined, 30, removed, wanted)).toBeUndefined();
  const onlyThis = timeline("one", [{ start: 0, end: 10 }, { start: 12, end: 30 }]);
  const both = cutAudition(removed, "after", 30, { others: [{ start: 8.5, end: 9 }] });
  expect(appliedCutClock(before, onlyThis, undefined, 30, removed, both)).toBeUndefined();
  expect(appliedCutClock(before, extra, undefined, 30, removed, both)?.toMedia(13)).toBe(10.5);
});

it("plays the video as it is now when a later cut that meets this one took out a frame more at their edge", () => {
  // This cut and a later one that runs on from it are one removal in the video now, starting a frame earlier.
  const later = { start: 12, end: 20 };
  const now = timeline("now", [{ start: 0, end: 10 - 1 / 30 }, { start: 20, end: 30 }]);
  const listen = cutAudition(removed, "after", 30, { others: [later] });
  const clock = appliedCutClock(before, now, undefined, 30, removed, listen);
  expect(clock?.toMedia(21)).toBeCloseTo(11 - 1 / 30);
  // Two frames more is footage the video still had when the cut was made: that version keeps playing.
  const more = timeline("more", [{ start: 0, end: 10 - 2 / 30 }, { start: 20, end: 30 }]);
  expect(appliedCutClock(before, more, undefined, 30, removed, listen)).toBeUndefined();
});

it.each([1, 2])("plays After for a cut its revision made %s s longer, whose own steps are on the version before the revision", length => {
  // The row says all that both versions took, on the version before the first. The revision's steps say only what it took itself.
  const cut = { start: 10, end: 12 + length }, revision = [{ start: 10, end: 10 + length }];
  const now = timeline("revised", [{ start: 0, end: 10 }, { start: cut.end, end: 30 }]);
  const clock = appliedCutClock(before, now, revision, 30, cut, cutAudition(cut, "after", 30));
  expect(clock?.toMedia(cut.end + 1)).toBe(11);
  expect(clock?.toView(11)).toBe(cut.end + 1);
});

it.each([1, 2])("maps a replacement of %s seconds in the lead-in without moving the selected join", length => {
  const edited = timeline("replacement", [{ start: 0, end: 8.5 }, { start: 40, end: 40 + length }, { start: 9.5, end: 10 }, { start: 12, end: 30 }]);
  const clock = appliedCutClock(before, edited, undefined, 30, removed, cutAudition(removed, "after", 30));
  expect(clock?.toMedia(9)).toBe(8.5 + length / 2);
  expect(clock?.toView(8.5 + length / 2)).toBe(9);
  expect(clock?.toMedia(11)).toBe(9 + length);
});

it("keeps both clocks aligned when playing onward into a replacement beyond the audition", () => {
  const after = timeline("two-replacements", [{ start: 0, end: 8.5 }, { start: 40, end: 42 }, { start: 9.5, end: 10 },
    { start: 12, end: 20 }, { start: 60, end: 64 }, { start: 22, end: 30 }]);
  const clock = appliedCutClock(before, after, undefined, 30, removed, cutAudition(removed, "after", 30));
  expect(clock?.toMedia(9)).toBe(9.5);
  expect(clock?.toMedia(21)).toBe(21);
  expect(clock?.toView(22)).toBe(21.5);
});

it("restores the right source clock at a saved cut on the very first or last frame", () => {
  for (const [cut, after, join] of [
    [{ start: 0, end: 2 }, timeline("trim-start", [{ start: 2, end: 30 }]), 0],
    [{ start: 28, end: 30 }, timeline("trim-end", [{ start: 0, end: 28 }]), 28],
  ] as const) {
    const clock = appliedCutClock(before, after, undefined, 30, cut, cutAudition(cut, "after", 30));
    expect(clock?.toMedia((cut.start + cut.end) / 2)).toBe(join);
    expect(clock?.toView(join)).toBe(cut.end);
  }
});

it("keeps a verified join clock for an applied cut after a later picture-sync shift", () => {
  const media: MediaAsset[] = [{ id: "camera", kind: "video", name: "Cam", path: "cam.mp4", duration: 60, hasAudio: true }];
  const cut = { start: 10, end: 14 };
  const afterCut = crossfadeJoins(applyOps(before, [{ op: "rippleDelete", ...cut }]), media, [10], 0.067).timeline;
  const synced = { ...applyOps(afterCut, pictureSyncOps(afterCut, media, "camera", 0.2).ops), version: "synced" };
  const clock = appliedCutClock(before, synced, undefined, 30, cut, cutAudition(cut, "after", 30));
  expect(clock).toBeDefined();
  expect(clock?.toMedia(8)).toBeCloseTo(8, 5);
  expect(clock?.toMedia(12)).toBeCloseTo(10, 5);
  expect(clock?.toMedia(16)).toBeCloseTo(12, 5);
  expect(clock?.toView(10)).toBeCloseTo(14, 5);
});

it("ignores floating-point duplicate seam edges at a crossfaded 29.97fps cut", () => {
  const fps = 29.970077760785664;
  const media: MediaAsset[] = [{ id: "camera", kind: "video", name: "Cam", path: "cam.mp4", duration: 150, hasAudio: true }];
  const longBefore = timeline("long-before", [{ start: 0, end: 150 }]);
  // An earlier cut shifts this cut's `after` join by an irrational frame count, reproducing 1e-14 rounding drift at the seam.
  const earlier = { start: 40.207, end: 42.175 };
  const cut = { start: 91.15758797178312, end: 93.69345059471706 };
  const afterCuts = applyOps(longBefore, [{ op: "rippleDelete", ...cut }, { op: "rippleDelete", ...earlier }]);
  const joinAt = cut.start - (earlier.end - earlier.start);
  const crossfaded = { ...crossfadeJoins(afterCuts, media, [joinAt], 2 / fps).timeline, version: "long-after" };
  const clock = appliedCutClock(longBefore, crossfaded, undefined, fps, cut, cutAudition(cut, "after", 150));
  expect(clock).toBeDefined();
  expect(clock?.toMedia(cut.start - 1)).toBeCloseTo(joinAt - 1, 5);
  expect(clock?.toMedia((cut.start + cut.end) / 2)).toBeCloseTo(joinAt, 5);
  expect(clock?.toMedia(cut.end + 1)).toBeCloseTo(joinAt + 1, 5);
});

it("keeps an applied cut matched when an unrelated section elsewhere in the video was reordered", () => {
  const longBefore = timeline("reorder-before", [{ start: 0, end: 100 }]);
  const cut = { start: 30, end: 33 };
  // Move 80..90 to the front while keeping the cut at 30..33 intact later in the video.
  const reordered = timeline("reorder-after", [
    { start: 80, end: 90 },
    { start: 0, end: 30 },
    { start: 33, end: 80 },
    { start: 90, end: 100 },
  ]);
  const clock = appliedCutClock(longBefore, reordered, undefined, 30, cut, cutAudition(cut, "after", 100));
  expect(clock).toBeDefined();
  expect(clock?.toMedia(28)).toBeCloseTo(38, 5);
  expect(clock?.toMedia(31.5)).toBeCloseTo(40, 5);
  expect(clock?.toMedia(35)).toBeCloseTo(42, 5);
  expect(clock?.toView(40)).toBeCloseTo(33, 5);
});

it("ignores a neighboring cut that grazes the end of the audition window within half a frame", () => {
  const cut = { start: 10, end: 12 };
  const listen = cutAudition(cut, "after", 30); // ends at 15.0
  // Next cut starts 0.4 frames before listen.end: sub-frame rounding at the window edge should not break the clock.
  const after = timeline("grazed", [{ start: 0, end: 10 }, { start: 12, end: listen.end - 0.4 / 30 }, { start: 18, end: 30 }]);
  const clock = appliedCutClock(before, after, undefined, 30, cut, listen);
  expect(clock).toBeDefined();
  expect(clock?.toMedia(11)).toBeCloseTo(10, 5);
});

it("ignores a sub-millisecond seam sliver beside a cut when verifying After", () => {
  const cut = { start: 10, end: 12 };
  const beforeWithSliver: Timeline = {
    ...before,
    version: "before-sliver",
    tracks: [
      {
        ...before.tracks[0]!,
        clips: [
          makeMediaClip("camera", 0, 9.9995, 0),
          makeMediaClip("camera", 9.9995, 10, 9.9995),
          makeMediaClip("camera", 10, 12, 10),
          makeMediaClip("camera", 12, 30, 12),
        ],
      },
      {
        ...before.tracks[1]!,
        clips: [
          makeMediaClip("camera", 0, 9.9998, 0),
          makeMediaClip("camera", 12 - 0.0002, 12, 9.9998),
          makeMediaClip("camera", 10, 30, 10),
        ],
      },
    ],
  };
  const afterCut = timeline("after-sliver", [{ start: 0, end: 9.9995 }, { start: 12, end: 30 }]);
  const clock = appliedCutClock(beforeWithSliver, afterCut, undefined, 30, cut, cutAudition(cut, "after", 30));
  expect(clock).toBeDefined();
  expect(clock?.toMedia(9)).toBeCloseTo(9, 4);
  expect(clock?.toMedia(11)).toBeCloseTo(9.9995, 4);
  expect(clock?.toMedia(13)).toBeCloseTo(10.9995, 4);
});

it("plays After beside a cut whose footage a card was laid over, with another cut just before it", () => {
  const card = (clips: ReturnType<typeof makeMediaClip>[]) => ({ ...before.tracks[0]!, id: "card", clips });
  const now = timeline("card-after", [{ start: 0, end: 5 }, { start: 8, end: 9 }, { start: 10, end: 30 }]);
  now.tracks = [...now.tracks, card([makeMediaClip("card", 0, 10, 4, { id: "card" })])];
  // The video with both cuts' footage back: the card runs on through each, so its later seconds show twice.
  const { timeline: shown, removed: [first, second] } = putBackPassages(now, [
    { base: before, removed: { start: 5, end: 8 }, at: 5 }, { base: before, removed: { start: 9, end: 10 }, at: 6 }], 30);
  const view = { ...shown, version: "card-before" };
  const clock = appliedCutClock(view, now, undefined, 30, second!, cutAudition(second!, "after", 30, { others: [first!] }));
  expect(clock).toBeDefined();
  expect(clock?.toMedia(second!.start + 0.5)).toBeCloseTo(6, 4);
});

it("plays After where the footage after a cut starts a few milliseconds off what its earlier version played", () => {
  const was = timeline("off-grid-before", [{ start: 0, end: 12 }, { start: 12.005, end: 30 }]);
  const cut = { start: 10, end: 12 }, next = { start: 13.995, end: 15.995 };
  const after = timeline("off-grid-after", [{ start: 0, end: 10 }, { start: 12, end: 14 }, { start: 16, end: 30 }]);
  const clock = appliedCutClock(was, after, undefined, 30, cut, cutAudition(cut, "after", 29.995, { others: [next] }));
  expect(clock).toBeDefined();
  expect(clock?.toMedia(11)).toBeCloseTo(10, 2);
});
