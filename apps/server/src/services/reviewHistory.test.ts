import { expect, it, vi } from "vitest";
import { buildThreads, threadTimeline } from "@scarlet/shared";
import { applyOps, Change, makeMediaClip, makeTrack, timelineFromKeepRanges, type TimelineOp } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { reviewTimelines } from "./timeline.js";

function history() {
  const base = timelineFromKeepRanges("project", "camera", [{ start: 0, end: 60 }]);
  base.version = "base";
  base.tracks.push(makeTrack("video", "B-roll", "broll"));
  const versions = [base], changes: Change[] = [];
  function save(id: string, op: TimelineOp, start: number, end = start) {
    const before = versions.at(-1)!;
    const after = { ...applyOps(before, [op]), version: id };
    changes.push(Change.parse({ id, threadId: id, projectId: "project", fromVersion: before.version, toVersion: id,
      author: { type: "agent", name: "Scarlet" }, state: "approved", description: id, createdAt: new Date(versions.length * 1000).toISOString(),
      timelineEdits: [{ label: id, range: { start, end } }], ops: [op] }));
    versions.push(after);
    return after;
  }
  save("first", { op: "addClip", trackId: "broll", clip: makeMediaClip("slides", 0, 8, 0, { id: "intro" }) }, 0, 8);
  save("second", { op: "addClip", trackId: "broll", clip: makeMediaClip("slides", 9, 19, 10, { id: "demo" }) }, 10, 20);
  const split = save("split", { op: "rippleDelete", start: 12, end: 14 }, 12);
  // Keep only the generated right half of the second overlay. A stale or missing split loses its row.
  const head = save("remove", { op: "removeClip", clipId: "demo" }, 10, 12);
  const threads = buildThreads({ changes, notes: [], tasks: [] });
  const links = versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
  const saved = new Map(versions.map(t => [t.version, t]));
  const get = vi.fn((_: string, id: string) => ({ timeline: saved.get(id) }));
  // Each timeline is larger than the decoded history cache accepts.
  const ctx = { repos: { versions: { get, cachedSize: () => 9 * 1024 * 1024 } } } as unknown as Ctx;
  const rows = (id: string, read: ReturnType<typeof reviewTimelines>) =>
    threadTimeline(threads.find(t => t.id === id)!, head, links, read, 30, [], changes);
  return { ctx, head, split, saved, get, rows };
}

it("traces a later split once for all review rows even after its timelines leave memory", () => {
  const { ctx, head, get, rows } = history();
  const read = reviewTimelines(ctx, "project", head);
  expect(rows("first", read)).toMatchObject([{ range: { start: 0, end: 8 } }]);
  expect(rows("second", read)).toMatchObject([{ range: { start: 12, end: 18 } }]);
  const reads = () => get.mock.calls.filter(([, id]) => id === "split").length;
  expect(reads()).toBe(1);
  // A new reader checks history afresh even when the project and change objects are the same.
  expect(rows("second", reviewTimelines(ctx, "project", head))).toMatchObject([{ range: { start: 12, end: 18 } }]);
  expect(reads()).toBe(2);
});

it("retries an incomplete split when the missing timeline becomes available", () => {
  const { ctx, head, split, saved, rows } = history();
  const read = reviewTimelines(ctx, "project", head);
  saved.delete("split");
  rows("first", read);
  saved.set("split", split);
  expect(rows("second", read)).toMatchObject([{ range: { start: 12, end: 18 } }]);
});
