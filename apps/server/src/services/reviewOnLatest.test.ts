import { expect, it, vi } from "vitest";
import type { ThreadEdit } from "@scarlet/shared";
import { makeMediaClip, makeTrack, reviewCopy, timelineFromKeepRanges, type Change, type Effect, type MediaClip, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { reviewTimelines } from "./timeline.js";
import { LEFT_OUT_FOR_REVIEW, reviewOnLatest } from "./reviewOnLatest.js";

const FPS = 30;
const version = (id: string, kept: [number, number][]): Timeline =>
  ({ ...timelineFromKeepRanges("project", "camera", kept.map(([start, end]) => ({ start, end }))), version: id });

function setUp(...saved: Timeline[]) {
  const versions = new Map(saved.map(t => [t.version!, t]));
  const insert = vi.fn((row: { version: string; timeline: Timeline }) => { versions.set(row.version, row.timeline); return row; });
  const log = vi.fn();
  /** How the versions follow each other, and what the edits that made them did. */
  const links: { version: string; parent: string | null; changeId?: string; revertsVersion?: string }[] = [], changes: Record<string, Pick<Change, "ops">> = {};
  const ctx = { log, repos: { projects: { listMedia: () => [] }, versions: { get: (_: string, v: string) => versions.has(v) ? { timeline: versions.get(v) } : undefined,
    ids: () => new Set(versions.keys()), links: () => links, insert }, changes: { get: (id: string) => changes[id] } } } as unknown as Ctx;
  return { ctx, insert, log, read: (v: string) => versions.get(v), links, changes };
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

it("shows what lay over a cut saved with other steps, from the version that save was made on", () => {
  const over = (t: Timeline, clips: MediaClip[]): Timeline => ({ ...t, tracks: [...t.tracks, { ...makeTrack("video", "B-roll", "over"), clips }] });
  const shot = (from: number, at: number) => makeMediaClip("screen", from, 6, at, { id: "shot", volume: 0 });
  // 5–8 s came out in a save that did something else too, and took the first 2 s of the shot over it.
  const first = over(version("made-on", [[0, 60]]), [shot(0, 6)]), head = over(version("saved-with", [[0, 5], [8, 60]]), [shot(2, 5)]);
  // As the engine keeps such a save: the video after it with only the cut's footage back.
  const left = { ...over(version("left-out", [[0, 60]]), [shot(2, 8)]), parent: "made-on" };
  const { ctx, log, read } = setUp(first, head, left);
  const get = ctx.repos.versions.get;
  ctx.repos.versions.get = ((id: string, v: string) => v === "left-out" ? { timeline: left, parent: "made-on", description: LEFT_OUT_FOR_REVIEW } : get(id, v)) as typeof get;
  const [shown] = reviewOnLatest(ctx, "project", head, FPS, [cut(0, 5, "left-out", 5, 8)], read);
  expect(log).not.toHaveBeenCalled();
  expect(read(shown!.beforeCut!.version)!.tracks.at(-1)!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[6, 0, 6]]);
});

it("leaves out what an edit undone since had laid over a cut's footage, as rejecting the cut does", () => {
  const over = (t: Timeline, ...clips: MediaClip[]): Timeline => ({ ...t, tracks: [...t.tracks, { ...makeTrack("video", "B-roll", "over"), clips }] });
  const map = makeMediaClip("map", 0, 1, 6, { id: "map", volume: 0 }), street = makeMediaClip("street", 0, 1, 7, { id: "street", volume: 0 });
  // The map and then the street over 6–8 s, a cut of 5–8 s that took both, and the street's own edit undone.
  const whole = over(version("whole-3", [[0, 60]])), one = over(version("one-3", [[0, 60]]), map), both = over(version("both-3", [[0, 60]]), map, street);
  const once = over(version("once-3", [[0, 5], [8, 60]])), head = over(version("head-3", [[0, 5], [8, 60]]));
  // Then again with the shot after the cut started a little sooner, which puts the footage back on the latest video itself.
  const sooner = over(version("sooner-3", [[0, 5], [7.8, 60]]));
  const { ctx, log, read, links, changes } = setUp(whole, one, both, once, head, sooner);
  links.push({ version: "whole-3", parent: null }, { version: "one-3", parent: "whole-3", changeId: "map" }, { version: "both-3", parent: "one-3", changeId: "street" },
    { version: "once-3", parent: "both-3", changeId: "pass" }, { version: "head-3", parent: "once-3", changeId: "undo", revertsVersion: "both-3" }, { version: "sooner-3", parent: "head-3", changeId: "trim" });
  for (const clip of [map, street]) changes[clip.id] = { ops: [{ op: "addClip", trackId: "over", clip }] };
  for (const latest of [head, sooner]) {
    const [shown] = reviewOnLatest(ctx, "project", latest, FPS, [cut(0, 5, "both-3", 5, 8)], read), { version: at, removed } = shown!.beforeCut!;
    expect(at).not.toBe("both-3");
    expect(read(at)!.tracks.at(-1)!.clips.map(c => c.kind === "media" && [c.mediaId, c.timelineIn - removed.start])).toEqual([["map", 1]]);
  }
  expect(log).not.toHaveBeenCalled();
  // Still there on the version the undone edit was on.
  expect(read("both-3")!.tracks.at(-1)!.clips).toHaveLength(2);
});

it("shows all of what an undone edit had laid over a cut's footage where an earlier version has brought the rest back", () => {
  const over = (t: Timeline, ...clips: MediaClip[]): Timeline => ({ ...t, tracks: [...t.tracks, { ...makeTrack("video", "B-roll", "over"), clips }] });
  const street = makeMediaClip("street", 0, 2, 7, { id: "street", volume: 0 }), rest = makeMediaClip("street", 1, 2, 5, { id: "street", volume: 0 });
  // The street over 7–9 s, a cut of 5–8 s that left its second half, the street's own edit undone, and the version with the cut brought back.
  const whole = over(version("whole-4", [[0, 60]])), laid = over(version("laid-4", [[0, 60]]), street), once = over(version("once-4", [[0, 5], [8, 60]]), rest);
  const undone = over(version("undone-4", [[0, 5], [8, 60]])), back = over(version("back-4", [[0, 5], [8, 60]]), rest);
  const { ctx, read, links, changes } = setUp(whole, laid, once, undone, back);
  links.push({ version: "whole-4", parent: null }, { version: "laid-4", parent: "whole-4", changeId: "street" }, { version: "once-4", parent: "laid-4", changeId: "pass" },
    { version: "undone-4", parent: "once-4", changeId: "undo", revertsVersion: "laid-4" }, { version: "back-4", parent: "undone-4", changeId: "restore" });
  changes.street = { ops: [{ op: "addClip", trackId: "over", clip: street }] };
  const [shown] = reviewOnLatest(ctx, "project", back, FPS, [cut(0, 5, "laid-4", 5, 8)], read), { version: at, removed } = shown!.beforeCut!;
  expect(read(at)!.tracks.at(-1)!.clips.map(c => c.kind === "media" && [c.timelineIn - removed.start, c.sourceIn, c.sourceOut])).toEqual([[2, 0, 2]]);
});

it("leaves out what one undone edit had laid over a cut's footage and shows what another had, where an earlier version has brought that back", () => {
  const over = (t: Timeline, ...clips: MediaClip[]): Timeline => ({ ...t, tracks: [...t.tracks, { ...makeTrack("video", "B-roll", "over"), clips }] });
  const map = makeMediaClip("map", 0, 1, 5.5, { id: "map", volume: 0 }), street = makeMediaClip("street", 0, 2, 7, { id: "street", volume: 0 }), rest = makeMediaClip("street", 1, 2, 5, { id: "street", volume: 0 });
  // The street over 7–9 s, the map over 5.5–6.5 s, a cut of 5–8 s that left the street's second half, both their edits undone, and the version with only the map's undone brought back.
  const cut0 = version("once-5", [[0, 5], [8, 60]]), whole = over(version("whole-5", [[0, 60]])), one = over(version("one-5", [[0, 60]]), street), both = over(version("both-5", [[0, 60]]), street, map);
  const once = over(cut0, rest), noMap = over({ ...cut0, version: "no-map-5" }, rest), none = over({ ...cut0, version: "none-5" }), back = over({ ...cut0, version: "back-5" }, rest);
  const { ctx, read, links, changes } = setUp(whole, one, both, once, noMap, none, back);
  links.push({ version: "whole-5", parent: null }, { version: "one-5", parent: "whole-5", changeId: "street" }, { version: "both-5", parent: "one-5", changeId: "map" }, { version: "once-5", parent: "both-5", changeId: "pass" },
    { version: "no-map-5", parent: "once-5", changeId: "undo-map", revertsVersion: "both-5" }, { version: "none-5", parent: "no-map-5", changeId: "undo-street", revertsVersion: "one-5" }, { version: "back-5", parent: "none-5", changeId: "restore" });
  for (const clip of [map, street]) changes[clip.id] = { ops: [{ op: "addClip", trackId: "over", clip }] };
  const [shown] = reviewOnLatest(ctx, "project", back, FPS, [cut(0, 5, "both-5", 5, 8)], read), { version: at, removed } = shown!.beforeCut!;
  expect(read(at)!.tracks.at(-1)!.clips.map(c => c.kind === "media" && [c.mediaId, c.timelineIn - removed.start, c.sourceIn, c.sourceOut])).toEqual([["street", 2, 0, 2]]);
});

it("shows all of a cut whose first moment the line the video opens with repeats", () => {
  // The video opens with 14–16.2 s of the recording and plays all of it after that. Then 16–20 s of that goes, and the list names what plays nowhere now.
  const whole = version("whole-6", [[14, 16.2], [0, 60]]), head = version("head-6", [[14, 16.2], [0, 16], [20, 60]]);
  const { ctx, log, read } = setUp(whole, head);
  const [shown] = reviewOnLatest(ctx, "project", head, FPS, [cut(0, 18.2, "whole-6", 18.4, 22.2)], read), { version: at, removed } = shown!.beforeCut!;
  expect(log).not.toHaveBeenCalled();
  expect([removed.start, removed.end].map(t => Math.round(t * 1e3) / 1e3)).toEqual([18.2, 22.2]);
  expect(played(read(at)!, removed)).toEqual([[16, 20]]);
});

it.each([
  { which: "last", line: [19, 21], named: [16, 19], before: [14, 16], after: [20, 22] },
  { which: "first", line: [14, 17], named: [17, 20], before: [14, 16], after: [20, 22] },
] as const)("shows a cut whose $which second the line the video opens with repeats as the video is now, with just what the list names back", ({ which, line, named, before, after }) => {
  // The video opens with a line of the recording and plays all of it after that. Then 16–20 s of that goes, and the list names what plays nowhere now.
  const by = line[1] - line[0], whole = version(`whole-7-${which}`, [[...line], [0, 60]]), head = version(`head-7-${which}`, [[...line], [0, 16], [20, 60]]);
  const { ctx, read } = setUp(whole, head);
  const [shown] = reviewOnLatest(ctx, "project", head, FPS, [cut(0, 16 + by, whole.version!, named[0] + by, named[1] + by)], read), { version: at, removed } = shown!.beforeCut!, tl = read(at)!;
  expect([{ start: removed.start - 2, end: removed.start }, removed, { start: removed.end, end: removed.end + 2 }].map(range => played(tl, range))).toEqual([[[...before]], [[...named]], [[...after]]]);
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
