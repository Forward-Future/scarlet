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

function repair(reviewed: Timeline, before: Timeline, at: number, pictureScope?: TimeRange[]) {
  const ctx = { repos: {
    versions: { get: () => ({ timeline: reviewed }) },
    projects: { header: () => ({ settings: { fps: 30 } }) },
  } } as unknown as Ctx;
  const task = { projectId: reviewed.projectId, context: { reviewRepair: {
    reviewId: "check", version: reviewed.version, pictureScope, asked: "Add graphics", answers: [],
    findings: [{ start: at, check: "Check the picture here." }],
  } } } as Task;
  return (start: number, end: number, fullTimeline = false) => {
    const ops: TimelineOp[] = [{ op: "rippleDelete", start, end }];
    guardReviewRepair(ctx, task, before.version, before, applyOps(before, ops), fullTimeline ? undefined : ops);
  };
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
