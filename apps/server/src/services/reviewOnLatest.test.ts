import { expect, it, vi } from "vitest";
import type { ThreadEdit } from "@scarlet/shared";
import { timelineFromKeepRanges, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { reviewOnLatest } from "./reviewOnLatest.js";

const FPS = 30;
const version = (id: string, kept: [number, number][]): Timeline =>
  ({ ...timelineFromKeepRanges("project", "camera", kept.map(([start, end]) => ({ start, end }))), version: id });

function setUp(...saved: Timeline[]) {
  const versions = new Map(saved.map(t => [t.version!, t]));
  const insert = vi.fn((row: { version: string; timeline: Timeline }) => { versions.set(row.version, row.timeline); return row; });
  const log = vi.fn();
  const ctx = { log, repos: { versions: { get: (_: string, v: string) => versions.has(v) ? { timeline: versions.get(v) } : undefined, insert } } } as unknown as Ctx;
  return { ctx, insert, log, read: (v: string) => versions.get(v) };
}
const cut = (spot: number, at: number, before: string, start: number, end: number): ThreadEdit =>
  ({ changeId: "pass", spot, label: "Cut", range: { start: at, end: at }, at, previous: [], beforeCut: { version: before, removed: { start, end } } });
const played = (timeline: Timeline, at: { start: number; end: number }) => timeline.tracks[0]!.clips.flatMap(c =>
  c.kind === "media" && c.timelineIn <= at.start + 1e-6 && c.timelineIn + c.sourceOut - c.sourceIn >= at.end - 1e-6
    ? [[at.start, at.end].map(t => Math.round((c.sourceIn + t - c.timelineIn) * 1000) / 1000)] : []);

it("shows a cut's whole footage after the shot beside it was lengthened", () => {
  const whole = version("whole", [[0, 60]]), once = version("once", [[0, 5], [8, 60]]);
  // 9–10 s came out next, and then the shot between the two cuts was started 0.2 s sooner.
  const head = version("head", [[0, 5], [7.8, 9], [10, 60]]);
  const { ctx, insert, log, read } = setUp(whole, once, head);
  const edits = [cut(0, 5, "whole", 5, 8), cut(1, 6.2, "once", 6, 7)];
  const shown = reviewOnLatest(ctx, "project", head, FPS, edits, read);
  expect(log).not.toHaveBeenCalled();
  const { version: at, removed } = shown[1]!.beforeCut!;
  // On the latest video, where both cuts' footage is back, and not on the version before it.
  expect(removed.start).toBeCloseTo(9);
  expect(shown[1]!.savedCut).toEqual(edits[1]!.beforeCut);
  expect(removed.end - removed.start).toBeCloseTo(1);
  expect(played(read(at)!, removed)).toEqual([[9, 10]]);
  // Asked again, nothing is worked out or saved again.
  const saves = insert.mock.calls.length;
  expect(reviewOnLatest(ctx, "project", head, FPS, edits, read)).toEqual(shown);
  expect(insert.mock.calls.length).toBe(saves);
});

it("leaves a cut on its own version's clock while the video round it only lost footage", () => {
  const whole = version("whole-2", [[0, 60]]), head = version("head-2", [[0, 5], [8, 30], [31, 60]]);
  const { ctx, read } = setUp(whole, head);
  const edits = [cut(0, 5, "whole-2", 5, 8), cut(1, 27, "whole-2", 30, 31)];
  expect(reviewOnLatest(ctx, "project", head, FPS, edits, read).map(e => e.beforeCut!.removed)).toEqual(edits.map(e => e.beforeCut!.removed));
});
