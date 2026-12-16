import { expect, it, vi } from "vitest";
import type { ThreadEdit } from "@scarlet/shared";
import { makeMediaClip, reviewCopy, timelineFromKeepRanges, type Effect, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { reviewTimelines } from "./timeline.js";
import { reviewOnLatest } from "./reviewOnLatest.js";

const FPS = 30;
const version = (id: string, kept: [number, number][]): Timeline =>
  ({ ...timelineFromKeepRanges("project", "camera", kept.map(([start, end]) => ({ start, end }))), version: id });

function setUp(...saved: Timeline[]) {
  const versions = new Map(saved.map(t => [t.version!, t]));
  const insert = vi.fn((row: { version: string; timeline: Timeline }) => { versions.set(row.version, row.timeline); return row; });
  const log = vi.fn();
  const ctx = { log, repos: { versions: { get: (_: string, v: string) => versions.has(v) ? { timeline: versions.get(v) } : undefined,
    ids: () => new Set(versions.keys()), insert } } } as unknown as Ctx;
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

it("carries latest master and track audio effects onto fallback Before review versions when reviewCopy cannot rebuild the clock", () => {
  const base = version("sound-base", [[0, 20], [20, 60]]);
  // Later edit cuts 5–8 s AND speeds up the 20–60 s clip so reviewCopy cannot keep base's clock,
  // while the cut at 5 s still lines up on base's clock. Audio cleanup + leveling were added after the cut.
  const head = version("sound-head", [[0, 5], [8, 20], [20, 60]]);
  const retimed = head.tracks[0]!.clips[2]!;
  if (retimed.kind === "media") retimed.speed = 2;
  expect(reviewCopy(base, head, FPS)).toBeUndefined();

  const trackAudio: Effect[] = [
    { type: "eq", params: { lowCut: 80 }, enabled: true },
    { type: "loudnorm", params: { i: -14, lra: 11, tp: -1.5 }, enabled: true },
  ];
  const masterAudio: Effect[] = [{ type: "limiter", params: { limitDb: -1 }, enabled: true }];
  head.tracks[0]!.effects = trackAudio;
  head.audioEffects = masterAudio;

  const { ctx, insert, log, read } = setUp(base, head);
  const edits = [cut(0, 5, "sound-base", 5, 8)];
  const shown = reviewOnLatest(ctx, "project", head, FPS, edits, read);
  expect(log).not.toHaveBeenCalled();

  const before = shown[0]!.beforeCut!;
  expect(before.version).not.toBe("sound-base");
  expect(before.removed).toEqual({ start: 5, end: 8 });
  expect(shown[0]!.savedCut).toEqual(edits[0]!.beforeCut);

  const reviewTimeline = read(before.version)!;
  expect(reviewTimeline.tracks[0]!.clips).toEqual(base.tracks[0]!.clips);
  expect(reviewTimeline.tracks[0]!.effects).toEqual(trackAudio);
  expect(reviewTimeline.audioEffects).toEqual(masterAudio);

  // Repeated calls reuse the cached version without saving again.
  const saves = insert.mock.calls.length;
  expect(reviewOnLatest(ctx, "project", head, FPS, edits, read)).toEqual(shown);
  expect(insert.mock.calls.length).toBe(saves);
});

it("matches audio effects when dialogue moved from a video track to a dedicated audio track while preserving video effects", () => {
  const base = version("split-base", [[0, 20], [20, 60]]);
  const colorLook: Effect = { type: "color", params: { contrast: 1.1 }, enabled: true };
  base.tracks[0]!.effects = [colorLook];

  const head = version("split-head", [[0, 5], [8, 20], [20, 60]]);
  // Mute picture track audio and place dialogue + audio cleanup on a1; retime 20–60 s so reviewCopy falls back.
  head.tracks[0]!.clips = head.tracks[0]!.clips.map((c, i) =>
    c.kind === "media" ? { ...c, volume: 0, ...(i === 2 ? { speed: 2 } : {}) } : c);
  head.tracks[0]!.effects = [colorLook];
  const trackAudio: Effect[] = [{ type: "loudnorm", params: { i: -14 }, enabled: true }];
  head.tracks[1]!.clips = [makeMediaClip("camera", 0, 5, 0), makeMediaClip("camera", 8, 20, 5)];
  head.tracks[1]!.effects = trackAudio;
  head.audioEffects = [{ type: "limiter", params: { limitDb: -1 }, enabled: true }];
  expect(reviewCopy(base, head, FPS)).toBeUndefined();

  const { ctx, read } = setUp(base, head);
  const edits = [cut(0, 5, "split-base", 5, 8)];
  const shown = reviewOnLatest(ctx, "project", head, FPS, edits, read);
  const reviewTimeline = read(shown[0]!.beforeCut!.version)!;
  expect(reviewTimeline.tracks[0]!.effects).toEqual([colorLook, ...trackAudio]);
  expect(reviewTimeline.audioEffects).toEqual(head.audioEffects);
});

it("keeps base untouched on fallback when audio effects already match head", () => {
  const base = version("same-sound-base", [[0, 20], [20, 60]]);
  const head = version("same-sound-head", [[0, 5], [8, 20], [20, 60]]);
  const retimed = head.tracks[0]!.clips[2]!;
  if (retimed.kind === "media") retimed.speed = 2;
  expect(reviewCopy(base, head, FPS)).toBeUndefined();

  const { ctx, insert, read } = setUp(base, head);
  const edits = [cut(0, 5, "same-sound-base", 5, 8)];
  const shown = reviewOnLatest(ctx, "project", head, FPS, edits, read);
  expect(shown[0]!.beforeCut!.version).toBe("same-sound-base");
  expect(shown[0]!.savedCut).toBeUndefined();
  expect(insert).not.toHaveBeenCalled();
});

it("bounds history reads across parallel reviews, keeps hot versions and pins the working cut", () => {
  const head = version("current", [[0, 10]]);
  // Nine of 7 MiB fit in what all readers share: "a", "b" and these.
  const rest = ["c", "d", "e", "f", "g", "h", "i"];
  const saved = ["a", "b", ...rest, "last", "large"].map(id => version(id, [[0, 10]]));
  const { ctx } = setUp(...saved);
  const get = vi.spyOn(ctx.repos.versions, "get");
  ctx.repos.versions.cachedSize = (_, id) => (id === "large" ? 9 : 7) * 1024 * 1024;
  const first = reviewTimelines(ctx, "project", head), second = reviewTimelines(ctx, "project", head);
  first("a");
  second("b");
  for (const id of rest) first(id);
  second("b");
  first("a"); // Most recently used with "b", so "c" is evicted when the shared budget fills.
  second("last");
  first("a");
  second("b");
  expect(get.mock.calls.map(([, id]) => id)).toEqual(["a", "b", ...rest, "last"]);
  get.mockClear();
  second("c");
  first("large");
  first("large"); // No space reserved for oversize versions.
  expect(second("current")).toBe(head);
  expect(get.mock.calls.map(([, id]) => id)).toEqual(["c", "large", "large"]);
});
