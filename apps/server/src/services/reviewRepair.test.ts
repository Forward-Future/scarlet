import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@scarlet/shared";
import { applyOps, createProject, crossfadeJoins, emptyTimeline, makeMediaClip, timelineDuration, timelineFromKeepRanges, type Change, type MediaAsset, type MediaClip, type Timeline, type TimelineOp, type TimeRange } from "@scarlet/timeline";
import { expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { proposeChange, submitDialogueCuts } from "./changes.js";
import { adjustAppliedCut, recordHistoryEdit, rejectEdits } from "./cutHistory.js";
import { guardReviewRepair, type Repairs } from "./reviewRepair.js";
import { completeTask, createTask, saveTask } from "./tasks.js";
import { resolveTimeline, storeVersion } from "./timeline.js";

/** A project of its own on a real engine, both gone again after. */
async function onEngine(run: (ctx: Ctx, projectId: string) => void) {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-review-repair-"));
  const { ctx } = createApp({ dataDir, env: {}, log: () => {} });
  try {
    run(ctx, ctx.repos.projects.insert(createProject("Interview")).id);
  } finally {
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

function footage() {
  const reviewed = emptyTimeline("demo");
  reviewed.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0)];
  return reviewed;
}

type Save = { version: string; parent: string; changeId: string; taskId?: string };

/** Just what the guard reads: the versions with who saved each, the library, and what the editor kept. */
function library({ timelines, saves = [], media = [], changes = [], fps = 30 }: { timelines: Timeline[]; saves?: Save[]; media?: Partial<MediaAsset>[]; changes?: Partial<Change>[]; fps?: number }) {
  return { repos: {
    versions: { get: (_: string, version: string) => ({ timeline: timelines.find(t => t.version === version) }), links: () => saves,
      duration: (_: string, version: string) => timelineDuration(timelines.find(t => t.version === version)!) },
    projects: { header: () => ({ settings: { fps } }), listMedia: () => media },
    changes: { get: (id: string) => ({ taskId: saves.find(s => s.changeId === id)?.taskId }), select: () => changes },
    tasks: { get: (id: string) => id.startsWith("again") ? { id, resumeRootId: "task", context: {} } : { id, context: {} } },
  } } as unknown as Ctx;
}

const repairOf = (reviewed: Timeline, findings: Repairs, pictureScope?: TimeRange[]) => ({
  id: "task", projectId: reviewed.projectId, changeIds: [],
  context: { reviewRepair: { reviewId: "check", version: reviewed.version, pictureScope, asked: "Add graphics", answers: [], findings } },
}) as unknown as Task;

function proposal(reviewed: Timeline, before: Timeline, at: number, pictureScope?: TimeRange[]) {
  const ctx = library({ timelines: [reviewed, before] });
  const task = repairOf(reviewed, [{ start: at, check: "Check the picture here." }], pictureScope);
  return (ops: TimelineOp[], fullTimeline = false) =>
    guardReviewRepair(ctx, task, before, applyOps(before, ops), fullTimeline ? undefined : ops);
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
  // To the millisecond, as the run reads it, that is the same edge. A frame earlier isn't.
  expect(() => cut(21.033, 21.5)).not.toThrow();
  expect(() => cut(start - 1 / 30, 21.5)).toThrow(/reported passages/);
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
  const ctx = library({ timelines: [reviewed, before], saves: [
    { version: "shorter", parent: reviewed.version, changeId: "cut", taskId: "task" },
    { version: "later", parent: "shorter", changeId: "gap", taskId: "task" },
  ] });
  const task = repairOf(reviewed, [21, 34, 53].map(start => ({ start, end: start + 1, check: "Check this passage." })), [{ start: 21, end: 55 }]);
  const place = (at: number) => guardReviewRepair(ctx, task, before, applyOps(before, [card(at, 1)]));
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
  // The recording runs the whole video, so moving all of it for one moment changes the rest too.
  expect(() => proposal(tl, tl, 34)([reframe(raw)], full)).toThrow(/reported passages.*picture at 0\.00–31\.00 s.*split it/);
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

it("cuts a mistake beside the start or end of a to-do, which goes on beyond the passage", () => {
  // A finding at 30–30.6 s opens 27–33.6 s.
  const over = (time: number, end?: number) => {
    const tl = footage();
    tl.markers.push({ id: "todo", time, end, text: "Show the app here", kind: "todo", resolved: false });
    const task = repairOf(tl, [{ start: 30, end: 30.6, check: "This word plays twice." }]);
    return (...ops: TimelineOp[]) => () => guardReviewRepair(library({ timelines: [tl] }), task, tl, applyOps(tl, ops), ops);
  };
  const again: TimelineOp = { op: "rippleDelete", start: 30, end: 30.6 };
  const change = (patch: Extract<TimelineOp, { op: "updateMarker" }>["patch"]): TimelineOp => ({ op: "updateMarker", markerId: "todo", patch });
  for (const [time, end] of [[31.5, 41], [20, 32], [27, 41], [20, 33.6], [20, 50]] as const) expect(over(time, end)(again), `${time}–${end} s`).not.toThrow();
  // Up to the edge of the passage, which takes the footage its start or all of it was on.
  for (const [time, end] of [[33, 41], [32, 33.6], [32]] as const) expect(over(time, end)({ op: "rippleDelete", start: 31, end: 33.6 }), `${time}–${end} s`).not.toThrow();
  expect(over(31.5, 41)(again, change({ time: 32 }))).not.toThrow();
  const theirs = /changes the marker “Show the app here”/;
  for (const ops of [[{ op: "removeMarker", markerId: "todo" }], [change({ text: "Something else" })], [change({ end: 45 })], [change({ time: 20 })], [change({ time: 40.4, end: 40.4 })]] as TimelineOp[][])
    expect(over(31.5, 41)(again, ...ops)).toThrow(theirs);
  expect(over(32)(again, change({ time: 36 }))).toThrow(theirs);
});

it.each([[24000 / 1001, 719], [30, 300], [60000 / 1001, 1798]])("lets a chapter and a caption later in the video follow a cut of any length at %s fps", (fps, first) => {
  const at = first / fps, tl = footage();
  tl.markers.push({ id: "chapter", time: 41.12, text: "Pricing", kind: "chapter", resolved: false });
  tl.tracks.push({ id: "words", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [{ id: "line", kind: "caption", enabled: true, text: "one two", timelineIn: 40.1, timelineOut: 42.1,
    words: [{ text: "one", start: 40.1, end: 40.6 }, { text: "two", start: 40.6, end: 41.4995 }] }] });
  const task = repairOf(tl, [{ start: at, end: at + 0.5, check: "This word plays twice." }]);
  for (let frames = 1; frames <= 24; frames++) {
    const ops: TimelineOp[] = [{ op: "rippleDelete", start: at, end: (first + frames) / fps }];
    const save = (...more: TimelineOp[]) => () => guardReviewRepair(library({ timelines: [tl], fps }), task, tl, applyOps(tl, [...ops, ...more]), [...ops, ...more]);
    expect(save(), `${frames} frames`).not.toThrow();
    expect(save({ op: "updateMarker", markerId: "chapter", patch: { time: 41.12 - (frames - 1) / fps } })).toThrow(/changes the marker “Pricing”/);
  }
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

const media: Partial<MediaAsset>[] = [
  { id: "camera", kind: "video", hasAudio: true }, { id: "broll", kind: "video", hasAudio: true },
  ...["chart", "better", "quote"].map(id => ({ id, kind: "graphic" as const, hasAudio: false })), { id: "logo", kind: "image", hasAudio: false },
];

/** A minute of camera in three shots, with a chart over 10–20 s and a quote over 40–50 s. */
function film() {
  const tl = emptyTimeline("demo");
  tl.version = "v1";
  tl.tracks[0]!.clips = [[0, 25], [25, 45], [45, 60]].map(([start, end]) => makeMediaClip("camera", start!, end!, start!, { id: "shot" + start }));
  tl.tracks.push({ id: "over", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [
    makeMediaClip("chart", 0, 10, 10, { id: "chart" }), makeMediaClip("quote", 0, 10, 40, { id: "quote" })] });
  return tl;
}

const overlays = (tl: Timeline) => tl.tracks.find(t => t.id === "over")!.clips;
const over = (mediaId: string, start: number, end: number, extra: Partial<MediaClip> = {}): TimelineOp =>
  ({ op: "addClip", trackId: "over", clip: makeMediaClip(mediaId, 0, end - start, start, extra) });
const change = (clipId: string, patch: Partial<MediaClip>): TimelineOp => ({ op: "updateClip", clipId, patch });
const take = (clipId: string): TimelineOp => ({ op: "removeClip", clipId });
const cut = (start: number, end: number): TimelineOp => ({ op: "rippleDelete", start, end });

/** Saves one after another, as a run makes them: each is checked on the video before it, then becomes the video. */
function saves(reviewed: Timeline, findings: (Partial<Repairs[number]> & { start: number })[],
  { keeps = [], marks, earlier = [], mix = false }: { keeps?: Partial<Change>[]; marks?: TimeRange[]; earlier?: Timeline[]; mix?: boolean } = {}) {
  const timelines = [...earlier, reviewed];
  // In another mix, the earlier versions lead somewhere else.
  const made: Save[] = mix ? [] : timelines.slice(1).map((t, i) => ({ version: t.version, parent: timelines[i]!.version, changeId: `chg_${t.version}` }));
  const ctx = library({ timelines, saves: made, media, changes: keeps });
  const task = repairOf(reviewed, findings.map(f => ({ check: "It plays wrong here.", ...f })), marks);
  const head = () => timelines.at(-1)!;
  const store = (after: Timeline, taskId: string) => {
    const version = `v${timelines.length + 1 - earlier.length}`;
    made.push({ version, parent: head().version, changeId: `chg_${version}`, taskId });
    timelines.push({ ...after, version });
  };
  const check = (ops: TimelineOp[], on: Timeline, whole: boolean) => guardReviewRepair(ctx, task, on, applyOps(on, ops), whole ? undefined : ops);
  return {
    head,
    /** The repair saves, or one of its earlier attempts did. A save reads the same as edits or as a whole timeline. */
    save(ops: TimelineOp[], attempt = "task") {
      check(ops, head(), false);
      check(ops, head(), true);
      store(applyOps(head(), ops), attempt);
    },
    /** Another request saves, or something the engine does to the video. */
    other: (ops: TimelineOp[], by = "editor") => store(applyOps(head(), ops), by),
    /** Why a save can't go in, or nothing. */
    refused(ops: TimelineOp[], { on = head(), whole = false } = {}) {
      try { check(ops, on, whole); } catch (error) { return (error as Error).message; }
    },
  };
}

it("changes, moves and takes out what it added, in this attempt or an earlier one", () => {
  const run = saves(film(), [{ start: 33, end: 35 }]);
  run.save([over("better", 31, 36, { id: "mine" })], "again1");
  run.save([change("mine", { transform: { x: 0.2 } })], "again1");
  run.save([{ op: "splitClip", clipId: "mine", at: 33, newClipId: "rest" }, change("rest", { sourceIn: 4, sourceOut: 7 })]);
  run.save([{ op: "moveClip", clipId: "rest", timelineIn: 34 }]);
  run.save([take("mine"), take("rest"), over("broll", 32, 35, { id: "instead", volume: 0 })]);
  run.save([take("instead")]);
  expect(run.refused([over("better", 31, 40)])).toMatch(/picture at 38\.00–40\.00 s/);
});

it.each(["one save", "two saves"])("replaces a reported graphic over its whole length in %s, and refines what it put there", how => {
  // The review reports the end of the chart. Swapping only that end would show the old chart and then the new one.
  const run = saves(film(), [{ start: 17, end: 19 }]);
  const swap = [take("chart"), over("better", 10, 20, { id: "mine" })];
  if (how === "one save") run.save(swap);
  else for (const op of swap) run.save([op]);
  run.save([change("mine", { transform: { scale: 0.8 } })]);
  run.save([take("mine"), over("broll", 10, 14, { volume: 0 }), over("better", 14, 20)]);
  // Only its place is free, and only for a picture. The other graphic wasn't reported.
  expect(run.refused([over("better", 8, 10)])).toMatch(/picture at 8\.00–10\.00 s/);
  expect(run.refused([take("quote")])).toMatch(/picture at 40\.00–50\.00 s/);
  expect(saves(film(), [{ start: 17, end: 19 }]).refused([take("chart"), over("broll", 10, 20)])).toMatch(/sound at 10\.00–14\.00 s/);
});

it("splits, moves and retimes pictures and swaps a take for a longer one inside a passage", () => {
  const start = film();
  overlays(start).push(makeMediaClip("broll", 0, 4, 32, { id: "demo", volume: 0 }));
  const run = saves(start, [{ start: 33, end: 35 }]);
  run.save([{ op: "splitClip", clipId: "demo", at: 34, newClipId: "end" }, change("end", { speed: 2, sourceOut: 6 })]);
  run.save([{ op: "moveClip", clipId: "demo", timelineIn: 31 }]);
  // The video gets a second longer there, and everything after it plays on a second later.
  run.save([cut(33, 34), { op: "rippleInsertGap", at: 33, duration: 2 },
    { op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 50, 52, 33, { id: "retake" }) }]);
  expect(overlays(run.head()).find(c => c.id === "quote")!.timelineIn).toBe(41);
  run.save([change("retake", { transform: { x: 0.1 } })]);
  expect(run.refused([cut(41, 42)])).toMatch(/the cut at 41\.00–42\.00 s/);
});

it("reframes the shot in the moment but keeps its footage and every other shot", () => {
  const run = saves(film(), [{ start: 33, end: 35 }]);
  run.save([change("shot25", { transform: { x: -0.1, scale: 1.1 } })]);
  expect(run.refused([change("shot25", { sourceIn: 20, sourceOut: 40 })])).toMatch(/picture at 25\.00–30\.00 s/);
  expect(run.refused([take("shot25")])).toMatch(/picture at 25\.00–30\.00 s, the sound at 25\.00–30\.00 s, the picture at 38\.00–45\.00 s/);
  expect(run.refused([change("shot45", { transform: { x: 0.1 } })])).toMatch(/picture at 45\.00–60\.00 s/);
  // Reported to the millisecond, a moment can run a hair past the cut. That is not the next shot.
  expect(saves(film(), [{ start: 23, end: 25.002 }]).refused([change("shot25", { transform: { x: 0.1 } })])).toMatch(/picture at 28\.\d+–45\.00 s/);
  // A move that starts and ends where the shot was changes only the moment.
  const still = { x: -0.1, scale: 1.1 };
  run.save([change("shot25", { keyframes: [{ time: 5.5, transform: still }, { time: 6, transform: { ...still, x: 0 } }, { time: 12, transform: still }] })]);
});

it("changes just the moment under something that runs through the whole video", () => {
  const start = film();
  start.tracks.push({ id: "top", kind: "video", name: "Logo", muted: false, hidden: false, clips: [makeMediaClip("logo", 0, 60, 0, { id: "logo" })] });
  const run = saves(start, [{ start: 33, end: 35 }]);
  expect(run.refused([take("logo")])).toMatch(/picture at 0\.00–30\.00 s and the picture at 38\.00–60\.00 s/);
  run.save([{ op: "splitClip", clipId: "logo", at: 32, newClipId: "hidden" }, { op: "splitClip", clipId: "hidden", at: 36, newClipId: "after" }, take("hidden")]);
});

it("treats a graphic a cut went through as one, and may lay it over what plays above it", () => {
  const start = film();
  start.tracks.push({ id: "top", kind: "video", name: "Logo", muted: false, hidden: false, clips: [makeMediaClip("logo", 0, 60, 0, { id: "logo" })] });
  const pieces = applyOps(start, [{ op: "splitClip", clipId: "chart", at: 15, newClipId: "chart2" }]);
  saves(pieces, [{ start: 17, end: 19 }]).save([take("chart"), take("chart2"), over("better", 10, 20)]);
  const raised = saves(start, [{ start: 17, end: 19 }]);
  raised.save([{ op: "addTrack", track: { id: "above", kind: "video", name: "Above", muted: false, hidden: false, clips: [] } },
    { op: "moveClip", clipId: "chart", timelineIn: 10, trackId: "above" }]);
  expect(raised.refused([{ op: "moveClip", clipId: "quote", timelineIn: 40, trackId: "above" }])).toMatch(/picture at 40\.00–50\.00 s/);
});

it("lets a caption that runs across the edge of a passage follow the words there", () => {
  const start = film();
  const words = (id: string, from: number, to: number) => ({ id, kind: "caption", text: "Hello there", timelineIn: from, timelineOut: to }) as Timeline["tracks"][number]["clips"][number];
  start.tracks.push({ id: "words", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [words("across", 13, 15), words("before", 10, 13)] });
  const run = saves(start, [{ start: 17, end: 19 }]);
  run.save([change("across", { text: "Hello" } as never)]);
  run.save([take("across")]);
  expect(run.refused([change("before", { text: "Hello" } as never)])).toMatch(/captions at 10\.00–13\.00 s/);
});

it("says everything a save changed outside the passages, and what it can change instead", () => {
  const start = film();
  start.tracks.push({ id: "words", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [
    { id: "line", kind: "caption", text: "Hello there", timelineIn: 2, timelineOut: 4 } as Timeline["tracks"][number]["clips"][number]] });
  const run = saves(start, [{ start: 17, end: 19 }]);
  expect(run.refused([take("quote"), change("shot45", { volume: 0.5 }), change("line", { text: "Hello" } as never)])).toBe(
    "A final review repair stays in the reported passages and leaves what the editor decided. This save goes past that: it changes the captions at 2.00–4.00 s, " +
    "the picture at 40.00–50.00 s and the sound at 45.00–60.00 s. It can change anything at 14.00–22.00 s; " +
    "change or replace the picture at 10.00–20.00 s; change the framing and look of the shot at 0.00–25.00 s, not its footage. " +
    "Times are on the version this save was written on. To change part of a clip, split it at the edge of the passage first.");
  expect(run.refused([take("line")])).toMatch(/changes the captions at 2\.00–4\.00 s\./);
  expect(run.refused([{ op: "setTimeline", patch: { background: "#ffffff" } }])).toMatch(/the background, caption style or sound of the whole video/);
  expect(run.refused([{ op: "updateTrack", trackId: "v1", patch: { muted: true } }])).toMatch(/the sound at 0\.00–14\.00 s and the sound at 22\.00–60\.00 s/);
  expect(run.refused([{ op: "addClip", trackId: "over", clip: makeMediaClip("logo", 0, 5, 60) }])).toMatch(/how long the video runs/);
  expect(run.refused([cut(30, 31), cut(50, 51)])).toMatch(/the cut at 30\.00–31\.00 s and the cut at 50\.00–51\.00 s/);
  // The end of the video may move only as far as the passage did.
  run.save([cut(20.5, 21.5)]);
  expect(run.refused([cut(58, 59)], { whole: true })).toMatch(/It can change anything at 14\.00–21\.00 s/);
});

it("still knows a passage's sound once a crossfade has put it on a track of its own", () => {
  const run = saves(film(), [{ start: 33, end: 35 }]);
  run.save([cut(33, 34)]);
  const faded = crossfadeJoins(run.head(), media.map(m => ({ ...m, duration: 60 }) as MediaAsset), [33], 0.1).timeline;
  expect(faded.tracks.length).toBeGreaterThan(run.head().tracks.length);
  Object.assign(run.head(), { tracks: faded.tracks });
  run.save([over("better", 32, 34, { id: "mine" })]);
  run.save([take("mine")]);
  expect(run.refused([change("shot45", { transform: { x: 0.1 } })])).toMatch(/reported passages/);
});

it("leaves what the editor changed after the review, and what they took out", () => {
  const graphic = () => saves(film(), [{ start: 17, end: 19 }]);
  const whole = graphic();
  whole.other([change("chart", { transform: { scale: 1.3 } })]);
  expect(whole.refused([take("chart"), over("better", 10, 20)])).toMatch(/It can change anything at 20\.00–22\.00 s.*What changed after the review stays: 10\.00–20\.00 s\./);
  // They changed only the start of it, so the rest is still open.
  const start = graphic();
  start.other([{ op: "splitClip", clipId: "chart", at: 12, newClipId: "rest" }, change("chart", { transform: { scale: 1.3 } })]);
  expect(start.refused([take("chart"), take("rest"), over("better", 10, 20)])).toMatch(/picture at 10\.00–12\.00 s.*What changed after the review stays: 10\.00–12\.00 s\./);
  start.save([take("rest"), over("better", 12, 20)]);
  // They took the line out. Reading the review again is no reason to bring it back.
  const gone = saves(film(), [{ start: 33, end: 35 }]);
  gone.other([cut(33, 35)]);
  expect(gone.refused([{ op: "rippleInsertGap", at: 33, duration: 2 },
    { op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 33, 35, 33) }], { whole: true })).toMatch(/taken out after the review, which it puts back/);
  gone.save([over("better", 31, 32)]);
  // Between two of its own saves too.
  const between = graphic();
  between.save([over("better", 20, 21, { id: "mine" })]);
  between.other([change("mine", { opacity: 0.5 })]);
  between.save([over("quote", 21, 22)]);
  expect(between.refused([take("mine")])).toMatch(/picture at 20\.00–21\.00 s.*What changed after the review stays/);
});

it("goes on repairing after a change to the whole video or somewhere else", () => {
  const run = saves(film(), [{ start: 17, end: 19 }]);
  run.other(["shot0", "shot25", "shot45"].map(id => change(id, { volume: 0.7 })));
  run.other([take("quote")]);
  run.other([cut(2, 4)]);
  run.save([take("chart"), over("better", 8, 18)]);
  expect(run.refused([over("quote", 38, 48)])).toMatch(/picture at 38\.00–48\.00 s/);
});

/** The editor kept what a change did between two versions, at its place on the second. */
const keep = (from: string, to: string, start: number, end = start, more: Partial<NonNullable<Change["kept"]>[number]> = {}): Partial<Change> => ({
  id: "chg_kept", state: "approved", author: { type: "agent", name: "Scarlet" }, fromVersion: from, toVersion: to, ranges: [{ start, end }],
  kept: [{ spot: 0, threadId: "t", at: "2026-12-14T00:00:00Z", ...more }],
});
/** The film with one more thing done to it, which the editor kept, and the version before that. */
function keptOn(ops: TimelineOp[], start: number, end = start, more: { automatic?: true } = {}, first = film()) {
  const reviewed = { ...applyOps(first, ops), version: "v1" };
  return { reviewed, with: { earlier: [{ ...first, version: "v0" }], keeps: [keep("v0", "v1", start, end, more)] } };
}

it("closes the place of an edit the editor kept beside the problem", () => {
  const beside = keptOn([over("quote", 36, 38, { id: "theirs" })], 36, 38);
  const run = saves(beside.reviewed, [{ start: 33, end: 35 }], beside.with);
  expect(run.refused([over("better", 34, 37)])).toMatch(/picture at 36\.00–37\.00 s\..*What the editor decided stays: 36\.00–38\.00 s\./);
  run.save([over("better", 34, 36)]);
  // Neither what they kept in another mix nor what Scarlet kept for itself decides anything here.
  const elsewhere = { ...applyOps(film(), [over("quote", 36, 38, { id: "theirs" })]), version: "v1" };
  saves({ ...elsewhere, version: "mix" }, [{ start: 33, end: 35 }], { ...beside.with, earlier: [...beside.with.earlier, elsewhere], mix: true }).save([take("theirs"), over("better", 34, 37)]);
  const automatic = keptOn([over("quote", 36, 38, { id: "theirs" })], 36, 38, { automatic: true });
  saves(automatic.reviewed, [{ start: 33, end: 35 }], automatic.with).save([take("theirs"), over("better", 34, 37)]);
});

it("leaves a graphic the editor kept where the problem is, and still fixes the words under it", () => {
  const { reviewed, with: kept } = keptOn([over("better", 10, 20, { id: "theirs" }), take("chart")], 10, 20);
  const run = saves(reviewed, [{ start: 17, end: 19 }], kept);
  for (const ops of [[take("theirs"), over("logo", 10, 20)], [change("theirs", { transform: { scale: 0.8 } })], [cut(17, 18), take("theirs")]])
    expect(run.refused(ops)).toMatch(/changes an edit the editor kept at 10\.00–20\.00 s\..*What the editor decided stays: 10\.00–20\.00 s\./);
  // Something new over it would hide it.
  expect(run.refused([over("quote", 18, 20.5)])).toMatch(/changes an edit the editor kept at 10\.00–20\.00 s\./);
  run.save([over("quote", 20, 21)]);
  run.save([cut(17, 18)]);
  // The shot under it was no part of what they kept.
  run.save([change("shot0", { transform: { x: 0.1 } })]);
  // The words are still open under one that went in with the footage, in the change that built the video.
  const built = saves(film(), [{ start: 17, end: 19 }], { earlier: [{ ...emptyTimeline("demo"), version: "v0" }], keeps: [keep("v0", "v1", 10, 20)] });
  built.save([cut(17, 18)]);
  expect(built.refused([take("chart")])).toMatch(/changes an edit the editor kept at 10\.00–19\.00 s\./);
  // Cutting everything under a short one would take it out as well.
  const short = keptOn([over("logo", 17.5, 18)], 17.5, 18);
  expect(saves(short.reviewed, [{ start: 17, end: 19 }], short.with).refused([cut(17, 18.5)])).toMatch(/changes an edit the editor kept at 17\.50–18\.00 s\./);
  // Named as the problem, it is theirs to answer.
  const named = saves(reviewed, [{ start: 17, end: 19, changeId: "chg_kept", spot: 0 }], kept);
  expect(named.refused([take("theirs")])).toMatch(/Nothing reported is left for it to change, so finish without it\. What the editor decided stays: /);
});

it("leaves a framing the editor kept, with room for a graphic over it, and a graphic they kept out", () => {
  const framed = keptOn([change("shot25", { transform: { scale: 1.3 } })], 25, 45);
  const run = saves(framed.reviewed, [{ start: 33, end: 35 }], framed.with);
  expect(run.refused([change("shot25", { transform: { scale: 1 } })])).toMatch(/changes an edit the editor kept at 25\.00–45\.00 s\./);
  run.save([over("better", 32, 36)]);
  const out = keptOn([take("chart")], 10, 20);
  const without = saves(out.reviewed, [{ start: 17, end: 19 }], out.with);
  // Drawn again it would be a new file, so nothing new goes there.
  for (const graphic of ["chart", "better"]) expect(without.refused([over(graphic, 14, 20)])).toMatch(/changes an edit the editor kept at 10\.00–20\.00 s\./);
  without.save([change("shot0", { transform: { x: 0.1 } }), over("better", 20, 21)]);
});

/** One long take, so a cut in it joins two parts of the same shot. */
function uncut() {
  const tl = film();
  tl.tracks[0]!.clips = [makeMediaClip("camera", 0, 30, 0, { id: "shot0" }), makeMediaClip("camera", 30, 65, 30, { id: "shot30" })];
  return tl;
}
const putBack = (at: number, sourceIn: number): TimelineOp[] =>
  [{ op: "rippleInsertGap", at, duration: 1 }, { op: "addClip", trackId: "v1", clip: makeMediaClip("camera", sourceIn, sourceIn + 1, at) }];

it("leaves a cut the editor kept joined as they heard it, at the start and the end of the video too", () => {
  const { reviewed, with: kept } = keptOn([cut(25, 30)], 25, 25, {}, uncut());
  const run = saves(reviewed, [{ start: 22, end: 24.5 }], kept);
  for (const ops of [putBack(25, 25), [cut(24.5, 25)]]) expect(run.refused(ops)).toMatch(/changes an edit the editor kept at 25\.00 s\./);
  run.save([cut(23, 23.5)]);
  run.save([over("better", 23, 26)]);

  const start = keptOn([cut(0, 5)], 0), opening = saves(start.reviewed, [{ start: 1, end: 2 }], start.with);
  expect(opening.refused(putBack(0, 4))).toMatch(/changes an edit the editor kept at 0\.00 s\./);
  opening.save([cut(1, 1.5)]);
  const end = keptOn([cut(55, 60)], 55), ending = saves(end.reviewed, [{ start: 53, end: 54 }], end.with);
  expect(ending.refused(putBack(55, 55))).toMatch(/changes an edit the editor kept at 55\.00 s\./);
  ending.save([cut(53, 53.5)]);
});

it("leaves a kept cut as it stood when they kept it, whatever was laid over it since", () => {
  const first = { ...uncut(), version: "v0" }, made = { ...applyOps(first, [cut(25, 30)]), version: "made" };
  // Cut a little deeper by a later save, then kept, then reframed on both sides.
  const kept = { ...applyOps(made, [cut(24.5, 25)]), version: "kept" };
  const reviewed = { ...applyOps(kept, ["shot0", "shot30"].map(id => change(id, { transform: { scale: 1.2 } }))), version: "v1" };
  const run = saves(reviewed, [{ start: 22, end: 23.5 }], { earlier: [first, made, kept],
    keeps: [keep("v0", "made", 25, 25, { place: { version: "kept", range: { start: 23, end: 26 } } })] });
  for (const ops of [putBack(24.5, 24.5), [cut(24, 24.5)]]) expect(run.refused(ops)).toMatch(/changes an edit the editor kept at 24\.50 s\./);
  run.save([cut(23.5, 24)]);
});

it("knows a kept cut that a first cut made by leaving footage out", () => {
  const empty = { ...emptyTimeline("demo"), version: "v0" }, all = { ...uncut(), version: "all" };
  const reviewed = { ...applyOps(all, [cut(25, 30)]), version: "v1" };
  const change = { ...keep("v0", "v1", 0, 60, { place: { version: "v1", range: { start: 23.5, end: 26.5 } } }), firstCut: true,
    leftOut: { version: "all", joins: [{ at: 25, removed: { start: 25, end: 30 } }] } } as Partial<Change>;
  const run = saves(reviewed, [{ start: 22, end: 24 }], { earlier: [empty, all], keeps: [change] });
  for (const ops of [putBack(25, 25), [cut(24.5, 25)]]) expect(run.refused(ops)).toMatch(/changes an edit the editor kept at 25\.00 s\./);
  run.save([cut(24, 24.5)]);
});

/** Something the editor changed themself, with no request behind it. */
const byHand = (start: number, end: number): Partial<Change> =>
  ({ id: "chg_hand", state: "approved", author: { type: "human", name: "Editor" }, fromVersion: "v0", toVersion: "v1", ranges: [{ start, end }] });

it("leaves what the editor rejected, adjusted or undid themself", () => {
  const after = (first: Timeline, ops: TimelineOp[], start: number, end: number, finding: { start: number; end: number; changeId?: string; spot?: number }) =>
    saves({ ...applyOps(first, ops), version: "v1" }, [finding], { earlier: [{ ...first, version: "v0" }], keeps: [byHand(start, end)] });
  // They put a cut back. Its footage plays on whole, however the repair frames it.
  const back = after(applyOps(uncut(), [cut(25, 26)]), putBack(25, 25), 25, 26, { start: 24, end: 27 });
  for (const at of [25, 25.5]) expect(back.refused([cut(at, at + 0.5)])).toMatch(/changes the editor’s own change at 25\.00–26\.00 s\..*What the editor decided stays: 25\.00–26\.00 s\./);
  const again = back.head().tracks[0]!.clips.find(c => c.timelineIn === 25)!;
  back.save([change(again.id, { transform: { x: 0.1 } }), cut(24, 25)]);
  expect(back.refused([cut(24, 25)])).toMatch(/changes the editor’s own change at 24\.00–25\.00 s\./);
  // They moved a cut's edge: the join is theirs, and so is what they brought back.
  const all = { ...uncut(), version: "all" }, deep = { ...applyOps(all, [cut(25, 27)]), version: "v0" };
  const moved = saves({ ...applyOps(deep, putBack(25, 26)), version: "v1" }, [{ start: 22, end: 24.8 }], { earlier: [all, deep],
    keeps: [{ ...byHand(25, 26), leftOut: { version: "all", joins: [{ at: 25, removed: { start: 25, end: 26 } }] } }] });
  for (const ops of [[cut(24.5, 25)], putBack(25, 25)]) expect(moved.refused(ops)).toMatch(/changes the editor’s own change at 25\.00–26\.00 s\./);
  moved.save([cut(23, 23.5)]);
  // They took a graphic out, and made one shorter to show the shot.
  const out = after(film(), [take("chart")], 10, 20, { start: 17, end: 19 });
  expect(out.refused([over("better", 14, 20)])).toMatch(/changes the editor’s own change at 10\.00–20\.00 s\./);
  const shorter = after(film(), [change("chart", { sourceOut: 6 })], 16, 20, { start: 17, end: 19 });
  for (const ops of [[change("chart", { sourceOut: 10 })], [over("better", 16, 20)]]) expect(shorter.refused(ops)).toMatch(/changes the editor’s own change at 16\.00–20\.00 s\./);
  shorter.save([over("better", 20, 21)]);
  // They took a sound out. Another one can go there, but not that one.
  const scored = film();
  scored.tracks.push({ id: "fx", kind: "audio", name: "Sounds", muted: false, hidden: false, clips: [makeMediaClip("broll", 0, 2, 16, { id: "whoosh" })] });
  const heard = after(scored, [take("whoosh")], 16, 18, { start: 17, end: 19 });
  const sound = (from: number): TimelineOp => ({ op: "addClip", trackId: "fx", clip: makeMediaClip("broll", from, from + 2, 16) });
  expect(heard.refused([sound(0)])).toMatch(/changes the editor’s own change at 16\.00–18\.00 s\./);
  heard.save([sound(5)]);
  // Named as the problem, it is theirs to answer.
  const named = after(film(), [change("chart", { sourceOut: 6 })], 16, 20, { start: 12, end: 13, changeId: "chg_hand", spot: 0 });
  expect(named.refused([take("chart")])).toMatch(/Nothing reported is left for it to change/);
});

it.each([
  ["rejected it", "20.00–26.00"], ["dragged its start back", "20.00–20.80"], ["undid it", "20.00–26.00"],
] as const)("never cuts again what came back when the editor %s", (how, back) => onEngine((ctx, id) => {
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(id, { id: "camera", name: "camera.mov", kind: "video", path: "camera.mov" }, "ready");
  const first = storeVersion(ctx, id, timelineFromKeepRanges(id, "camera", [{ start: 0, end: 60 }]), { parent: null });
  const made = storeVersion(ctx, id, applyOps(first, [cut(20, 26)]), { parent: first.version, changeId: "chg_aside" });
  ctx.repos.changes.put({ id: "chg_aside", projectId: id, description: "Cut the aside", author: { type: "agent", id: "sample", name: "Sample" }, state: "approved", threadId: "thread",
    fromVersion: first.version, toVersion: made.version, appliedOnto: first.version, appliedVersion: made.version, ops: [cut(20, 26)], timelineEdits: [{ label: "Cut the aside", range: { start: 20, end: 20 } }],
    noteIds: [], renders: [], ranges: [{ start: 20, end: 20 }], createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z" });
  const { branch = "main" } = ctx.repos.projects.update(id, { head: made.version });
  const aside = { changeId: "chg_aside", spot: 0, label: "Cut the aside", range: { start: 20, end: 20 }, at: 20, before: { version: first.version, removed: { start: 20, end: 26 } } };
  const { change } = how === "rejected it" ? rejectEdits(ctx, user, id, "thread", [aside], made.version, branch)
    : how === "undid it" ? recordHistoryEdit(ctx, user, id, made.version, "revert", made.version, branch)
      : adjustAppliedCut(ctx, user, id, "thread", aside, { start: 20.8, end: 26 }, made.version, branch);
  const video = ctx.repos.versions.get(id, change.toVersion)!.timeline;
  const repairs = (...ops: TimelineOp[]) => () => guardReviewRepair(ctx, repairOf(video, [{ start: 19, end: 21, check: "This is said twice." }]), video, applyOps(video, ops), ops);
  const theirs = new RegExp(`changes the editor’s own change at ${back} s\\.`);
  expect(repairs(cut(20.2, 20.6))).toThrow(theirs);
  expect(repairs(cut(19, 19.5))).not.toThrow();
  // Saved before what came back was recorded.
  ctx.repos.changes.put({ ...change, ranges: [] });
  expect(repairs(cut(20.2, 20.6))).toThrow(theirs);
  expect(repairs(cut(19, 19.5))).not.toThrow();
}));

it("reads what the editor decided far from its passages once, however often a repair saves", () => {
  const named = (version: string, from: Timeline, ...ops: TimelineOp[]) => ({ ...applyOps(from, ops), version });
  const whole = named("whole", footage()), near = named("near", whole, cut(10, 11)), made = named("made", near, cut(40, 42)), back = named("back", near);
  const noted = named("noted", back, { op: "addMarker", marker: { id: "note", time: 50, text: "Ask for the logo", kind: "note", resolved: false } });
  const reviewed = named("reviewed", noted, cut(30, 31)), fixed = named("fixed", reviewed, cut(6, 6.5)), line = [whole, near, made, back, noted, reviewed, fixed];
  const byHand = (from: Timeline, to: Timeline, change: Partial<Change>): Partial<Change> => ({ id: to.version, projectId: "demo", state: "approved", author: { type: "human", id: "editor", name: "Editor" },
    fromVersion: from.version, toVersion: to.version, appliedOnto: from.version, appliedVersion: to.version, ...change });
  const ctx = library({ timelines: line, saves: line.slice(1).map((t, i) => ({ version: t.version, parent: line[i]!.version, changeId: t.version, taskId: t === fixed ? "task" : undefined })), changes: [
    byHand(whole, near, { ranges: [{ start: 10, end: 10 }] }),
    // A cut they rejected, saved before what came back was recorded: it says where that plays.
    byHand(made, back, { ranges: [], rejects: true, timelineEdits: [{ label: "Cut the aside", range: { start: 40, end: 42 } }] }),
    byHand(back, noted, { ranges: [] }),
  ] });
  const task = repairOf(reviewed, [{ start: 8, check: "This is said twice." }]), get = vi.spyOn(ctx.repos.versions, "get");
  const reads = (before: Timeline, op: TimelineOp) => {
    get.mockClear();
    guardReviewRepair(ctx, task, before, applyOps(before, [op]), [op]);
    return get.mock.calls.map(([, version]) => version).sort();
  };
  expect(reads(reviewed, cut(6, 6.5))).toEqual(["back", "near", "whole"]);
  expect(reads(fixed, cut(7, 7.5))).toEqual(["near", "reviewed", "whole"]);
  expect(() => reads(fixed, cut(9, 10))).toThrow(/the editor’s own change at 9\.50 s/);
});

it.each(["the final review", "the spoken directions"])("looks again at a picture it repaired when %s finished first", order => onEngine((ctx, projectId) => {
  const user = localUser(ctx), named = (kind: Task["kind"]) => ctx.repos.tasks.select("kind = ?", [kind], "rowid");
  const done = (task: Task, summary: string) => completeTask(ctx, ctx.repos.tasks.get(task.id)!, { state: "done", summary });
  const save = (task: Task, ops: TimelineOp[], start: number, end: number) => proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", skipRender: true,
    description: "Made a change", ops, timelineEdits: [{ label: "Made a change", range: { start, end } }] });
  ctx.repos.projects.putMedia(projectId, { id: "camera", name: "camera.mov", kind: "video", path: "camera.mov", duration: 30, hasAudio: true, transcriptId: "words" }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "chart", name: "chart.mov", kind: "graphic", path: "chart.mov", duration: 5 }, "ready");
  ctx.repos.transcripts.put({ projectId, id: "words", mediaId: "camera", segments: [{ id: "direction", start: 10, end: 14, text: "Put the demos here", words: [] }] });
  const task = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Edit this talk", createdBy: { type: "human", name: "Editor" }, state: "running" });
  save(task, [{ op: "addClip", trackId: "v1", clip: makeMediaClip("camera", 0, 30, 0) }], 0, 30);
  submitDialogueCuts(ctx, user, projectId, { taskId: task.id, fromVersion: resolveTimeline(ctx, ctx.repos.projects.header(projectId)!).version, description: "Cut the asides",
    cuts: [{ start: 10, end: 14, review: false, kind: "coaching", reason: "A note to the editor." }] });
  save(task, [{ op: "addTrack", track: { id: "over", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [makeMediaClip("chart", 0, 5, 18, { id: "prices", volume: 0 })] } }], 18, 23);
  done(task, "Done");
  const [review] = named("watch_review_check"), [directions] = named("instruction_check");
  const answers = [() => done(review!, JSON.stringify([{ start: 18, end: 23, check: "The chart shows last year’s prices.", picture: "It shows last year’s prices as the speaker gives this year’s." }])),
    () => done(directions!, JSON.stringify([{ id: 1, status: "repair", todo: "Show the demos." }]))];
  for (const answer of order === "the final review" ? answers : answers.reverse()) answer();
  const [repair, ...more] = named("edit").filter(t => t.context.reviewRepair);
  expect(more).toEqual([]);
  expect(repair!.context.reviewRepair!.findings).toHaveLength(2);
  const run = saveTask(ctx, { ...repair!, state: "running" });
  save(run, [{ op: "updateClip", clipId: "prices", patch: { transform: { scale: 0.8 } } }], 18, 23);
  done(run, "Fixed the chart.");
  expect(named("watch_review_check").filter(t => t.context.checksTaskId === run.id)).toHaveLength(1);
}));

it("lets go of a Keep once a later request changed what was kept, or when it spans most of the video", () => {
  const { reviewed: first, with: kept } = keptOn([over("better", 10, 20, { id: "theirs" }), take("chart")], 10, 20);
  // They asked for it bigger after keeping it, and the review read that.
  const reviewed = { ...applyOps(first, [change("theirs", { transform: { scale: 1.3 } })]), version: "v2" };
  saves(reviewed, [{ start: 17, end: 19 }], { ...kept, earlier: [...kept.earlier, first] }).save([take("theirs"), over("chart", 10, 20)]);
  const whole = keptOn(["shot0", "shot25", "shot45"].map(id => change(id, { transform: { scale: 1.1 } })), 0, 60);
  saves(whole.reviewed, [{ start: 17, end: 19 }], whole.with).save([change("shot0", { transform: { scale: 1 } })]);
});

it("leaves what it added once the editor kept it, and goes on with the rest", () => {
  const keeps: Partial<Change>[] = [];
  const run = saves(film(), [{ start: 17, end: 19 }], { keeps });
  run.save([over("better", 20, 22, { id: "mine" })]);
  keeps.push(keep("v1", "v2", 20, 22));
  run.save([{ op: "splitClip", clipId: "chart", at: 15, newClipId: "end" }, take("end")]);
  expect(run.refused([take("mine")])).toMatch(/changes an edit the editor kept at 20\.00–22\.00 s\..*What the editor decided stays: 20\.00–22\.00 s\./);
});

it("checks a save on the version it was written on, even one the repair has moved on from", () => {
  const run = saves(film(), [{ start: 33, end: 35 }]);
  const reviewed = run.head();
  run.save([cut(33, 34)]);
  expect(run.refused([over("better", 35, 38)], { on: reviewed })).toBeUndefined();
  expect(run.refused([over("better", 35, 38)])).toMatch(/picture at 37\.00–38\.00 s/);
  expect(run.refused([over("better", 40, 41)], { on: reviewed })).toMatch(/reported passages/);
});

it("replaces a graphic only inside the stretch the editor marked for new pictures", () => {
  const run = saves(film(), [{ start: 17, end: 19 }], { marks: [{ start: 15, end: 55 }] });
  expect(run.refused([take("chart"), over("better", 10, 20)])).toMatch(/picture at 10\.00–15\.00 s/);
  run.save([{ op: "splitClip", clipId: "chart", at: 15, newClipId: "marked" }, take("marked"), over("better", 15, 20)]);
  expect(saves(film(), [{ start: 17, end: 19 }], { marks: [{ start: 12, end: 55 }] }).refused([take("chart"), over("better", 10, 20)])).toMatch(/changes the picture at 10\.00–12\.00 s\./);
});
