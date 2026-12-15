import type { Task } from "@scarlet/shared";
import { applyOps, emptyTimeline, makeMediaClip, type Timeline, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import { expect, it } from "vitest";
import type { Ctx } from "../context.js";
import { guardReviewRepair } from "./reviewRepair.js";

function footage() {
  const reviewed = emptyTimeline("demo");
  reviewed.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0)];
  return reviewed;
}

function proposal(reviewed: Timeline, before: Timeline, at: number, pictureScope?: TimeRange[]) {
  const ctx = { repos: {
    versions: { get: () => ({ timeline: reviewed }) },
    projects: { header: () => ({ settings: { fps: 30 } }) },
  } } as unknown as Ctx;
  const task = { projectId: reviewed.projectId, changeIds: [], context: { reviewRepair: {
    reviewId: "check", version: reviewed.version, pictureScope, asked: "Add graphics", answers: [],
    findings: [{ start: at, check: "Check the picture here." }],
  } } } as Task;
  return (ops: TimelineOp[], fullTimeline = false) =>
    guardReviewRepair(ctx, task, before.version, before, applyOps(before, ops), fullTimeline ? undefined : ops);
}

function repair(...args: Parameters<typeof proposal>) {
  const check = proposal(...args);
  return (start: number, end: number, fullTimeline = false) => check([{ op: "rippleDelete", start, end }], fullTimeline);
}

it("clips repair handles to the marked picture range, preserving handles on an unmarked pass", () => {
  const tl = footage();
  const scope = [{ start: 21, end: 55 }];
  const cut = repair(tl, tl, 54.9, scope);
  expect(() => cut(54.5, 55)).not.toThrow();
  expect(() => cut(54.5, 55.5)).toThrow(/reported passages/);
  expect(() => cut(56, 56.5, true)).toThrow(/reported passages/);
  expect(() => repair(tl, tl, 55, scope)(54.5, 55)).toThrow(/reported passages/);
  expect(() => repair(tl, tl, 54.9)(56, 56.5)).not.toThrow();
});

it("matches a rounded finding to its exact placement without reaching another use of the source", () => {
  const tl = footage();
  const start = 21 + 1 / 30;
  const cut = repair(tl, tl, 21.033, [{ start, end: 22 }, { start: 23, end: 25 }]);
  expect(() => cut(start, 21.5)).not.toThrow();
  expect(() => cut(21.033, 21.5)).toThrow(/reported passages/);
  expect(() => cut(23, 23.5)).toThrow(/reported passages/);
});

it("carries the marked edge with the footage after an earlier repair", () => {
  const tl = footage();
  const before = applyOps(tl, [{ op: "rippleDelete", start: 0, end: 5 }]);
  before.version = "later";
  const cut = repair(tl, before, 54.9, [{ start: 21, end: 55 }]);
  expect(() => cut(49.5, 50)).not.toThrow();
  expect(() => cut(50, 50.5)).toThrow(/reported passages/);
});

it("does not move a repair from a deleted placement onto another copy of the footage", () => {
  const tl = footage();
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 10, 0), makeMediaClip("camera", 0, 10, 10)];
  const before = applyOps(tl, [{ op: "rippleDelete", start: 0, end: 10 }]);
  before.version = "later";
  const cut = repair(tl, before, 2, [{ start: 1, end: 4 }]);
  expect(() => cut(2, 2.5)).toThrow(/reported passages/);
});

const card = (at: number, length = 2): TimelineOp => ({
  op: "addClip", trackId: "v1", clip: makeMediaClip("exhibit", 0, length, at),
});

it("follows the middle passage after two saves restore the original duration", () => {
  const reviewed = footage();
  const before = applyOps(reviewed, [
    { op: "rippleDelete", start: 21, end: 22 }, { op: "rippleInsertGap", at: 51, duration: 1 },
  ]);
  before.version = "later";
  const ctx = { repos: {
    versions: { get: () => ({ timeline: reviewed }) },
    changes: { get: (id: string) => ({ taskId: "task", state: "approved", autoApplied: true,
      appliedVersion: id === "cut" ? "shorter" : "later", appliedOnto: id === "cut" ? reviewed.version : "shorter" }) },
    projects: { header: () => ({ settings: { fps: 30 } }) },
  } } as unknown as Ctx;
  const task = { id: "task", projectId: reviewed.projectId, changeIds: ["cut", "gap"], context: { reviewRepair: {
    version: reviewed.version, pictureScope: [{ start: 21, end: 55 }],
    findings: [21, 34, 53].map(start => ({ start, end: start + 1, check: "Check this passage." })),
  } } } as Task;
  const place = (at: number) => guardReviewRepair(ctx, task, before.version, before, applyOps(before, [card(at, 1)]));
  expect(() => place(30)).not.toThrow();
  expect(() => place(37)).toThrow(/reported passages/);
});

it.each([false, true])("checks the whole visual change, including both ends of a move (full timeline %s)", full => {
  const tl = footage();
  const overlay = makeMediaClip("exhibit", 0, 2, 53);
  tl.tracks[0]!.clips.push(overlay);
  const check = proposal(tl, tl, 54, [{ start: 21, end: 55 }]);
  const move = (timelineIn: number): TimelineOp => ({ op: "moveClip", clipId: overlay.id, timelineIn });
  expect(() => check([move(51)], full)).not.toThrow();
  expect(() => check([move(56)], full)).toThrow(/reported passages/);
  expect(() => check([card(54)], full)).toThrow(/reported passages/);
  expect(() => check([card(50)], full)).toThrow(/reported passages/);
  expect(() => check([card(51), card(56)], full)).toThrow(/reported passages/);
  expect(() => check([card(58, 4)], full)).toThrow(/reported passages/);
  // Even a disabled clip can extend the exported video with blank frames.
  const tail = makeMediaClip("unused", 0, 2, 60, { enabled: false });
  expect(() => check([{ op: "addClip", trackId: "v1", clip: tail }], full)).toThrow(/reported passages/);
  expect(() => check([{ op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 51, 53, 60) }], full)).toThrow(/reported passages/);
  expect(() => check([{ op: "updateClip", clipId: overlay.id, patch: { opacity: 0.5 } }], full)).not.toThrow();
  expect(() => check([{ op: "updateTrack", trackId: "v1", patch: { hidden: true } }], full)).toThrow(/reported passages/);
});

it.each([false, true])("allows a local reframe but not one spanning protected footage (full timeline %s)", full => {
  const tl = footage();
  const check = proposal(tl, tl, 34, [{ start: 21, end: 55 }]);
  const raw = tl.tracks[0]!.clips[0]!.id;
  const reframe = (clipId: string): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { x: 0.1 } } });
  expect(() => check([reframe(raw)], full)).toThrow(/reported passages/);
  expect(() => check([
    { op: "splitClip", clipId: raw, at: 33, newClipId: "middle" },
    { op: "splitClip", clipId: "middle", at: 36, newClipId: "last" },
    reframe("middle"),
  ], full)).not.toThrow();
  expect(() => proposal(tl, tl, 34)([reframe(raw)], full)).not.toThrow();
});

it.each([false, true])("keeps visual repairs on the reviewed footage after a ripple (full timeline %s)", full => {
  const tl = footage();
  const before = applyOps(tl, [{ op: "rippleDelete", start: 0, end: 5 }]);
  before.version = "later";
  const check = proposal(tl, before, 54, [{ start: 21, end: 55 }]);
  expect(() => check([card(48)], full)).not.toThrow();
  expect(() => check([card(53)], full)).toThrow(/reported passages/);
  const cut: TimelineOp = { op: "rippleDelete", start: 46, end: 47 };
  expect(() => check([cut, card(47)], full)).not.toThrow();
  expect(() => check([cut, card(48)], full)).toThrow(/reported passages/);
  const gap = (at: number): TimelineOp => ({ op: "rippleInsertGap", at, duration: 1 });
  expect(() => check([gap(48), card(48, 1)], full)).not.toThrow();
  expect(() => check([gap(54)], full)).toThrow(/reported passages/);
});

it("keeps a new shot inserted since the review out of the repair", () => {
  const tl = footage();
  const before = applyOps(tl, [{ op: "rippleInsertGap", at: 34, duration: 1 }, card(34, 1)]);
  before.version = "later";
  const check = proposal(tl, before, 34, [{ start: 21, end: 55 }]);
  expect(() => check([card(32)], true)).not.toThrow();
  expect(() => check([card(33)], true)).toThrow(/reported passages/);
  expect(() => check([card(35)], true)).not.toThrow();
});

it("keeps questions attached to the reviewed passage and lets existing markers follow a cut", () => {
  const tl = footage();
  tl.markers.push({ id: "chapter", time: 58, text: "Credits", kind: "chapter", resolved: false });
  const check = proposal(tl, tl, 54, [{ start: 21, end: 55 }]);
  const question = (time: number): TimelineOp => ({
    op: "addMarker", marker: { id: "question", time, text: "Which exhibit?", kind: "todo", resolved: false },
  });
  expect(() => check([question(52)])).not.toThrow();
  expect(() => check([question(55)])).toThrow(/reported passages/);
  expect(() => check([{ op: "updateMarker", markerId: "chapter", patch: { time: 52 } }], true)).toThrow(/reported passages/);
  expect(() => check([{ op: "rippleDelete", start: 52, end: 53 }], true)).not.toThrow();
});

it.each([false, true])("separates an overlay change from a ripple through it (full timeline %s)", full => {
  const tl = footage();
  const scope = [{ start: 31, end: 37 }];
  const withCard = applyOps(tl, [card(32, 4)]);
  const overlay = withCard.tracks[0]!.clips.find(c => c.timelineIn === 32)!;
  expect(() => proposal(withCard, withCard, 34, scope)([
    { op: "removeClip", clipId: overlay.id }, { op: "rippleDelete", start: 33, end: 34 },
  ], full)).not.toThrow();
  const check = proposal(tl, tl, 34, scope);
  const gap: TimelineOp = { op: "rippleInsertGap", at: 33, duration: 1 };
  expect(() => check([gap, card(32, 4)], full)).not.toThrow();
  expect(() => check([gap, card(30, 6)], full)).toThrow(/reported passages/);
});

it.each([false, true])("follows the reviewed shot when two interior scenes trade places (full timeline %s)", full => {
  const tl = footage();
  const shots = [[0, 32], [32, 36], [36, 40], [40, 44], [44, 60]] as const;
  tl.tracks[0]!.clips = shots.map(([start, end]) => makeMediaClip("camera", start, end, start, { id: "at" + start }));
  const before = applyOps(tl, [
    { op: "moveClip", clipId: "at32", timelineIn: 40 },
    { op: "moveClip", clipId: "at40", timelineIn: 32 },
  ]);
  before.version = "later";
  const check = proposal(tl, before, 34, [{ start: 31, end: 37 }]);
  expect(() => check([{ op: "rippleDelete", start: 33, end: 34 }], full)).toThrow(/reported passages/);
  expect(() => check([card(33)], full)).toThrow(/reported passages/);
  expect(() => check([card(41)], full)).not.toThrow();
  expect(() => check([{ op: "rippleDelete", start: 41, end: 42 }], full)).not.toThrow();
});

it("keeps the surviving part of a handle after a trim through its edge", () => {
  const tl = footage();
  const before = applyOps(tl, [{ op: "rippleDelete", start: 30.75, end: 31.25 }]);
  before.version = "later";
  const check = proposal(tl, before, 34, [{ start: 31, end: 37 }]);
  expect(() => check([card(33, 1)])).not.toThrow();
  expect(() => check([card(30.7, 1)], true)).toThrow(/reported passages/);
  expect(() => check([card(35.5, 1)], true)).not.toThrow();
});

it("keeps a fractional placement separate from its neighbor on either review clock", () => {
  const tl = footage();
  const start = 10.00078;
  const previous = makeMediaClip("opening", 0, start - 0.00008, 0);
  const next = makeMediaClip("second", 0, 2, start);
  tl.tracks.push({ ...tl.tracks[0]!, id: "titles", clips: [previous, next] });
  for (const cue of [start, +start.toFixed(3)]) {
    const check = proposal(tl, tl, cue, [{ start, end: start + 2 }]);
    expect(() => check([{ op: "updateClip", clipId: next.id, patch: { opacity: 0.8 } }])).not.toThrow();
    expect(() => check([{ op: "updateClip", clipId: previous.id, patch: { opacity: 0.8 } }])).toThrow(/reported passages/);
  }
});
