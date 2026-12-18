import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { applyOps, shiftClip, splitClip, trimHead, type TimelineOp } from "./ops.js";
import { HistoryConflict, historyLineage, planRevert, replayHistoryEdit, withoutUndone } from "./history.js";
import { crossfadeJoins, rippleJoins } from "./joinCrossfade.js";
import { splitJoinOps } from "./splitJoin.js";
import { adjustCut, putBackCut } from "./putBack.js";
import { changedSpots } from "./rebase.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { CaptionClip, Timeline } from "./timelineSchema.js";
import type { Change } from "./changeSchema.js";
import { clipEnd, timelineDuration } from "./time.js";

it("keeps a later ripple cut on the same source footage when undoing an earlier cut", () => {
  const original = emptyTimeline("project");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0)];
  const base = applyOps(original, [{ op: "rippleDelete", start: 2, end: 4 }]);
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 10, end: 12 }];
  const later = applyOps(base, ops);
  const result = replayHistoryEdit(base, later, original, { ops, ranges: [] } as unknown as Change, 30);
  expect(result.tracks[0]!.clips).toMatchObject([
    { sourceIn: 0, sourceOut: 12 }, { sourceIn: 14, sourceOut: 20, id: later.tracks[0]!.clips.at(-1)!.id },
  ]);
});

it("keeps several later cuts inside captions and under a colour when undoing an earlier cut", () => {
  const original = emptyTimeline("project");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0)];
  const line = (at: number): CaptionClip => ({ id: `line-${at}`, kind: "caption", enabled: true, text: `Line at ${at}`, timelineIn: at, timelineOut: at + 4 });
  original.tracks.push({ ...makeTrack("caption", "Captions", "captions"), clips: [line(20), line(28)] },
    { ...makeTrack("video", "Tint", "tint"), clips: [{ id: "tint", kind: "color", color: "#101010", opacity: 0.4, enabled: true, timelineIn: 0, timelineOut: 60 }] });
  const base = applyOps(original, [{ op: "rippleDelete", start: 10, end: 12 }]);
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 28, end: 28.5 }, { op: "rippleDelete", start: 20, end: 20.5 }];
  const later = applyOps(base, ops);
  const result = replayHistoryEdit(base, later, original, { ops, ranges: [] } as unknown as Change, 30);
  expect(result.tracks.map(t => t.clips.map(c => [c.timelineIn, clipEnd(c)]))).toEqual([
    [[0, 22], [22, 29.5], [29.5, 59]], [], [[20, 22], [22, 23.5], [27.5, 29.5], [29.5, 31]], [[0, 22], [22, 29.5], [29.5, 59]],
  ]);
  // Each piece keeps the id the later edit gave it. The colour's own split at 10 s went with the cut that made it.
  const ids = (t: Timeline, track: number) => t.tracks[track]!.clips.map(c => c.id);
  expect(ids(result, 2)).toEqual(ids(later, 2));
  expect(ids(result, 3)).toEqual(["tint", ...ids(later, 3).slice(-2)]);
});

it("keeps a later cut on frames whose footage works out a hair apart when undoing an earlier cut", () => {
  const original = emptyTimeline("project");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0)];
  const base = applyOps(original, [{ op: "rippleDelete", start: 10, end: 11 }]);
  // 481/30 s here is 511/30 s of the recording: added up the other way, it ends in another last digit.
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 466 / 30, end: 481 / 30 }];
  const later = applyOps(base, ops);
  const result = replayHistoryEdit(base, later, original, { ops, ranges: [] } as unknown as Change, 30);
  expect(result.tracks[0]!.clips).toMatchObject([
    { sourceIn: 0, sourceOut: expect.closeTo(496 / 30, 9) }, { sourceIn: expect.closeTo(511 / 30, 9), sourceOut: 60, id: later.tracks[0]!.clips.at(-1)!.id },
  ]);
});

it("keeps the cuts that went in from a pass applied with a call skipped when undoing an earlier cut", () => {
  const original = emptyTimeline("project");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0)];
  const cut = (start: number, end: number): TimelineOp => ({ op: "rippleDelete", start, end });
  const sources = (t: Timeline) => t.tracks[0]!.clips.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut]);
  const base = applyOps(original, [cut(2, 4)]);
  // The pass staged three cuts on that version, later ones first, and keeps them all. The first two touch, so its
  // review counted them as one call. The editor skipped that call: the version saved has only the last cut.
  const pass = { ops: [cut(10, 12), cut(6, 7), cut(5, 6)], ranges: [], restoredCuts: [0] } as unknown as Change;
  const later = applyOps(base, [cut(10, 12)]);
  const result = replayHistoryEdit(base, later, original, pass, 30);
  expect(result.tracks[0]!.clips).toMatchObject([
    { sourceIn: 0, sourceOut: 12 }, { sourceIn: 14, sourceOut: 20, id: later.tracks[0]!.clips.at(-1)!.id },
  ]);
  // Skipping the other call instead leaves the two cuts that touch, saved as the one cut the review listed.
  expect(sources(replayHistoryEdit(base, applyOps(base, [cut(5, 7)]), original, { ...pass, restoredCuts: [1] }, 30))).toEqual([[0, 7], [9, 20]]);
  // With every call skipped the pass changed nothing, and there is nothing to keep.
  expect(replayHistoryEdit(base, { ...base, version: "kept" }, original, { ...pass, restoredCuts: [0, 1] }, 30)).toBe(original);

  // Applied onto an edit that had moved since the pass was staged, its cuts are found where they were proposed.
  const trimmed = { ...applyOps(base, [cut(0, 1)]), version: "moved" };
  const moved = replayHistoryEdit(trimmed, applyOps(trimmed, [cut(9, 11)]), applyOps(original, [cut(0, 1)]),
    { ...pass, fromVersion: "staged" }, 30, () => ({ ...base, version: "staged" }));
  expect(sources(moved)).toEqual([[1, 12], [14, 20]]);
});

it("puts Scarlet's crossfade back on a later cut's joins when undoing an earlier cut", () => {
  const original = emptyTimeline("project");
  original.tracks[1]!.clips = [makeMediaClip("take", 0, 20, 0)];
  const base = applyOps(original, [{ op: "rippleDelete", start: 2, end: 4 }]);
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 10, end: 12 }];
  const { timeline: later, fades } = crossfadeJoins(applyOps(base, ops), undefined, rippleJoins(ops), 0.08);
  const change = { ops, ranges: [], joinFades: { duration: 0.08, fades, plain: [] } } as unknown as Change;
  // Its ops hold only the removal: replayed without the fades, the saved cut doesn't match and the undo is refused.
  expect(() => replayHistoryEdit(base, later, original, { ops, ranges: [] } as unknown as Change, 30)).toThrow(HistoryConflict);
  const result = replayHistoryEdit(base, later, original, change, 30);
  expect(result.tracks[1]!.clips).toMatchObject([
    { timelineIn: 0, sourceIn: 0, sourceOut: 12.04, audioFadeOut: 0.08 },
    { timelineIn: 11.96, sourceIn: 13.96, sourceOut: 20, audioFadeIn: 0.08, id: later.tracks[1]!.clips.at(-1)!.id },
  ]);
});

it("puts Scarlet's crossfade back where the undone cut was in the same shot, which then plays whole up to the later one", () => {
  const original = emptyTimeline("project");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 80, 0, { id: "take" })];
  const base = applyOps(original, [{ op: "rippleDelete", start: 10, end: 12 }]);
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 24, end: 26 }];
  const { timeline: later, fades } = crossfadeJoins(applyOps(base, ops), undefined, rippleJoins(ops), 0.08);
  const result = replayHistoryEdit(base, later, original, { ops, ranges: [], joinFades: { duration: 0.08, fades, plain: [] } } as unknown as Change, 30);
  const last = later.tracks[0]!.clips.at(-1)!.id;
  expect(result.tracks.map(t => t.clips)).toMatchObject([
    [{ id: "take", sourceIn: 0, sourceOut: 26, volume: 0 }, { id: last, timelineIn: 26, sourceIn: 28, sourceOut: 80, volume: 0 }], [],
    [{ id: "take_audio", timelineIn: 0, sourceIn: 0, sourceOut: 26.04, audioFadeOut: 0.08 }, { id: `${last}_audio`, timelineIn: 25.96, sourceIn: 27.96, sourceOut: 80, audioFadeIn: 0.08 }],
  ]);
});

it.each([["the picture's own sound", 0], ["a sound track", 1]] as const)("puts Scarlet's crossfades on the later cuts' own joins where %s plays the same footage twice", (_, on) => {
  const original = emptyTimeline("project");
  // The last 10 s of the first shot play again at the start of the second, and one request cut both.
  original.tracks[on]!.clips = [makeMediaClip("take", 30, 50, 0), makeMediaClip("take", 40, 80, 20), makeMediaClip("ending", 0, 20, 60)];
  const base = applyOps(original, [{ op: "rippleDelete", start: 70, end: 72 }]);
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 24, end: 26 }, { op: "rippleDelete", start: 3, end: 4 }];
  const { timeline: later, fades } = crossfadeJoins(applyOps(base, ops), undefined, rippleJoins(ops), 0.08);
  const result = replayHistoryEdit(base, later, original, { ops, ranges: [], joinFades: { duration: 0.08, fades, plain: [] } } as unknown as Change, 30);
  const heard = result.tracks.flatMap(t => t.clips).filter(c => c.kind === "media" && c.volume).sort((a, b) => a.timelineIn - b.timelineIn);
  expect(heard.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut, c.audioFadeIn, c.audioFadeOut].map(n => Math.round(n * 1000) / 1000)))
    .toEqual([[30, 33.04, 0, 0.08], [33.96, 50, 0.08, 0], [40, 44.04, 0, 0.08], [45.96, 80, 0.08, 0], [0, 20, 0, 0]]);
});

it("preserves independent properties and refuses dependent edits", () => {
  const original = emptyTimeline("project");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "take" })];
  const volume = (n: number): TimelineOp => ({ op: "updateClip", clipId: "take", patch: { volume: n } });
  const applied = applyOps(original, [volume(0.5)]);
  const later = applyOps(applied, [{ op: "updateClip", clipId: "take", patch: { opacity: 0.4 } }]);
  expect(replayHistoryEdit(applied, later, original, null, 30).tracks[0]!.clips[0]).toMatchObject({ volume: 1, opacity: 0.4 });
  expect(() => replayHistoryEdit(applied, applyOps(applied, [volume(0.2)]), original, null, 30)).toThrow("volume");
});

it("keeps the restored timeline name when replaying a later ripple", () => {
  const original = emptyTimeline("project", "Original");
  original.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0)];
  const renamed = { ...original, name: "Renamed" };
  const ops: TimelineOp[] = [{ op: "rippleDelete", start: 2, end: 3 }];
  const later = applyOps(renamed, ops);
  const result = replayHistoryEdit(renamed, later, original, { ops, ranges: [] } as unknown as Change, 30);
  expect(result.name).toBe("Original");
  expect(result.tracks).toEqual(later.tracks);
});

describe("historyLineage", () => {
  const versions = [
    { version: "v0", parent: null }, { version: "v1", parent: "v0" }, { version: "v2", parent: "v1" },
    { version: "side", parent: "v1" },
    { version: "undo", parent: "v2", revertsVersion: "v1" }, { version: "redo", parent: "undo", revertsVersion: "undo" },
  ];

  it("walks one branch back from its head, leaving other branches out", () => {
    expect([...historyLineage(versions, "v2").lineage]).toEqual(["v2", "v1", "v0"]);
    expect([...historyLineage(versions, "side").lineage]).toEqual(["side", "v1", "v0"]);
    expect(historyLineage(versions, "v2").undone.size).toBe(0);
  });

  it("counts an edit as undone by a revert, and as back again once that revert is itself undone", () => {
    expect([...historyLineage(versions, "undo").undone]).toEqual(["v1"]);
    expect([...historyLineage(versions, "redo").undone]).toEqual(["undo"]);
    expect([...historyLineage(versions, "redo").lineage]).toEqual(["redo", "undo", "v2", "v1", "v0"]);
  });

  it("is empty with no head or a head it doesn't know, and stops on a history that loops", () => {
    expect(historyLineage(versions, null).lineage.size).toBe(0);
    expect(historyLineage(versions, "gone").lineage.size).toBe(0);
    const loop = [{ version: "a", parent: "b" }, { version: "b", parent: "a" }];
    expect([...historyLineage(loop, "a").lineage]).toEqual(["a", "b"]);
    // A parent that was never saved ends the walk.
    expect([...historyLineage([{ version: "v1", parent: "lost" }], "v1").lineage]).toEqual(["v1"]);
  });
});

describe("planRevert", () => {
  type Entry = Parameters<typeof planRevert>[0][number];
  /** v0 is one 20 s take. Each step is an edit on the version before it: v1, v2, … with changes c1, c2, … */
  function story(steps: Array<TimelineOp[] | ((latest: Timeline) => TimelineOp[])>) {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "take" })];
    const timelines = new Map<string, Timeline>([["v0", { ...first, version: "v0" }]]);
    const changes = new Map<string, Change>();
    const versions: Entry[] = [{ version: "v0", parent: null, changeId: null }];
    let head = "v0";
    const latest = () => timelines.get(head)!;
    const add = (timeline: Timeline, entry: Omit<Entry, "version" | "parent">, ops?: TimelineOp[], more: Partial<Change> = {}) => {
      const parent = head, version = `v${versions.length}`;
      timelines.set(version, { ...timeline, version, parent });
      if (entry.changeId) changes.set(entry.changeId, { id: entry.changeId, ops, ranges: [], fromVersion: parent, ...more } as unknown as Change);
      versions.push({ version, parent, ...entry });
      return head = version;
    };
    const edit = (step: (typeof steps)[number]) => {
      const ops = typeof step === "function" ? step(latest()) : step;
      return add(applyOps(latest(), ops), { changeId: `c${versions.length}`, description: `Edit ${versions.length}` }, ops);
    };
    steps.forEach(edit);
    const revert = (target: string) => planRevert(versions, head, target, 30, id => timelines.get(id)!, id => changes.get(id) ?? null);
    /** Undo `target` and save the result as the next version, as the engine does. */
    const undo = (target: string) => add(revert(target), { changeId: null, revertsVersion: target, description: `Undo ${target}` });
    return { versions, timelines, changes, revert, undo, add, edit, latest };
  }
  const sources = (t: Timeline) => t.tracks[0]!.clips.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut]);
  const removeEarly: TimelineOp = { op: "rippleDelete", start: 2, end: 4 };
  const removeLate: TimelineOp = { op: "rippleDelete", start: 10, end: 12 };
  const quiet: TimelineOp = { op: "updateClip", clipId: "take", patch: { volume: 0.5 } };
  /** Turn down the last piece of the take, which neither removal touches. */
  const quietEnding = (t: Timeline): TimelineOp[] => [{ op: "updateClip", clipId: t.tracks[0]!.clips.at(-1)!.id, patch: { volume: 0.5 } }];
  const note: TimelineOp = { op: "addMarker", marker: { id: "note", time: 15, kind: "note", text: "Check", resolved: false } };

  it("returns the version before the latest edit when that is the one undone", () => {
    const { revert, timelines } = story([[removeEarly], [removeLate]]);
    expect(revert("v2")).toBe(timelines.get("v1"));
  });

  it("undoes an earlier edit and keeps the later ones on the same footage", () => {
    const { revert, timelines } = story([[removeEarly], [removeLate], quietEnding, [note]]);
    const result = revert("v1");
    // The first removal is back; the later one took source 12–14, and still does.
    expect(sources(result)).toEqual([[0, 12], [14, 20]]);
    expect(result.tracks[0]!.clips[1]).toMatchObject({ id: timelines.get("v4")!.tracks[0]!.clips[2]!.id, volume: 0.5 });
    // The marker was put 15 s into a cut that was 2 s shorter: it stays on the same footage.
    expect(result.markers).toMatchObject([{ id: "note", time: 17 }]);
  });

  it("undoes an edit right beside a later cut, or beside footage put back since", () => {
    const beside = story([[removeLate], [{ op: "rippleDelete", start: 10.125, end: 11 }]]);
    expect(sources(beside.revert("v1"))).toEqual([[0, 12.125], [13, 20]]);
    const card: TimelineOp = { op: "addTrack", track: { ...makeTrack("video", "Card", "card"), clips: [makeMediaClip("card", 0, 1, 1, { id: "card" })] } };
    const { revert, add, latest } = story([[removeEarly], [card]]);
    // Put back by hand: saved without its ops, and the shot before the cut runs on.
    const whole = structuredClone(latest());
    whole.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "take" })];
    add(whole, { changeId: null, description: "Put the cut back" });
    const result = revert("v2");
    expect(sources(result)).toEqual([[0, 20]]);
    expect(result.tracks.flatMap(t => t.clips.map(c => c.id))).toEqual(["take"]);
  });

  it("undoes a cut, a zoom or a shot's end when an earlier part of that shot was zoomed in on since", () => {
    const zoom = (id: string, start: number, end: number, scale: number): TimelineOp[] => [
      { op: "splitClip", clipId: "take", at: start, newClipId: id }, { op: "splitClip", clipId: id, at: end, newClipId: `${id}-rest` },
      { op: "updateClip", clipId: id, patch: { transform: { x: 0, y: 0, scale, rotation: 0 } } },
    ];
    const zoomed = applyOps(story([]).latest(), zoom("early", 3, 5, 1.5)).tracks[0]!.clips;
    expect(zoomed).toMatchObject([{ id: "take", sourceOut: 3 }, { id: "early", sourceIn: 3, sourceOut: 5, transform: { scale: 1.5 } }, { id: "early-rest", sourceIn: 5, sourceOut: 20 }]);
    for (const undone of [[removeLate], zoom("late", 10, 12, 1.2), [{ op: "rippleDelete", start: 15, end: 20 }] satisfies TimelineOp[]])
      expect(story([undone, zoom("early", 3, 5, 1.5)]).revert("v1").tracks[0]!.clips).toEqual(zoomed);
  });

  it("undoes a cut made tighter, or a look, under a later edit across that join", () => {
    const look = (type: string) => (t: Timeline): TimelineOp[] => t.tracks[0]!.clips.map(c => ({ op: "updateClip", clipId: c.id, patch: { effects: [{ type, params: {} }] } }));
    const looks = (t: Timeline) => t.tracks[0]!.clips.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut, ...c.effects.map(e => e.type)]);
    for (const tighter of [{ start: 1.2, end: 2 }, { start: 2, end: 2.8 }, { start: 1.2, end: 2.8 }])
      expect(looks(story([[removeEarly], [{ op: "rippleDelete", ...tighter }], look("blur")]).revert("v2"))).toEqual([[0, 2, "blur"], [4, 20, "blur"]]);
    const back: TimelineOp[] = [{ op: "rippleInsertGap", at: 2, duration: 1 }, { op: "updateClip", clipId: "take", patch: { sourceOut: 3 } }];
    expect(looks(story([[removeEarly], look("blur"), back]).revert("v2"))).toEqual([[0, 3], [4, 20]]);
  });

  it("undoes another recording put in place of a shot under a later edit to the shot beside it", () => {
    const look = (i: number) => (t: Timeline): TimelineOp[] => [{ op: "updateClip", clipId: t.tracks[0]!.clips[i]!.id, patch: { effects: [{ type: "blur", params: {} }] } }];
    const swap = (t: Timeline): TimelineOp[] => [{ op: "updateClip", clipId: t.tracks[0]!.clips[1]!.id, patch: { mediaId: "retake" } }];
    for (const [cuts, beside] of [[[removeEarly], 0], [[removeEarly, removeLate], 0], [[removeEarly, removeLate], 2]] as const) {
      const shots = applyOps(story([]).latest(), [...cuts]);
      const { revert } = story([[...cuts], swap, look(beside)]);
      expect(revert("v2").tracks[0]!.clips).toMatchObject(applyOps(shots, look(beside)(shots)).tracks[0]!.clips.map(({ id: _id, ...c }) => c));
    }
  });

  it("doesn’t lay a shot it brings back over what a later edit put in its place", () => {
    const outro = (t: Timeline): TimelineOp => ({ op: "addClip", trackId: t.tracks[0]!.id, clip: makeMediaClip("card", 0, 2, timelineDuration(t), { id: "outro" }) });
    const look = (t: Timeline): TimelineOp => ({ op: "updateClip", clipId: t.tracks[0]!.clips[0]!.id, patch: { effects: [{ type: "blur", params: {} }] } });
    for (const later of [(t: Timeline) => [outro(t)], (t: Timeline) => [outro(t), look(t)]]) {
      const { revert } = story([[removeEarly], (t) => [{ op: "removeClip", clipId: t.tracks[0]!.clips[1]!.id }], later]);
      expect(() => revert("v2")).toThrow(/depends on the timing of this edit/);
    }
  });

  it("takes footage it put in back out along with what a later edit laid on it", () => {
    const over = (id: string, at: number): TimelineOp => ({ op: "addTrack", track: { ...makeTrack("video", id, id), clips: [makeMediaClip(id, 0, 3, at, { id })] } });
    const { revert } = story([
      [{ op: "addClip", trackId: "v1", clip: makeMediaClip("outro", 0, 10, 20, { id: "outro" }) }],
      [over("card", 24)],
      [over("title", 5)],
    ]);
    expect(revert("v1").tracks.flatMap(t => t.clips.map(c => c.id))).toEqual(["take", "title"]);
  });

  it("refuses when a later edit changed a clip the undone edit had split", () => {
    const { revert } = story([[removeEarly], [quiet]]);
    expect(() => revert("v1")).toThrow(/Couldn’t keep “Edit 2” while undoing this edit: .*clip take changed since/);
  });

  it("refuses a version that isn't an edit on this branch", () => {
    const { revert, versions } = story([[removeEarly], [removeLate]]);
    versions.push({ version: "side", parent: "v1", changeId: null });
    for (const target of ["gone", "side", "v0"]) {
      expect(() => revert(target), target).toThrow(HistoryConflict);
      expect(() => revert(target)).toThrow("outside the current branch");
    }
  });

  it("refuses to undo the same edit twice", () => {
    const { revert, undo, timelines } = story([[removeEarly], [removeLate]]);
    expect(sources(timelines.get(undo("v1"))!)).toEqual([[0, 12], [14, 20]]);
    expect(() => revert("v1")).toThrow("already been undone");
    expect(() => revert("v1")).toThrow(HistoryConflict);
  });

  it("undoes an undo, bringing the edit back under the work done since", () => {
    const { revert, undo, edit, timelines } = story([[removeEarly], [removeLate]]);
    const undone = undo("v1");
    // Undone straight away, the cut is as it was before the undo.
    expect(revert(undone)).toBe(timelines.get("v2"));
    edit(quietEnding);
    const result = revert(undone);
    expect(sources(result)).toEqual(sources(timelines.get("v2")!));
    expect(result.tracks[0]!.clips.map(c => c.kind === "media" && c.volume)).toEqual([1, 1, 0.5]);
    // And the edit that came back can be undone again.
    undo(undone);
    expect(sources(revert("v1"))).toEqual([[0, 12], [14, 20]]);
  });

  it("says which later edit stands in the way, by its description or else its version, and why", () => {
    const louder: TimelineOp = { op: "updateClip", clipId: "take", patch: { volume: 0.2 } };
    const named = story([[quiet], [louder]]);
    expect(() => named.revert("v1")).toThrow(HistoryConflict);
    expect(() => named.revert("v1")).toThrow("Couldn’t keep “Edit 2” while undoing this edit: a later edit also depends on take.volume. The edit is unchanged.");
    delete named.versions[2]!.description;
    expect(() => named.revert("v1")).toThrow("Couldn’t keep “v2” while undoing");
  });

  it("keeps a later edit that was saved without its ops when it only touched other things", () => {
    const { revert, add, timelines } = story([[quiet]]);
    const marked = applyOps(timelines.get("v1")!, [{ op: "addMarker", marker: { id: "note", time: 5, kind: "note", text: "Check", resolved: false } },
      { op: "setTimeline", patch: { name: "Renamed" } }]);
    add(marked, { changeId: null });
    const result = revert("v1");
    expect(result).toMatchObject({ name: "Renamed", markers: [{ id: "note", time: 5 }] });
    expect(result.tracks[0]!.clips[0]).toMatchObject({ volume: 1 });
  });

  const set = (patch: Record<string, unknown>, clipId = "take"): TimelineOp => ({ op: "updateClip", clipId, patch });
  const effect = (type: string) => ({ type, params: {}, enabled: true });
  /** A zoom on 8–10 s of the take as Scarlet saves one: the take is split at both ends of it, and the piece between is framed. */
  const zoom: TimelineOp[] = [{ op: "splitClip", clipId: "take", at: 8, newClipId: "in" }, { op: "splitClip", clipId: "in", at: 10, newClipId: "out" },
    set({ transform: { x: 0, y: 0, scale: 1.3, rotation: 0 } }, "in")];

  it("takes an undone look off every piece a later zoom split its clip into", () => {
    const level = [{ time: 0, db: 0, ease: "linear" }, { time: 12, db: -12, ease: "linear" }];
    for (const look of [{ effects: [effect("grade")] }, { volume: 0.5, opacity: 0.4 }, { volumeKeyframes: level }, { audioFadeIn: 1, videoFadeIn: 1 }]) {
      // The video is as it would be with the zoom alone.
      expect(story([[set(look)], zoom]).revert("v1").tracks, JSON.stringify(look)).toEqual(story([zoom]).latest().tracks);
    }
    // A piece keeps what the later edit set on it besides.
    const quieter = [...zoom, set({ volume: 0.3 }, "out")];
    expect(story([[set({ effects: [effect("grade")] })], quieter]).revert("v1").tracks).toEqual(story([quieter]).latest().tracks);
  });

  it("takes an undone look off a piece saved without a name, and one moved to a track of its own", () => {
    const graded = [set({ effects: [effect("grade")] })];
    const halves = story([graded, [{ op: "splitClip", clipId: "take", at: 8 }]]).revert("v1");
    expect(halves.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.effects])).toEqual([[0, []], [8, []]]);
    const above: TimelineOp[] = [...zoom, { op: "addTrack", track: makeTrack("video", "Above", "above") }, { op: "moveClip", clipId: "in", timelineIn: 8, trackId: "above" }];
    expect(story([graded, above]).revert("v1").tracks).toEqual(story([above]).latest().tracks);
  });

  it("takes an undone look off the rest of a clip where a later edit gave a piece of it more of the same", () => {
    const place = (more: object) => ({ x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...more });
    const ending = (patch: Record<string, unknown>): TimelineOp[] => [{ op: "splitClip", clipId: "take", at: 15, newClipId: "ending" }, set(patch, "ending")];
    for (const [first, then, alone] of [
      [{ volume: 0.7 }, { volume: 0.3 }, { volume: 0.3 }],
      [{ transform: place({ scale: 1.1 }) }, { transform: place({ scale: 1.4 }) }, { transform: place({ scale: 1.4 }) }],
      // The later one was written with the place the undone one gave it, which goes.
      [{ transform: place({ x: 0.2 }) }, { transform: place({ x: 0.2, scale: 1.4 }) }, { transform: place({ scale: 1.4 }) }],
    ]) {
      // Without the first, the later one alone was made. A clip set back to its place has that written on it.
      const plays = (t: Timeline) => t.tracks[0]!.clips.map(c => c.kind === "media" && { ...c, transform: c.transform ?? place({}) });
      expect(plays(story([[set(first!)], ending(then!)]).revert("v1")), JSON.stringify(then)).toEqual(plays(story([ending(alone!)]).latest()));
    }
  });

  it("refuses to take a look off a piece where it can't tell what the later edit did", () => {
    const refused = (first: Record<string, unknown>, then: TimelineOp[], on: string) =>
      expect(() => story([[set(first)], then]).revert("v1")).toThrow(`Couldn’t keep “Edit 2” while undoing this edit: a later edit also depends on ${on}. The edit is unchanged.`);
    // It wrote a piece's effects itself, with the undone one among them.
    refused({ effects: [effect("grade")] }, [...zoom, set({ effects: [effect("grade"), effect("blur")] }, "in")], "in.effects");
    // Played forwards again, other footage plays where the zoom is.
    refused({ reverse: true }, zoom, "take");
    // It moved the piece to another time.
    refused({ volume: 0.5 }, [{ op: "splitClip", clipId: "take", at: 15, newClipId: "ending" }, { op: "moveClip", clipId: "ending", timelineIn: 30 }], "take");
  });

  it("takes an undone voice cleanup off the sound a later edit moved to a track of its own", () => {
    const clean = (t: Timeline) => t.tracks[0]!.clips.map(c => set({ effects: [effect("voiceCleanup")] }, c.id));
    const media = [{ id: "take", name: "take.mov", kind: "video", path: "take.mov", hasAudio: true, duration: 20 }] as MediaAsset[];
    // A J cut on the join at 2 s: both sides' sound plays from copies, the second one starting before its picture.
    const lead = (t: Timeline) => splitJoinOps(t, media, 30, [{ clipId: t.tracks[0]!.clips[1]!.id, shift: -0.2 }]).ops;
    const split = story([[removeEarly], clean, lead]), cut = split.timelines.get("v1")!;
    expect(split.latest().tracks.at(-1)!.clips).toMatchObject([{ effects: [{ type: "voiceCleanup" }] }, { effects: [{ type: "voiceCleanup" }] }]);
    expect(split.revert("v2").tracks).toEqual(applyOps(cut, lead(cut)).tracks);

    // Scarlet's crossfade on a later cut plays from copies too.
    const faded = story([clean]);
    const { timeline, fades } = crossfadeJoins(applyOps(faded.latest(), [removeLate]), undefined, rippleJoins([removeLate]), 0.04);
    faded.add(timeline, { changeId: "cut", description: "Cut a pause" }, [removeLate], { joinFades: { duration: 0.04, fades, plain: [] } });
    expect(faded.revert("v1").tracks).toEqual(timeline.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, effects: [] })) })));
  });

  it("undoes a look on the picture under later cuts that put the shot's sound on a track of its own", () => {
    const media = [{ id: "take", name: "take.mov", kind: "video", path: "take.mov", hasAudio: true, duration: 20 }] as MediaAsset[];
    // What is seen and heard: a copy of the sound still has the picture effects its shot had, where they do nothing.
    const plays = (t: Timeline) => t.tracks.map(track => track.clips.map(c => c.kind === "media" && { ...c, id: "", effects: track.kind === "audio" ? c.effects.filter(e => e.type !== "grade") : c.effects }));
    /** The take cut at 2 s, with the look on both pieces or not, then edited again one save at a time. */
    const edited = (look: boolean, lead: boolean) => {
      const video = story([[removeEarly]]);
      video.edit(t => look ? t.tracks[0]!.clips.map(c => set({ effects: [effect("grade")] }, c.id)) : []);
      if (lead) video.edit(t => splitJoinOps(t, media, 30, [{ clipId: t.tracks[0]!.clips[1]!.id, shift: -0.2 }]).ops);
      for (const start of lead ? [10] : [10, 14]) {
        const cut: TimelineOp[] = [{ op: "rippleDelete", start, end: start + 1 }];
        const { timeline, fades } = crossfadeJoins(applyOps(video.latest(), cut), undefined, rippleJoins(cut), 0.04);
        video.add(timeline, { changeId: `cut-${start}`, description: "Cut a pause" }, cut, { joinFades: { duration: 0.04, fades, plain: [] } });
      }
      return video;
    };
    for (const lead of [false, true]) expect(plays(edited(true, lead).revert("v2")), lead ? "a J cut, then a cut" : "two cuts").toEqual(plays(edited(false, lead).latest()));
  });

  describe("under a cut that was rejected since", () => {
    const laid: TimelineOp[] = [
      { op: "addTrack", track: { ...makeTrack("video", "B-roll", "over"), clips: [makeMediaClip("street", 0, 2, 12, { id: "street" }), makeMediaClip("boat", 0, 2, 17, { id: "boat" })] } },
      { op: "addTrack", track: { ...makeTrack("caption", "Captions", "captions"), clips: [{ id: "line", kind: "caption", enabled: true, text: "Hello", timelineIn: 11.5, timelineOut: 14.5 }] } },
      { op: "addMarker", marker: { id: "todo", time: 16, kind: "note", text: "Find a clip", resolved: false } }];
    const graded = [set({ effects: [effect("grade")] }, "street")];
    type Video = ReturnType<typeof story> & { start: number; end: number; by: string };
    /** The take with those laid over it, then `first`, and 11–15 s of it cut. `sooner` is how much shorter `first` made the video. */
    const cut = (first: TimelineOp[], sooner = 0): Video => {
      const start = 11 - sooner, end = 15 - sooner;
      return { ...story([laid, first, [{ op: "rippleDelete", start, end }]]), start, end, by: "c3" };
    };
    // Neither is saved with operations: only the edit it replaces, and where that plays now.
    const drag = (video: Video, by: number): Video => {
      const { start, end, latest, timelines, add } = video;
      add(adjustCut(latest(), start, end - start, 0, by, 30, undefined, { original: { timeline: timelines.get("v2")!, start } })!, { changeId: "dragged", description: "Adjusted · Cut" }, undefined,
        { timelineEdits: [{ label: "Cut", range: { start, end: start }, replaces: { changeId: "c3", spot: 0 } }] });
      return { ...video, end: end + by, by: "dragged" };
    };
    const reject = (video: Video, also = (t: Timeline) => t, original = "v2") => {
      const { start, end, by, latest, timelines, add, edit } = video;
      edit([{ op: "addMarker", marker: { id: "note", time: start - 6, kind: "note", text: "Check", resolved: false } }]);
      add(putBackCut(also(latest()), start, end - start, 30, { timeline: timelines.get(original)!, start })!, { changeId: "rejected", description: "Rejected · Cut" }, undefined,
        { rejects: true, timelineEdits: [{ label: "Cut", range: { start, end }, replaces: { changeId: by, spot: 0 } }] });
      return video;
    };
    /** Undone, the video is as it would be with the same made on it and never the first edit. */
    const undoes = (video: Video, without: Video, how?: string) => {
      const { tracks, markers } = video.revert("v2");
      expect(tracks, how).toEqual(without.latest().tracks);
      expect(markers, how).toEqual(without.latest().markers);
    };

    it.each<[string, TimelineOp[], number?]>([
      ["a look on a clip the cut took whole", graded],
      ["a look on the shot it was in", [set({ effects: [effect("grade")] })]],
      ["a zoom it took whole", [{ op: "splitClip", clipId: "take", at: 12, newClipId: "in" }, { op: "splitClip", clipId: "in", at: 14, newClipId: "out" }, zoom[2]!]],
      ["a clip taken off where it was", [{ op: "removeClip", clipId: "street" }]],
      ["a clip taken off after it", [{ op: "removeClip", clipId: "boat" }]],
      ["a clip moved there", [{ op: "moveClip", clipId: "street", timelineIn: 12.5, trackId: "over" }]],
      ["a caption corrected there", [set({ text: "Hello there" }, "line")]],
      ["a to-do taken off after it", [{ op: "removeMarker", markerId: "todo" }]],
      ["a cut before it", [removeEarly], 2],
    ])("undoes %s", (_, first, sooner) => undoes(reject(cut(first, sooner)), reject(cut([]))));

    it.each<[string, TimelineOp[]]>([
      ["a look on a clip the cut took whole", graded],
      ["a look on the shot it was in", [set({ effects: [effect("grade")] })]],
      ["a clip laid there", [{ op: "addClip", trackId: "over", clip: makeMediaClip("park", 0, 0.5, 14.2, { id: "park" }) }]],
      ["a caption corrected there", [set({ text: "Hello there" }, "line")]],
    ])("brings back %s, undone before the cut was rejected, once that is undone in turn", (_, first) => {
      const video = cut(first), undone = video.undo("v2");
      // The footage went back without it.
      reject(video, undefined, "v1");
      expect(video.revert(undone).tracks).toEqual(reject(cut(first)).latest().tracks);
    });

    // Rejecting a cut across a join of the first cut gives back what that left out too, so it isn't put back here by the version it was made on.
    it.each([["after an earlier edit undone too", true], ["before any edit undone", false]])("takes a look off a piece that came back with it and what the first cut left out beside it, laid %s", (_, early) => {
      const piece = (id: string, sourceIn: number, sourceOut: number, at: number, opacity = 1) => ({ ...makeMediaClip("take", sourceIn, sourceOut, at, { id }), opacity });
      const pieces = [piece("start", 0, 3, 0), piece("left", 5, 8, 3), piece("whole", 10, 12, 6), piece("right", 14, 20, 8)];
      const undone = (...before: number[]) => {
        const { undo, add, latest, revert, versions } = story([[{ op: "addMarker", marker: { id: "note", time: 1, text: "Note", kind: "note", author: "me" } }],
          [{ op: "removeClip", clipId: "take" }, ...pieces.map((clip): TimelineOp => ({ op: "addClip", trackId: "v1", clip }))], [{ op: "rippleDelete", start: 5, end: 9 }],
          ...before.length ? [(t: Timeline) => t.tracks[0]!.clips.map((c, i) => set({ opacity: before[i] }, c.id))] : [], t => t.tracks[0]!.clips.map(c => set({ opacity: 0.5 }, c.id))]);
        const look = versions.at(-1)!.version, now = latest();
        if (early) undo("v1");
        const back = [piece("start", 0, 3, 0, 0.5), piece("left", 5, 10, 3, 0.5), piece("whole", 10, 14, 8, 0.5), piece("right", 14, 20, 12, 0.5)];
        add({ ...latest(), tracks: now.tracks.map((t, i) => i ? t : { ...t, clips: back }) }, { changeId: "rejected", description: "Rejected · Cut" }, undefined,
          { rejects: true, timelineEdits: [{ label: "Cut", range: { start: 5, end: 13 }, replaces: { changeId: "c3", spot: 0 } }] });
        return () => revert(look).tracks[0]!.clips.map(c => [c.id, c.kind === "media" && c.opacity]);
      };
      expect(undone()()).toEqual([["start", 1], ["left", 1], ["whole", 1], ["right", 1]]);
      // Where those beside it each had their own before, what it would have had can't be told.
      expect(undone(1, 0.8, 0.7)).toThrow("the footage put back");
    });

    it("does about as much for each time a look was undone on a shot that a cut had taken whole, and the cut rejected then", () => {
      const reads = (times: number) => {
        const shots = Array.from({ length: 2 * times }, (_, i): TimelineOp => ({ op: "addClip", trackId: "v1", clip: makeMediaClip("take", i * 3, i * 3 + 2, i * 2, { id: `shot${i}` }) }));
        const { versions, timelines, changes, latest, edit, undo, add } = story([[{ op: "removeClip", clipId: "take" }, ...shots], [set({ opacity: 0.9 }, "shot0")]]);
        let read = 0;
        const get = [(id: string) => (read++, timelines.get(id)!), (id: string) => changes.get(id) ?? null] as const;
        for (let i = 0; i < times; i++) {
          const start = i * 4 + 2, end = start + 2, look = edit([set({ opacity: 0.5 }, `shot${2 * i + 1}`)]);
          edit([{ op: "rippleDelete", start, end }]);
          undo(look);
          const made = withoutUndone(versions, versions.at(-1)!.version, [look], 30, ...get).get(look)!;
          add(putBackCut(latest(), start, 2, 30, { timeline: made, start })!, { changeId: `rejected${i}`, description: "Rejected · Cut" }, undefined,
            { rejects: true, timelineEdits: [{ label: "Cut", range: { start, end }, replaces: { changeId: `c${versions.length - 2}`, spot: 0 } }] });
        }
        read = 0;
        const undone = planRevert(versions, versions.at(-1)!.version, "v2", 30, ...get).tracks[0]!.clips;
        expect(undone.map(c => c.kind === "media" && c.opacity)).toEqual(Array(2 * times).fill(1));
        return read;
      };
      expect(reads(8)).toBeLessThan(6 * reads(4));
    });

    it("undoes one where the cut's edge was dragged before that, or another edit was rejected with the cut", () => {
      undoes(reject(drag(cut(graded), -0.5)), reject(drag(cut([]), -0.5)), "dragged");
      const both = (video: Video) => {
        const { text } = video.latest().markers.find(m => m.id === "todo")!;
        video.edit([{ op: "updateMarker", markerId: "todo", patch: { text: "Found one" } }]);
        return reject(video, t => ({ ...t, markers: t.markers.map(m => m.id === "todo" ? { ...m, text } : m) }));
      };
      undoes(both(cut(graded)), both(cut([])), "a look, with another");
      undoes(both(cut([removeEarly], 2)), both(cut([])), "a cut, with another");
    });

    it.each<[string, (t: Timeline) => TimelineOp[]]>([
      ["a zoom on the piece after the join", t => [set({ transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } }, t.tracks[0]!.clips[1]!.id)]],
      ["a zoom on the piece before it", () => [set({ transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } })]],
      ["a J cut at the far end of the shot", t => splitJoinOps(t, [{ id: "take", name: "take.mov", kind: "video", path: "take.mov", hasAudio: true, duration: 20 }] as MediaAsset[], 30,
        [{ clipId: t.tracks[0]!.clips[2]!.id, shift: -0.3 }]).ops],
    ])("undoes %s, made after the cut, and keeps the edits saved since the rejection", (_, made) => {
      // Two shots: 10–14 s of the take is out. Then a second inside the first one, and then the edit.
      const { edit, add, latest, timelines, revert } = story([[{ op: "rippleDelete", start: 10, end: 14 }], [{ op: "rippleDelete", start: 4, end: 5 }], made]);
      const [, piece, next] = latest().tracks[0]!.clips.map(c => c.id);
      add(putBackCut(latest(), 4, 1, 30, { timeline: timelines.get("v1")!, start: 4 })!, { changeId: "rejected", description: "Rejected · Cut" }, undefined,
        { rejects: true, timelineEdits: [{ label: "Cut", range: { start: 4, end: 5 }, replaces: { changeId: "c2", spot: 0 } }] });
      edit([{ op: "addTrack", track: { ...makeTrack("video", "B-roll", "over"), clips: [makeMediaClip("street", 0, 1, 2, { id: "street" })] } }]);
      // One that names the second piece needs it to be there still.
      edit([set({ label: "Again" }, piece)]);
      const undone = revert("v3");
      expect(undone.tracks[0]!.clips.map(c => c.kind === "media" && [c.id, c.timelineIn, clipEnd(c), c.transform?.scale ?? 1, c.volume]))
        .toEqual([["take", 0, 5, 1, 1], [piece, 5, 10, 1, 1], [next, 10, 16, 1, 1]]);
      expect(undone.tracks.find(t => t.id === "over")!.clips.map(c => c.id)).toEqual(["street"]);
    });

    it("moves a to-do the undone edit took off along with the footage a dragged edge moved", () => {
      expect(drag(cut([{ op: "removeMarker", markerId: "todo" }]), -0.5).revert("v2").markers).toEqual(drag(cut([]), -0.5).latest().markers);
    });

    it("undoes what the cut took some of where an earlier Scarlet put back only the cut's footage", () => {
      const tracks = [makeTrack("video", "B-roll", "over"), makeTrack("caption", "Captions", "captions")].map((track): TimelineOp => ({ op: "addTrack", track }));
      const line = { id: "line", kind: "caption" as const, enabled: true, text: "Hello", timelineIn: 11.5, timelineOut: 14 };
      for (const added of [{ op: "addClip", trackId: "captions", clip: line }, { op: "addClip", trackId: "over", clip: makeMediaClip("street", 0, 1, 13.5, { id: "street" }) }] satisfies TimelineOp[]) {
        const { add, latest, revert, timelines } = story([tracks, [added], [{ op: "rippleDelete", start: 13, end: 15 }]]);
        // The caption stayed as short as the cut left it, and the clip it took whole stayed out.
        add(putBackCut(latest(), 13, 2, 30)!, { changeId: "rejected", description: "Rejected · Cut" }, undefined,
          { rejects: true, timelineEdits: [{ label: "Cut", range: { start: 13, end: 15 }, replaces: { changeId: "c3", spot: 0 } }] });
        expect(revert("v2").tracks, added.clip.id).toEqual(timelines.get("v1")!.tracks);
      }
    });

    it.each<[string, TimelineOp[]]>([
      ["has a clip back with the undone look on it", graded],
      ["has the footage back under a clip the undone edit took off", [{ op: "removeClip", clipId: "street" }]],
    ])("refuses where a version restored since %s", (_, first) => {
      const video = cut(first);
      video.edit([note]);
      video.add(applyOps(video.timelines.get("v2")!, [note]), { changeId: "restored", description: "Restore" });
      expect(() => video.revert("v2")).toThrow("Couldn’t keep “Restore” while undoing this edit: a later edit also depends on street. The edit is unchanged.");
    });
  });

  describe("with a cut that took a shot whole", () => {
    /** Three shots of the take, 5 s each, then the cut undone below, then `looks`: what each clip left on the video is given. */
    const undone = (start: number, end: number, looks: (clip: number) => object) => {
      const shots = [0, 8, 15].map((from, i): TimelineOp => ({ op: "addClip", trackId: "v1", clip: makeMediaClip("take", from, from + 5, i * 5, { id: `shot${i}` }) }));
      const { revert } = story([[{ op: "removeClip", clipId: "take" }, ...shots], [{ op: "rippleDelete", start, end }], t => t.tracks[0]!.clips.map((c, i) => set(looks(i), c.id))]);
      return revert("v2").tracks[0]!.clips.map(c => c.kind === "media" && [c.id, c.timelineIn, c.sourceIn, c.sourceOut, c.opacity, ...c.effects.map(e => e.type)]);
    };
    it.each([["in the middle", 5, 10], ["in the middle, with a second either side", 4, 11], ["at the start", 0, 5], ["at the end", 10, 15], ["at the end, with a second before it", 9, 15]] as const)(
      "gives the shot the look that all of the others were given since: one %s", (_, start, end) => {
        expect(undone(start, end, () => ({ effects: [effect("grade")] }))).toEqual([["shot0", 0, 0, 5, 1, "grade"], ["shot1", 5, 8, 13, 1, "grade"], ["shot2", 10, 15, 20, 1, "grade"]]);
      });
    it.each([["only one of those beside it was given a look", [0.5, 1]], ["each of those beside it was given its own", [0.5, 0.7]]])("has it back as it was where %s", (_, given) => {
      expect(undone(5, 10, i => ({ opacity: given[i]! }))).toEqual([["shot0", 0, 0, 5, given[0]], ["shot1", 5, 8, 13, 1], ["shot2", 10, 15, 20, given[1]]]);
    });

    const four = [0, 5, 10, 15].map((from, i): TimelineOp => ({ op: "addClip", trackId: "v1", clip: makeMediaClip("take", from, from + 5, i * 5, { id: `shot${i}` }) }));
    const opacities = (t: Timeline) => t.tracks[0]!.clips.map(c => [c.id, c.kind === "media" && c.opacity]);
    it.each([["the first", "v2", "v3"], ["the second", "v3", "v2"]])("gives both of two such shots side by side that look, where %s of the cuts is undone first", (_, first, second) => {
      const { undo, revert } = story([[{ op: "removeClip", clipId: "take" }, ...four], [{ op: "rippleDelete", start: 5, end: 10 }], [{ op: "rippleDelete", start: 5, end: 10 }],
        ["shot0", "shot3"].map(id => set({ opacity: 0.5 }, id))]);
      undo(first);
      expect(opacities(revert(second))).toEqual([["shot0", 0.5], ["shot1", 0.5], ["shot2", 0.5], ["shot3", 0.5]]);
    });
    it("undoes an edit since the shots that two cuts of one save took were put back, one with a look and one after that was undone", () => {
      const shots = [0, 4, 8, 12, 16].map((from, i): TimelineOp => ({ op: "addClip", trackId: "v1", clip: makeMediaClip("take", from, from + 4, i * 4, { id: `shot${i}` }) }));
      const { latest, timelines, versions, changes, add, undo, revert } = story([[{ op: "removeClip", clipId: "take" }, ...shots], [set({ volume: 0.5 }, "shot4")],
        ["shot1", "shot3"].map(id => set({ opacity: 0.5 }, id)), [{ op: "rippleDelete", start: 12, end: 16 }, { op: "rippleDelete", start: 4, end: 8 }]]);
      const reject = (at: number, start: number, spot: number, made = timelines.get("v3")!) => add(putBackCut(latest(), at, 4, 30, { timeline: made, start })!, { changeId: `rejected${spot}`, description: "Rejected · Cut" }, undefined,
        { rejects: true, timelineEdits: [{ label: "Cut", range: { start: at, end: at + 4 }, replaces: { changeId: "c4", spot } }] });
      reject(8, 12, 0);
      expect(opacities(latest())).toEqual([["shot0", 1], ["shot2", 1], ["shot3", 0.5], ["shot4", 1]]);
      undo("v3");
      reject(4, 4, 1, withoutUndone(versions, versions.at(-1)!.version, ["v3"], 30, id => timelines.get(id)!, id => changes.get(id) ?? null).get("v3")!);
      expect(revert("v2").tracks).toEqual(timelines.get("v1")!.tracks);
    });
    it("takes a look off one that was put back without the caption that went with it, where that caption was undone too", () => {
      const line = { id: "line", kind: "caption" as const, enabled: true, text: "Hello", timelineIn: 3, timelineOut: 7 };
      const { latest, timelines, add, undo, revert } = story([[{ op: "removeClip", clipId: "take" }, ...four], [{ op: "addTrack", track: { ...makeTrack("caption", "Captions", "captions"), clips: [line] } }],
        [{ op: "rippleDelete", start: 5, end: 10 }], ["shot0", "shot2", "shot3"].map(id => set({ opacity: 0.5 }, id))]);
      add(putBackCut(latest(), 5, 5, 30, { timeline: timelines.get("v1")!, start: 5 })!, { changeId: "rejected", description: "Rejected · Cut" }, undefined,
        { rejects: true, timelineEdits: [{ label: "Cut", range: { start: 5, end: 10 }, replaces: { changeId: "c3", spot: 0 } }] });
      expect(opacities(undo("v2") && latest())).toEqual([["shot0", 0.5], ["shot1", 0.5], ["shot2", 0.5], ["shot3", 0.5]]);
      expect(revert("v4").tracks).toEqual(timelines.get("v1")!.tracks);
    });
    it("leaves one alone that was back already, by a reject, when those beside it were given a look", () => {
      const { latest, timelines, add, edit, revert } = story([[{ op: "removeClip", clipId: "take" }, ...four], [set({ volume: 0.5 }, "shot3")], [{ op: "rippleDelete", start: 5, end: 10 }]]);
      add(putBackCut(latest(), 5, 5, 30, { timeline: timelines.get("v2")!, start: 5 })!, { changeId: "rejected", description: "Rejected · Cut" }, undefined,
        { rejects: true, timelineEdits: [{ label: "Cut", range: { start: 5, end: 10 }, replaces: { changeId: "c3", spot: 0 } }] });
      edit(["shot0", "shot2", "shot3"].map(id => set({ opacity: 0.5 }, id)));
      expect(opacities(revert("v2"))).toEqual([["shot0", 0.5], ["shot1", 1], ["shot2", 0.5], ["shot3", 0.5]]);
    });
    const others = ["shot0", "shot2", "shot3"].map(id => set({ opacity: 0.5 }, id));
    it.each<[string, TimelineOp[]]>([
      ["when those beside it were given a look", others],
      ["when they all were, and it was set back by name", [...others, set({ opacity: 0.5 }, "shot1"), set({ opacity: 1 }, "shot1")]],
    ])("leaves one alone that was back already, by an undo, %s", (_, looks) => {
      const { undo, edit, revert } = story([[{ op: "removeClip", clipId: "take" }, ...four], [{ op: "rippleDelete", start: 5, end: 10 }]]);
      undo("v2");
      for (const ops of [looks, [set({ volume: 0.5 }, "shot3")], [note]]) edit(ops);
      expect(opacities(revert("v5"))).toEqual([["shot0", 0.5], ["shot1", 1], ["shot2", 0.5], ["shot3", 0.5]]);
    });
    it("leaves one as it was where an earlier Scarlet undid its cut and gave it nothing, when an edit since is undone", () => {
      const { latest, add, edit, revert } = story([[{ op: "removeClip", clipId: "take" }, ...four], [{ op: "rippleDelete", start: 5, end: 10 }], others]);
      const [shot0, shot2, shot3] = latest().tracks[0]!.clips as [Clip, Clip, Clip];
      const back = makeMediaClip("take", 5, 10, 5, { id: "shot1" });
      add({ ...latest(), tracks: latest().tracks.map((track, i) => i ? track : { ...track, clips: [shot0, back, ...[shot2, shot3].map(c => shiftClip(c, 5))] }) }, { changeId: "undo", revertsVersion: "v2", description: "Undo" });
      for (const ops of [[set({ volume: 0.5 }, "shot3")], [note]]) edit(ops);
      expect(opacities(revert("v5"))).toEqual([["shot0", 0.5], ["shot1", 1], ["shot2", 0.5], ["shot3", 0.5]]);
    });
    it("keeps on one the look it came back with when an edit since is undone, and gives it none the others got while it was there", () => {
      const cut = () => story([[{ op: "removeClip", clipId: "take" }, ...four], [{ op: "rippleDelete", start: 5, end: 10 }]]);
      const given = cut();
      given.edit(others);
      expect(opacities(given.undo("v2") && given.latest())).toEqual([["shot0", 0.5], ["shot1", 0.5], ["shot2", 0.5], ["shot3", 0.5]]);
      for (const ops of [[set({ volume: 0.5 }, "shot3")], [note]]) given.edit(ops);
      expect(given.revert("v5").tracks).toEqual(given.timelines.get("v4")!.tracks);
      // Cut again by undoing that undo, it is out from there on: what the others were given before that is no matter of its.
      const again = cut();
      again.undo("v2");
      again.edit(others);
      again.undo("v3");
      expect(opacities(again.latest())).toEqual([["shot0", 0.5], ["shot2", 0.5], ["shot3", 0.5]]);
      again.edit(["shot0", "shot2", "shot3"].map(id => set({ volume: 0.4 }, id)));
      expect(again.revert("v2").tracks[0]!.clips.map(c => c.kind === "media" && [c.id, c.opacity, c.volume])).toEqual(
        [["shot0", 0.5, 0.4], ["shot1", 1, 0.4], ["shot2", 0.5, 0.4], ["shot3", 0.5, 0.4]]);
    });
    it("gives one no look that only part of the shot beside it was given", () => {
      const { revert } = story([[{ op: "removeClip", clipId: "take" }, ...four.slice(0, 2)], [{ op: "rippleDelete", start: 0, end: 5 }],
        [{ op: "splitClip", clipId: "shot1", at: 2, newClipId: "rest" }, set({ opacity: 0.5 }, "shot1")]]);
      expect(opacities(revert("v2"))).toEqual([["shot0", 1], ["shot1", 0.5], ["rest", 1]]);
      // Both its parts were given it: so it is for the shot.
      const both = story([[{ op: "removeClip", clipId: "take" }, ...four.slice(0, 2)], [{ op: "rippleDelete", start: 0, end: 5 }],
        [{ op: "splitClip", clipId: "shot1", at: 2, newClipId: "rest" }, set({ opacity: 0.5 }, "shot1"), set({ opacity: 0.5 }, "rest")]]);
      expect(opacities(both.revert("v2"))).toEqual([["shot0", 0.5], ["shot1", 0.5], ["rest", 0.5]]);
    });
    it("brings a clip that was taken off by name back as it was, whatever others of its recording were given since", () => {
      const broll = [["b0", 3, 0], ["b1", 12, 50]].map(([id, at, from]): TimelineOp => ({ op: "addClip", trackId: "over", clip: makeMediaClip("street", from as number, from as number + 4, at as number, { id: id as string, volume: 0 }) }));
      const { revert } = story([[{ op: "addTrack", track: makeTrack("video", "Over", "over") }, ...broll], [{ op: "removeClip", clipId: "b0" }], [set({ opacity: 0.4 }, "b1")]]);
      expect(revert("v2").tracks.at(-1)!.clips.map(c => c.kind === "media" && [c.id, c.opacity])).toEqual([["b0", 1], ["b1", 0.4]]);
    });
  });

  it("undoes a cut, and a look a later edit gave the seconds before or after it stays on those", () => {
    const looks = (t: Timeline) => t.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut, c.volume]);
    const before: TimelineOp[] = [{ op: "splitClip", clipId: "take", at: 5, newClipId: "low" }, { op: "updateClip", clipId: "low", patch: { volume: 0.3 } }];
    // A stumble in the middle of the shot, then the end of it.
    expect(looks(story([[{ op: "rippleDelete", start: 8, end: 9 }], before]).revert("v1"))).toEqual([[0, 0, 5, 1], [5, 5, 8, 0.3], [8, 8, 20, 1]]);
    expect(looks(story([[{ op: "rippleDelete", start: 8, end: 20 }], before]).revert("v1"))).toEqual([[0, 0, 5, 1], [5, 5, 8, 0.3], [8, 8, 20, 1]]);
    // The start of it: the first piece of the shot has its name.
    const after: TimelineOp[] = [{ op: "splitClip", clipId: "take", at: 3, newClipId: "rest" }, { op: "updateClip", clipId: "take", patch: { volume: 0.3 } }];
    expect(looks(story([[{ op: "rippleDelete", start: 0, end: 4 }], after]).revert("v1"))).toEqual([[0, 0, 4, 1], [4, 4, 7, 0.3], [7, 7, 20, 1]]);
    // A split that gave the seconds beside the cut nothing leaves the shot whole there.
    const far: TimelineOp[] = [{ op: "splitClip", clipId: "take", at: 5, newClipId: "low" }, { op: "updateClip", clipId: "take", patch: { volume: 0.3 } }];
    expect(looks(story([[{ op: "rippleDelete", start: 8, end: 9 }], far]).revert("v1"))).toEqual([[0, 0, 5, 0.3], [5, 5, 20, 1]]);
    // What it gave every piece of the shot is for all of that.
    const all = story([[{ op: "rippleDelete", start: 8, end: 20 }], [...before.slice(0, 1), set({ opacity: 0.4 }, "low"), ...["take", "low"].map(id => set({ volume: 0.3 }, id))]]).revert("v1");
    expect(all.tracks[0]!.clips.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut, c.volume, c.opacity])).toEqual([[0, 5, 0.3, 1], [5, 8, 0.3, 0.4], [8, 20, 0.3, 1]]);
  });

  it("ends such a piece where it did in a shot played backwards or faster, with what moves over the shot where it was", () => {
    const tail: TimelineOp = { op: "rippleDelete", start: 6, end: 7 }, end = { audioFadeOut: 1, videoFadeOut: 1 };
    const before: TimelineOp[] = [{ op: "splitClip", clipId: "take", at: 4, newClipId: "low" }, set({ opacity: 0.4 }, "low")];
    const level = [{ time: 0, db: 0, ease: "linear" }, { time: 10, db: -10, ease: "linear" }];
    for (const patch of [{ reverse: true }, { speed: 2 }, { volumeKeyframes: level, ...end }, { speed: 2, reverse: true, volumeKeyframes: level }]) {
      const { revert } = story([[set(patch)], [tail], before]);
      // As the split and the look would have been made on the whole shot, for those seconds alone.
      const alone = story([[set(patch)], [...before.slice(0, 1), { op: "splitClip", clipId: "low", at: 6, newClipId: "rest" }, ...before.slice(1)]]).latest();
      const plays = (t: Timeline) => t.tracks[0]!.clips.map(c => ({ ...c, id: "" }));
      expect(plays(revert("v2")), JSON.stringify(patch)).toEqual(plays(alone));
    }
    // How much of a held picture is back, and where, can't be told from what plays.
    expect(() => story([[set({ freezeFrame: true })], [tail], before]).revert("v2")).toThrow("Couldn’t keep “Edit 3” while undoing this edit: a later edit also depends on the footage beside this edit. The edit is unchanged.");
  });

  it("undoes a cut under a later one beside it that divided a caption and a colour there, and one that gave a piece of the shot a level too", () => {
    const line = (id: string, at: number, to: number): CaptionClip => ({ id, kind: "caption", enabled: true, text: id, timelineIn: at, timelineOut: to });
    const laid: TimelineOp[] = [{ op: "addTrack", track: { ...makeTrack("caption", "Captions", "captions"), clips: [line("one", 0, 6), line("two", 6, 14)] } },
      { op: "addTrack", track: { ...makeTrack("video", "Tint", "tint"), clips: [{ id: "tint", kind: "color", color: "#101010", opacity: 0.4, enabled: true, timelineIn: 0, timelineOut: 20 }] } }];
    const ends = (t: Timeline) => t.tracks.filter(track => track.clips.length).map(track => track.clips.map(c => [c.timelineIn, clipEnd(c)]));
    const beside: TimelineOp = { op: "rippleDelete", start: 7, end: 8 };
    // The words of the second line and the tint play on over the footage that is back.
    expect(ends(story([laid, [{ op: "rippleDelete", start: 9, end: 12 }], [beside]]).revert("v2"))).toEqual([[[0, 7], [7, 19]], [[0, 6], [6, 7], [7, 13]], [[0, 7], [7, 19]]]);
    // The first piece keeps the shot's name, and the level the edit gave that is for its seconds.
    const { revert } = story([laid, [{ op: "rippleDelete", start: 0, end: 4 }], [{ op: "rippleDelete", start: 3, end: 5 }, set({ volume: 0.3 }), { op: "updateClip", clipId: "one", patch: { text: "First" } }]]);
    const back = revert("v2");
    expect(back.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut, c.volume])).toEqual([[0, 0, 4, 1], [4, 4, 7, 0.3], [7, 9, 20, 1]]);
    expect(back.tracks.find(t => t.id === "captions")!.clips.map(c => c.kind === "caption" && [c.text, c.timelineIn, c.timelineOut])).toEqual([["First", 0, 6], ["two", 6, 7], ["two", 7, 12]]);
  });

  it("undoes the first of two cuts in a shot whose sound leads its picture", () => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "ask" }), makeMediaClip("take", 30, 90, 20, { id: "answer" })];
    const media = [{ id: "take", name: "take.mov", kind: "video", path: "take.mov", hasAudio: true, duration: 90 }] as MediaAsset[];
    const base = applyOps(first, splitJoinOps(first, media, 30, [{ clipId: "answer", shift: -0.4 }]).ops);
    const cut = (start: number, end: number): TimelineOp[] => [{ op: "rippleDelete", start, end }];
    const once = applyOps(base, cut(25, 26)), twice = applyOps(once, cut(49, 51));
    const change = { id: "second", ops: cut(49, 51), ranges: changedSpots(once, twice, { fps: 30 }).map(s => s.after), fromVersion: "v1" } as unknown as Change;
    const versions = [{ version: "v0", parent: null, changeId: null }, { version: "v1", parent: "v0", changeId: null }, { version: "v2", parent: "v1", changeId: "second" }];
    const timelines: Record<string, Timeline> = { v0: base, v1: { ...once, version: "v1" }, v2: twice };
    const result = planRevert(versions, "v2", "v1", 30, id => timelines[id]!, id => id === "second" ? change : null);
    expect(timelineDuration(result)).toBeCloseTo(timelineDuration(base) - 2, 6);
    expect(sources(result)).toEqual([[0, 20], [30, 60], [62, 90]]);
  });

  it("undoes an edit made before a cut that left an empty caption and undid a caption's correction", () => {
    const caption: CaptionClip = { id: "line", kind: "caption", enabled: true, timelineIn: 10, timelineOut: 17, text: "the Nginx team",
      words: ["the", "engine", "x", "team"].map((text, i) => ({ text, start: 10 + i, end: 11 + i })) };
    const captions: TimelineOp = { op: "addTrack", track: { ...makeTrack("caption", "Captions", "captions"), clips: [caption] } };
    const said = "the engine x team";
    const correct = (text: string): TimelineOp[] => [{ op: "updateClip", clipId: "line", patch: { text } }];
    const undone: Record<string, TimelineOp[]> = {
      "a cut": [removeEarly], "a look": [{ op: "updateTrack", trackId: "captions", patch: { captionStyle: { fontSize: 60 } } }], "a correction": correct("the Nginx crew"),
    };
    // Each edit made since, and where the caption ends and what it reads with it.
    const since: Record<string, [(line: CaptionClip, latest: Timeline) => TimelineOp[], number, string]> = {
      "nothing": [() => [], 14.5, said],
      "corrected again": [() => correct("the Nginx team!"), 14.5, "the Nginx team!"],
      "its empty one taken off": [() => [{ op: "removeClip", clipId: "left-over" }], 14.5, said],
      "the footage under it turned down": [(_, latest) => quietEnding(latest), 14.5, said],
      "cut again": [line => [{ op: "rippleDelete", start: line.timelineIn + 3, end: line.timelineIn + 4 }], 13, "the engine x"],
    };
    for (const [what, first] of Object.entries(undone)) for (const [then, [last, end, text]] of Object.entries(since)) {
      const { add, edit, revert, latest } = story([[captions], first]);
      // As it was saved then: the caption written from its words, and an empty one where it stayed up to be read.
      const line = latest().tracks.at(-1)!.clips[0] as CaptionClip, at = line.timelineIn + 4.5;
      const cut: TimelineOp = { op: "rippleDelete", start: at, end: at + 1 };
      const saved = applyOps(latest(), [cut]);
      saved.tracks.at(-1)!.clips = [{ ...line, timelineOut: at, text: said }, { ...line, id: "left-over", timelineIn: at, timelineOut: line.timelineOut - 1, text: "", words: [] }];
      add(saved, { changeId: "older", description: "Tightened a pause" }, [cut]);
      if (then !== "nothing") edit(last(line, latest()));
      const track = revert("v2").tracks.at(-1)!;
      expect(track.captionStyle, `${what}, then ${then}`).toBeUndefined();
      expect(track.clips.map(c => c.kind === "caption" && [c.id, c.timelineIn, c.timelineOut, c.text]), `${what}, then ${then}`).toEqual([["line", 10, end, text]]);
    }
    // Typed by hand, the words are the later edit's own, and it still depends on the one before.
    expect(() => story([[captions], correct("the Nginx crew"), correct(said)]).revert("v2")).toThrow("line.text");
  });
});

describe("replaying an edit onto a cut that moved", () => {
  const base = () => {
    const t = emptyTimeline("project");
    t.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "one" }), makeMediaClip("take", 30, 40, 20, { id: "two" })];
    return t;
  };

  it("returns the edit itself when the cut didn't move", () => {
    const from = base();
    const next = applyOps(from, [{ op: "removeClip", clipId: "two" }]);
    expect(replayHistoryEdit(from, next, { ...from, version: "other", parent: "p" }, null, 30)).toBe(next);
  });

  it("gives a cut that is made again the times it was saved with, so the edits after it still fit", () => {
    const from = base();
    from.tracks[0]!.clips = [makeMediaClip("take", 31.4, 41.4, 0, { id: "one" }), makeMediaClip("take", 60, 66, 10, { id: "two", volume: 0.5 })];
    const ops: TimelineOp[] = [{ op: "rippleDelete", start: 3.1, end: 4.4 }], next = applyOps(from, ops);
    const louder: TimelineOp = { op: "updateClip", clipId: "two", patch: { volume: 1 } };
    const again = replayHistoryEdit(from, next, applyOps(from, [louder]), { ops, ranges: [] } as unknown as Change, 30);
    expect(again.tracks).toEqual(applyOps(next, [louder]).tracks);
  });

  it("merges clips added and removed on each side, and refuses when both sides changed or removed the same one", () => {
    const from = base();
    const add = (id: string, at: number): TimelineOp => ({ op: "addClip", trackId: "a1", clip: makeMediaClip("music", 0, 5, at, { id }) });
    const onto = applyOps(from, [add("theirs", 0)]);
    const next = applyOps(from, [add("mine", 10), { op: "removeClip", clipId: "two" }]);
    const merged = replayHistoryEdit(from, next, onto, null, 30);
    expect(merged.tracks.map(t => t.clips.map(c => c.id).sort())).toEqual([["one"], ["mine", "theirs"]]);
    // The clip the edit removed was changed since.
    const changed = applyOps(from, [{ op: "updateClip", clipId: "two", patch: { opacity: 0.5 } }]);
    expect(() => replayHistoryEdit(from, next, changed, null, 30)).toThrow(HistoryConflict);
    // The clip the edit changed is gone.
    const edited = applyOps(from, [{ op: "updateClip", clipId: "two", patch: { volume: 0.3 } }]);
    const gone = applyOps(from, [{ op: "removeClip", clipId: "two" }, add("theirs", 0)]);
    expect(() => replayHistoryEdit(from, edited, gone, null, 30)).toThrow(HistoryConflict);
    // Both sides added a clip under the same id.
    expect(() => replayHistoryEdit(from, applyOps(from, [add("same", 0)]), applyOps(from, [add("same", 8)]), null, 30)).toThrow("depends on same");
  });

  it("merges two to-dos filled at once, each adding its graphic and ticking off its own to-do", () => {
    const from = base();
    from.markers = [
      { id: "todo1", time: 5, kind: "todo", text: "Show a checkout", resolved: false },
      { id: "todo2", time: 25, kind: "todo", text: "Show a Sudoku", resolved: false },
    ];
    const fill = (n: number, at: number): TimelineOp[] => [
      { op: "addTrack", track: makeTrack("video", `Graphic ${n}`, `g${n}`) },
      { op: "addClip", trackId: `g${n}`, clip: makeMediaClip(`gfx${n}`, 0, 3, at, { id: `gfx${n}` }) },
      { op: "updateMarker", markerId: `todo${n}`, patch: { resolved: true } },
    ];
    const onto = applyOps(from, fill(1, 5));
    const ops = fill(2, 25);
    const merged = replayHistoryEdit(from, applyOps(from, ops), onto, { ops, ranges: [] } as unknown as Change, 30);
    expect(merged.tracks.map(t => t.id).sort()).toEqual(["a1", "g1", "g2", "v1"]);
    expect(merged.markers).toMatchObject([{ id: "todo1", resolved: true }, { id: "todo2", resolved: true }]);
    // Both ticking off the same to-do still conflicts.
    const same = [...fill(2, 25).slice(0, 2), { op: "updateMarker", markerId: "todo1", patch: { resolved: true } } as TimelineOp];
    expect(() => replayHistoryEdit(from, applyOps(from, same), onto, { ops: same, ranges: [] } as unknown as Change, 30)).toThrow(HistoryConflict);
  });

  it("still replays a marker an edit placed when the cut under it moved", () => {
    const from = base();
    const onto = applyOps(from, [{ op: "rippleDelete", start: 2, end: 4 }]);
    const ops: TimelineOp[] = [{ op: "addMarker", marker: { id: "note", time: 15, kind: "note", text: "Check", resolved: false } }];
    const merged = replayHistoryEdit(from, applyOps(from, ops), onto, { ops, ranges: [] } as unknown as Change, 30);
    expect(merged.markers).toMatchObject([{ id: "note", time: 13 }]);
  });

  it("refuses an edit that changed timing when its ops weren't saved or can't be replayed exactly", () => {
    const from = base();
    const onto = applyOps(from, [{ op: "rippleDelete", start: 2, end: 4 }]);
    const moved = applyOps(from, [{ op: "moveClip", clipId: "two", timelineIn: 25 }]);
    expect(() => replayHistoryEdit(from, moved, onto, null, 30)).toThrow("the timing of this edit");
    const saved = { ops: [{ op: "moveClip", clipId: "two", timelineIn: 25 }], ranges: [] } as unknown as Change;
    expect(() => replayHistoryEdit(from, moved, onto, saved, 30)).toThrow("the timing of this edit");
    // Ops that no longer produce the saved version aren't trusted.
    const stale = { ops: [{ op: "updateClip", clipId: "two", patch: { volume: 0.3 } }], ranges: [] } as unknown as Change;
    expect(() => replayHistoryEdit(from, applyOps(from, [{ op: "updateClip", clipId: "two", patch: { volume: 0.4 } }]), onto, stale, 30)).toThrow("the recorded edit");
  });

  it("still replays a cut saved with a clip of no length after it, as ripples once left", () => {
    // The clip the cut ends in runs on in the thirteenth decimal past it. The ripple used to split it there, and saved
    // what was left of its right half after the join.
    const cut: TimelineOp = { op: "rippleDelete", start: 1112.4666666666667, end: 1114.6333333333334 };
    const from = emptyTimeline("project", "Renamed");
    const one = makeMediaClip("take", 0, 1114.6333333333337 - 1019.93, 1019.93, { id: "one" });
    from.tracks[0]!.clips = [one, makeMediaClip("take", 200, 300, 1114.6333333333332, { id: "two" })];
    const [, right] = splitClip(one, cut.start, "left-over");
    const leftOver = shiftClip(trimHead(right, cut.end), cut.start - cut.end);
    expect(clipEnd(leftOver) - leftOver.timelineIn).toBeLessThan(1e-9);
    const saved = applyOps(from, [cut]);
    saved.tracks[0]!.clips.push(leftOver);
    const change = { ops: [cut], ranges: [] } as unknown as Change;
    const result = replayHistoryEdit(from, saved, { ...from, name: "Original" }, change, 30);
    expect(result.name).toBe("Original");
    expect(result.tracks[0]!.clips.map(c => c.id)).toEqual(["one", "two"]);
    expect(clipEnd(result.tracks[0]!.clips[0]!)).toBeCloseTo(cut.start, 9);
    // A saved version with footage the ops don't make is still not trusted.
    const more = structuredClone(saved);
    more.tracks[0]!.clips.push(makeMediaClip("take", 400, 400.5, 1300, { id: "extra" }));
    expect(() => replayHistoryEdit(from, more, { ...from, name: "Original" }, change, 30)).toThrow("the recorded edit");
  });

  it("still replays a cut saved when cuts left an empty caption and undid a caption's correction", () => {
    const from = emptyTimeline("project", "Renamed");
    from.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "one" })];
    const caption: CaptionClip = { id: "line", kind: "caption", enabled: true, timelineIn: 0, timelineOut: 6, text: "the Nginx team",
      words: ["the", "engine", "x", "team"].map((text, i) => ({ text, start: i, end: i + 1 })) };
    from.tracks.push({ ...makeTrack("caption", "Captions", "captions"), clips: [caption] });
    const cut: TimelineOp = { op: "rippleDelete", start: 4.5, end: 5 };
    const saved = applyOps(from, [cut]);
    saved.tracks.at(-1)!.clips = [{ ...caption, timelineOut: 4.5, text: "the engine x team" },
      { ...caption, id: "left-over", timelineIn: 4.5, timelineOut: 5.5, text: "", words: [] }];
    const result = replayHistoryEdit(from, saved, { ...from, name: "Original" }, { ops: [cut], ranges: [] } as unknown as Change, 30);
    expect(result.tracks.at(-1)!.clips).toEqual([{ ...caption, timelineOut: 4.5 }]);
  });
});
