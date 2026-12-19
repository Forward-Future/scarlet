import { expect, it } from "vitest";
import { applyOps, Change, diffTimelines, emptyTimeline, leftOutJoins, makeMediaClip, makeTrack, mergeSave, planApply, timelineDuration, timelineFromKeepRanges, type Timeline, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import { unlistedTodoMarkers } from "./threadEdits.js";
import { buildThreads } from "./threads.js";
import { Task } from "./tasks.js";
import { threadTimeline, type KeptCallRanges } from "./threadTimeline.js";

function footage(speed = 1) {
  const base = { ...emptyTimeline("project"), version: "base" };
  base.tracks[0]!.clips = [makeMediaClip("interview", 0, 60, 0, { id: "take", speed })];
  return base;
}
const task = Task.parse({ id: "turn", projectId: "project", kind: "edit", agent: "codex", instruction: "edit",
  state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: "2026-01-01T00:00:00Z", context: { threadId: "request" } });
const change = (patch: Partial<Change>) => Change.parse({ id: "cut", projectId: "project", threadId: "request", taskId: "turn",
  fromVersion: "base", toVersion: "v1", state: "approved", author: { type: "agent", name: "Scarlet" },
  description: "Edit the interview", createdAt: "2026-01-01T00:00:00Z", ...patch });

/** `proposed`: versions a save asked for that never were the video, since another request had moved it. */
function project(versions: Timeline[], changes: Change[], proposed: Timeline[] = []) {
  const thread = buildThreads({ notes: [], tasks: [task], changes }).find(t => t.id === "request")!;
  const links = versions.map((v, i) => ({ version: v.version, parent: versions[i - 1]?.version ?? null }));
  const keptCalls: KeptCallRanges = {};
  const edits = threadTimeline(thread, versions.at(-1)!, links, id => [...versions, ...proposed].find(v => v.version === id),
    30, [{ id: "graphic", kind: "graphic" }], changes, keptCalls);
  return { edits, keptCalls };
}

it.each([0.5, 1, 2])("shows the full removed passage in the before timeline's clock at %s×", speed => {
  const before = footage(speed);
  const op = { op: "rippleDelete", start: 10, end: 16 } as const;
  const after = { ...applyOps(before, [op]), version: "v1" };
  const cut = change({ ops: [op], timelineEdits: [{ label: "Tighten", range: { start: 10, end: 10 } }] });
  expect(timelineDuration(before) - timelineDuration(after)).toBe(6);
  expect(project([before, after], [cut]).edits).toMatchObject([{ at: 10, beforeCut: { removed: { start: 10, end: 16 } } }]);
});

it("keeps both warnings on a graphic’s own frames after a move, speed change or split", () => {
  const before = footage();
  before.tracks.push(makeTrack("video", "Graphics", "overlay"));
  const add = { op: "addClip", trackId: "overlay", clip: makeMediaClip("graphic", 0, 6, 10, { id: "graphicClip" }) } as const;
  const added = { ...applyOps(before, [add]), version: "v1" };
  const move = { op: "moveClip", clipId: "graphicClip", timelineIn: 30 } as const;
  const rate = { op: "updateClip", clipId: "graphicClip", patch: { speed: 2 } } as const;
  const moved = { ...applyOps(added, [move, rate]), version: "v2" };
  const first = change({ ops: [add], timelineEdits: [{ label: "Illustrate this point", range: { start: 10, end: 16 } }],
    flags: [
      { spot: 0, taskId: "turn", at: "2026-01-01T00:00:30Z", check: "Check the timer.", location: { version: "v1", range: { start: 14, end: 16 } } },
      { spot: 0, taskId: "turn", at: "2026-01-01T00:01:00Z", check: "Check the graphic text.", location: { version: "v1", range: { start: 11, end: 13 } } }] });
  const second = change({ id: "move", threadId: "later", taskId: undefined, fromVersion: "v1", toVersion: "v2",
    createdAt: "2026-01-02T00:00:00Z", ops: [move, rate] });
  expect(project([before, added, moved], [first, second]).edits).toMatchObject([
    { range: { start: 30, end: 33 }, reviewRange: { start: 30.5, end: 31.5 }, checks: [
      { check: "Check the timer.", reviewRange: { start: 32, end: 33 } },
      { check: "Check the graphic text.", reviewRange: { start: 30.5, end: 31.5 } },
    ] },
  ]);
  // The checked frames straddle the split. The part that stays on the right follows its surviving clip id.
  const split = { op: "splitClip", clipId: "graphicClip", at: 12, newClipId: "tail" } as const;
  const trim = { op: "removeClip", clipId: "graphicClip" } as const;
  const moveTail = { op: "moveClip", clipId: "tail", timelineIn: 40 } as const;
  const trimmed = { ...applyOps(added, [split, trim, moveTail]), version: "v2" };
  expect(project([before, added, trimmed], [first, { ...second, ops: [split, trim, moveTail] }]).edits).toMatchObject([
    { range: { start: 40, end: 44 }, reviewRange: { start: 40, end: 41 }, checks: [
      { check: "Check the timer.", reviewRange: { start: 42, end: 44 } },
      { check: "Check the graphic text.", reviewRange: { start: 40, end: 41 } },
    ] },
  ]);
});

it("places a rejected dialogue proposal on the surviving words after another request trims the opening", () => {
  const before = footage();
  const firstOp = { op: "rippleDelete", start: 5, end: 6 } as const;
  const first = { ...applyOps(before, [firstOp]), version: "v1" };
  const second = { ...applyOps(first, [{ op: "rippleDelete", start: 0, end: 4 }]), version: "v2" };
  const pass = change({ ops: [firstOp], cutChoices: [{ index: 0, choice: "cut", start: 5, end: 6 }, { index: 1, choice: "keep", start: 10, end: 11 }],
    cutAssessments: [{ index: 1, start: 10, end: 11, verdict: "ask", reason: "Aside" }],
    appliedReview: { originalVersion: "base", originalDuration: 60, duration: 59, joins: [{ at: 5, removed: { start: 5, end: 6 }, reviewIndex: 0 }] } });
  expect(project([before, first], [pass]).keptCalls).toEqual({ "cut/1": { start: 9, end: 10 } });
  expect(project([before, first, second], [pass]).keptCalls).toEqual({ "cut/1": { start: 5, end: 6 } });
  const partial = { ...applyOps(second, [{ op: "rippleDelete", start: 4.5, end: 5.5 }]), version: "partial" };
  expect(project([before, first, second, partial], [pass]).keptCalls).toEqual({ "cut/1": { start: 4.5, end: 5 } });
  // Adding music over the partially trimmed passage triggers a staged-cut conflict that still knows the bounds.
  const music = makeTrack("audio", "Music", "music");
  music.clips.push(makeMediaClip("song", 0, 10, 0, { id: "bed" }));
  const scored = { ...partial, version: "scored", tracks: [...partial.tracks, music] };
  expect(project([before, first, second, partial, scored], [pass]).keptCalls).toEqual({ "cut/1": { start: 4.5, end: 5 } });
  // If the saved version cannot be read, omit the entry so the client falls back instead of hiding the Done row.
  const missing: KeptCallRanges = {};
  const thread = buildThreads({ notes: [], tasks: [task], changes: [pass] }).find(t => t.id === "request")!;
  threadTimeline(thread, first, [{ version: "base", parent: null }, { version: "v1", parent: "base" }], () => undefined, 30, [], [pass], missing);
  expect(missing).toEqual({});
  // An undone dialogue pass hides its kept calls cleanly.
  const reverted: KeptCallRanges = {};
  threadTimeline(thread, before, [{ version: "base", parent: null }, { version: "v1", parent: "base" }],
    id => [before, first].find(v => v.version === id), 30, [], [pass], reverted);
  expect(reverted).toEqual({ "cut/1": null });
});

it("keeps a cut's full removed range when an unrelated join overlaps by less than half a frame", () => {
  const before = footage();
  before.tracks.push({ ...makeTrack("audio", "Mic", "mic"), clips: [makeMediaClip("mic", 0, 60, 0, { id: "micTake" })] });
  const op = { op: "rippleDelete", start: 10, end: 12 } as const;
  const v1 = { ...applyOps(before, [op]), version: "v1" };
  // At 10s on head, the picture switches cameras while the mic track skips 11.999–14s: a 1 ms overlap (< 0.5 frame)
  // with what `cut` removed (10–12s) must not crush the cut's removed range down to 1 ms.
  const head = { ...emptyTimeline("project"), version: "v2" };
  head.tracks[0]!.clips = [
    makeMediaClip("interview", 0, 10, 0, { id: "a" }),
    makeMediaClip("otherCam", 0, 48, 10, { id: "b" }),
  ];
  head.tracks.push({ ...makeTrack("audio", "Mic", "mic"), clips: [
    makeMediaClip("mic", 1.999, 11.999, 0, { id: "m1" }),
    makeMediaClip("mic", 14, 60, 10, { id: "m2" }),
  ] });
  const cut = change({ ops: [op], timelineEdits: [{ label: "Tighten", range: { start: 10, end: 10 } }] });
  const { edits } = project([before, v1, head], [cut]);
  expect(edits).toMatchObject([{ at: 10, beforeCut: { removed: { start: 10, end: 12 } } }]);
});

it("says a cut beside a held frame took all the footage it did, however long the frame stands", () => {
  const before = footage(), track = before.tracks[0]!.id;
  /** The picture holds the frame at `source` for 3 s where the video had got to 10 s, and goes on from `next`. */
  const held = (source: number, next: number): TimelineOp[] => [{ op: "splitClip", clipId: "take", at: 10, newClipId: "rest" }, { op: "updateClip", clipId: "rest", patch: { sourceIn: next, timelineIn: 13 } },
    { op: "addClip", trackId: track, clip: makeMediaClip("interview", source, source + 3, 10, { id: "hold", freezeFrame: true }) }];
  const cuts = (edits: ReturnType<typeof project>["edits"]) => edits.flatMap(e => e.beforeCut ? [[e.at, e.beforeCut.removed]] : []);
  const saves: Array<[string, TimelineOp[], Array<[number, { start: number; end: number }]>]> = [
    // The save that holds the frame cuts 10–20 s: the frame is where that starts, where it ends, or from between.
    ["the frame at 10 s", held(10, 20), [[13, { start: 13, end: 23 }]]], ["the frame at 20 s", held(20, 20), [[10, { start: 10, end: 20 }]]],
    ["the frame at 15 s", held(15, 20), [[10, { start: 10, end: 15 }], [13, { start: 18, end: 23 }]]],
    // The frame is from the middle of 10 s it cuts later in the video.
    ["the frame at 45 s", [...held(45, 10), { op: "rippleDelete", start: 43, end: 53 }], [[43, { start: 43, end: 53 }]]],
  ];
  for (const [what, ops, took] of saves) {
    const after = { ...applyOps(before, ops), version: "v1" }, left = leftOutJoins(before, after)!;
    expect(cuts(project([before, after], [change({ ops, leftOut: { version: "whole", joins: left.joins } })], [{ ...left.original, version: "whole" }]).edits), what).toEqual(took);
  }
  // A later request cuts what follows it.
  const ops = held(10, 10), after = { ...applyOps(before, ops), version: "v1" }, op: TimelineOp = { op: "rippleDelete", start: 13, end: 23 };
  const { edits } = project([before, after, { ...applyOps(after, [op]), version: "v2" }], [change({ id: "hold", threadId: "hold", taskId: undefined, ops }),
    change({ fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", ops: [op], timelineEdits: [{ label: "Tighten", range: { start: 13, end: 13 } }] })]);
  expect(cuts(edits)).toEqual([[13, { start: 13, end: 23 }]]);
});

it("keeps a cut listed whole, with its question, where a later request holds a frame from its footage", () => {
  const before = footage(), ops: TimelineOp[] = [{ op: "rippleDelete", start: 10, end: 20 }], cut = { ...applyOps(before, ops), version: "v1" };
  const still: TimelineOp[] = [{ op: "rippleInsertGap", at: 10, duration: 3 }, { op: "addClip", trackId: before.tracks[0]!.id, clip: makeMediaClip("interview", 15, 18, 10, { id: "hold", freezeFrame: true }) }];
  const { edits } = project([before, cut, { ...applyOps(cut, still), version: "v2" }], [
    change({ ops, timelineEdits: [{ label: "Tighten", range: { start: 10, end: 10 }, check: "Is this right?" }] }),
    change({ id: "hold", threadId: "hold", taskId: undefined, fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", ops: still })]);
  expect(edits).toMatchObject([{ check: "Is this right?", beforeCut: { removed: { start: 10, end: 20 } } }]);
});

const framed = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { x: 0, y: 0, scale, rotation: 0 } } });
const todo = (id: string, time: number, end?: number): TimelineOp => ({ op: "addMarker", marker: { id, time, end, kind: "todo", text: `Show the ${id}`, resolved: false } });
/** What each edit asks, and where the list says it is. */
const places = (edits: ReturnType<typeof project>["edits"]) => Object.fromEntries(edits.map(e =>
  [e.label, [e.check, ...[e.at ?? e.range.start, e.at ?? e.range.end].map(t => Math.round(t * 1000) / 1000)]]));

it("keeps an edit with a question, and a to-do, listed where it still plays once a later cut takes its first or last moment", () => {
  const before = footage();
  before.tracks.push(makeTrack("video", "B-roll", "broll"));
  const steps: TimelineOp[] = [{ op: "addClip", trackId: "broll", clip: makeMediaClip("shot", 0, 6, 20, { id: "shot" }) },
    { op: "splitClip", clipId: "take", at: 30, newClipId: "close" }, { op: "splitClip", clipId: "close", at: 36, newClipId: "rest" }, framed("close", 1.3),
    todo("shop", 41), todo("map", 50, 56)];
  const after = { ...applyOps(before, steps), version: "v1" };
  const first = change({ ops: steps, timelineEdits: [
    { label: "Plant", range: { start: 20, end: 26 }, check: "Is this the right plant?" },
    { label: "Punch-in", range: { start: 30, end: 36 }, check: "Too close?" },
    { label: "Shop", range: { start: 41, end: 41 } }, { label: "Map", range: { start: 50, end: 56 } }] });
  const asks = { Plant: "Is this the right plant?", "Punch-in": "Too close?", Shop: "Show the shop", Map: "Show the map" };
  const listed = (start: number, end: number) => {
    const op: TimelineOp = { op: "rippleDelete", start, end };
    const cut = { ...applyOps(after, [op]), version: "v2" };
    return places(project([before, after, cut], [first, change({ id: "later", threadId: "later", taskId: undefined, fromVersion: "v1", toVersion: "v2",
      createdAt: "2026-01-02T00:00:00Z", ops: [op] })]).edits);
  };
  expect(listed(5, 6)).toEqual({ Plant: [asks.Plant, 19, 25], "Punch-in": [asks["Punch-in"], 29, 35], Shop: [asks.Shop, 40, 40], Map: [asks.Map, 49, 55] });
  for (const [label, start, end, from, to] of [
    // One frame into the start of the shot, then a second of it, then its end.
    ["Plant", 19.4, 20 + 1 / 30, 19.4, 25.367], ["Plant", 18, 21, 18, 23], ["Plant", 25, 26, 20, 25], ["Plant", 24, 28, 20, 24],
    ["Punch-in", 28, 31, 28, 33], ["Punch-in", 35, 37, 30, 35],
    ["Shop", 40, 43, 40, 40], ["Map", 48, 51, 48, 53], ["Map", 55, 58, 50, 55],
  ] as const) expect(listed(start, end)[label], `${label} after a cut of ${start}–${end}`).toEqual([asks[label], from, to]);
  // Cut out whole, an edit goes. A to-do in the footage that went is still on the video, where that footage was.
  expect(Object.keys(listed(19, 27))).toEqual(["Punch-in", "Shop", "Map"]);
  expect(Object.keys(listed(29, 37))).toEqual(["Plant", "Shop", "Map"]);
  expect(listed(48, 58).Map).toEqual([asks.Map, 48, 48]);
});

it("keeps the stretch a question is about once a later cut takes one end of it", () => {
  const before = footage();
  before.tracks[1]!.clips = [makeMediaClip("song", 0, 60, 0, { id: "song" })];
  const ops: TimelineOp[] = [{ op: "updateClip", clipId: "song", patch: { volume: 0.2 } }], after = { ...applyOps(before, ops), version: "v1" };
  const lower = change({ ops, timelineEdits: [{ label: "Lower the music", range: { start: 5, end: 55 } }],
    flags: [{ spot: 0, taskId: "turn", at: "2026-01-01T00:01:00Z", check: "Too low here?", location: { version: "v1", range: { start: 10, end: 30 } } }] });
  // Its start, its end, and a stretch inside it.
  for (const [start, end, from, to] of [[8, 11, 8, 27], [29, 32, 10, 29], [18, 20, 10, 28]] as const) {
    const op: TimelineOp = { op: "rippleDelete", start, end };
    const later = change({ id: "later", threadId: "later", taskId: undefined, fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", ops: [op] });
    expect(project([before, after, { ...applyOps(after, [op]), version: "v2" }], [lower, later]).edits, `after a cut of ${start}–${end}`)
      .toMatchObject([{ label: "Lower the music", check: "Too low here?", reviewRange: { start: from, end: to } }]);
  }
});

it("keeps footage put back listed with its question once a later cut takes its end", () => {
  const cut = { ...applyOps(footage(), [{ op: "rippleDelete", start: 10, end: 16 }]), version: "base" }, after = { ...footage(), version: "v1" };
  const op: TimelineOp = { op: "rippleDelete", start: 14, end: 18 };
  const back = change({ timelineEdits: [{ label: "The story", range: { start: 10, end: 16 }, check: "Is this worth keeping?" }] });
  const later = change({ id: "later", threadId: "later", taskId: undefined, fromVersion: "v1", toVersion: "v2", createdAt: "2026-01-02T00:00:00Z", ops: [op] });
  expect(project([cut, after], [back]).edits).toMatchObject([{ kind: "restore", check: "Is this worth keeping?", range: { start: 10, end: 16 } }]);
  expect(project([cut, after, { ...applyOps(after, [op]), version: "v2" }], [back, later]).edits)
    .toMatchObject([{ kind: "restore", check: "Is this worth keeping?", range: { start: 10, end: 14 } }]);
});

/** Four shots of an interview, two of them 8 seconds long: at 12 and at 20. */
function interview() {
  const video = { ...timelineFromKeepRanges("project", "interview", [{ start: 0, end: 12 }, { start: 14, end: 22 }, { start: 24, end: 32 }, { start: 34, end: 64 }]), version: "base" };
  video.tracks.push(makeTrack("video", "B-roll", "broll"));
  const shots = video.tracks[0]!.clips.map(clip => clip.id);
  return { video, first: shots[1]!, second: shots[2]!, last: shots[3]! };
}
/** A request saves `ops`, made on the last of `versions`, once another request's cut has gone in ahead of it. */
function savedLate(versions: Timeline[], changes: Change[], cut: TimeRange, ops: TimelineOp[], patch: Partial<Change> = {}) {
  const from = versions.at(-1)!, removal: TimelineOp = { op: "rippleDelete", ...cut };
  const moved = { ...applyOps(from, [removal]), version: "moved" }, proposed = { ...applyOps(from, ops), version: "proposed" };
  // As the engine puts it in: its steps made again on the video as it is, or the two versions merged where the cut took some of what it changed.
  const plan = planApply({ from, to: proposed, head: moved, ops, changeRanges: [] });
  const landed = { ...("timeline" in plan ? plan.timeline : mergeSave(from, proposed, moved)!), version: "landed" };
  const other = change({ id: "other", threadId: "other", taskId: undefined, fromVersion: from.version, toVersion: "moved", createdAt: "2026-01-03T00:00:00Z", ops: [removal] });
  const late = change({ id: "late", fromVersion: from.version, toVersion: "proposed", appliedOnto: "moved", appliedVersion: "landed", createdAt: "2026-01-04T00:00:00Z",
    ops, ranges: diffTimelines(from, proposed, 30).ranges, appliedWindows: diffTimelines(moved, landed, 30).spots.map(s => ({ spot: s.after, range: s.after, beforeRange: s.before })), ...patch });
  return { landed, late, ...project([...versions, moved, landed], [...changes, other, late], [proposed]) };
}
const roll = (timelineIn: number): TimelineOp => ({ op: "addClip", trackId: "broll", clip: makeMediaClip("roll", 0, 8, timelineIn, { id: "roll" }) });

it("lists an edit where it plays, and as what it is, when another request's cut went in ahead of its save", () => {
  const { video, first, second } = interview();
  const asked = [{ label: "Closer", range: { start: 12, end: 20 }, check: "Too close?" }, { label: "Closer still", range: { start: 20, end: 28 }, check: "And here?" },
    { label: "The plant", range: { start: 30, end: 38 }, check: "The right plant?" }];
  const ops = [framed(first, 1.2), framed(second, 1.4), roll(30)];
  for (const length of [1, 3, 6]) {
    const { edits } = savedLate([video], [], { start: 2, end: 2 + length }, ops, { timelineEdits: asked });
    expect(edits, `${length} s went first`).toMatchObject([
      { label: "Closer", kind: "zoom", check: "Too close?", range: { start: 12 - length, end: 20 - length } },
      { label: "Closer still", kind: "zoom", check: "And here?", range: { start: 20 - length, end: 28 - length } },
      { label: "The plant", check: "The right plant?", range: { start: 30 - length, end: 38 - length } }]);
  }
  // Cut through by that other request, it is listed from its first piece to its last.
  expect(savedLate([video], [], { start: 14, end: 16 }, [framed(first, 1.2)], { timelineEdits: asked.slice(0, 1) }).edits)
    .toMatchObject([{ kind: "zoom", check: "Too close?", range: { start: 12, end: 18 } }]);
});

it("lists each cut of a save that named none of them once when it went in on a video that had moved", () => {
  const { edits } = savedLate([interview().video], [], { start: 2, end: 5 }, [{ op: "rippleDelete", start: 40, end: 42 }, { op: "rippleDelete", start: 30, end: 31 }]);
  expect(edits.map(e => [e.at, e.beforeCut?.removed])).toEqual([[27, { start: 30, end: 31 }], [36, { start: 40, end: 42 }]]);
});

it("lists an edit to its last piece when a cut through it went in on a video that had moved", () => {
  const { video, first } = interview(), ops = [framed(first, 1.2)];
  const made = { ...applyOps(video, ops), version: "v1" };
  const zoom = change({ ops, timelineEdits: [{ label: "Closer", range: { start: 12, end: 20 } }] });
  const cut: TimelineOp = { op: "rippleDelete", start: 14, end: 15 };
  const { edits } = savedLate([video, made], [zoom], { start: 2, end: 5 }, [cut], { threadId: "cutter", taskId: undefined });
  expect(edits).toMatchObject([{ label: "Closer", kind: "zoom", range: { start: 9, end: 16 } }]);
});

it("keeps a to-do a to-do, and a cut one cut, when their save went in on a video that had moved", () => {
  const { video, second, last } = interview();
  // The level is of the shot after the to-do. Read on the moved video, that shot begins under it.
  const level: TimelineOp = { op: "updateClip", clipId: second, patch: { volume: 0.5 } };
  const { edits } = savedLate([video], [], { start: 2, end: 5 }, [todo("plant", 12, 20), level, roll(40)], { timelineEdits: [
    { label: "The plant", range: { start: 12, end: 20 } }, { label: "The shop", range: { start: 40, end: 48 } }] });
  expect(edits).toMatchObject([{ label: "The plant", marker: true, check: "Show the plant", range: { start: 9, end: 17 } }, { label: "The shop", range: { start: 37, end: 45 } }]);
  // A save that names no edits: it trims the end and leaves a to-do.
  const trim: TimelineOp = { op: "updateClip", clipId: last, patch: { sourceOut: 61 } };
  const unnamed = savedLate([video], [], { start: 2, end: 8 }, [trim, todo("plant", 40, 45)]).edits;
  expect(unnamed.map(e => [e.kind, e.marker, e.at ?? e.range.start, e.beforeCut?.removed])).toEqual([["other", true, 34, undefined], ["cut", undefined, 49, { start: 55, end: 58 }]]);
});

it("leaves what was said about an edit a save didn't name on that edit, where another request cut one of the others first", () => {
  const video = { ...timelineFromKeepRanges("project", "interview", [0, 20, 40, 60, 80, 100].map(start => ({ start, end: start + 10 }))), version: "base" };
  const shots = video.tracks[0]!.clips.map(clip => clip.id), ops = [framed(shots[0]!, 1.3), framed(shots[2]!, 1.3), framed(shots[4]!, 1.3), todo("plant", 52, 55)];
  // It frames three shots and leaves a to-do. The first shot was cut before it went in, so it was listed as two, and the second was asked about.
  const { edits, late } = savedLate([video], [], { start: 0, end: 10 }, ops, { flags: [{ spot: 1, taskId: "turn", at: "2026-01-04T00:01:00Z", check: "Too close?" }] });
  expect(edits.map(e => [e.spot, e.kind, e.range.start, e.range.end, e.check])).toEqual([[0, "zoom", 10, 20, undefined], [1, "zoom", 30, 40, "Too close?"], [2, "other", 42, 45, "Show the plant"]]);
  expect(unlistedTodoMarkers(late).map(t => t.spot)).toEqual([2]);
});
