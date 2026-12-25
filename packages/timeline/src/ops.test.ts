import { describe, expect, it } from "vitest";
import { ZodError } from "zod/v3";
import {
  applyOp, applyOps, clipEnd, clipsAt, diffTimelines, indexClipsAt, trackLayers, emptyTimeline, makeMediaClip, makeTrack, OpError, shiftClip, splitClip, trimHead, trimTail,
  type CaptionClip, type ColorClip, type Marker, type MediaClip, type Timeline, type TimelineOp,
} from "./index.js";

const caption = (id: string, start: number, end: number, text = id): CaptionClip => ({ id, kind: "caption", enabled: true, timelineIn: start, timelineOut: end, text });
const card = (id: string, start: number, end: number): ColorClip => ({ id, kind: "color", enabled: true, timelineIn: start, timelineOut: end, color: "black", opacity: 1 });
const marker = (id: string, time: number, end?: number): Marker => ({ id, time, end, kind: "note", text: id, resolved: false });

/** V1 holds a (0–10) and b (10–20), A1 holds music (0–20), and a caption track holds one line (2–4). */
function cut(): Timeline {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "a" }), makeMediaClip("cam", 30, 40, 10, { id: "b" })];
  tl.tracks[1]!.clips = [makeMediaClip("music", 0, 20, 0, { id: "music" })];
  tl.tracks.push({ ...makeTrack("caption", "Captions", "cap"), clips: [caption("line", 2, 4)] });
  return tl;
}
const ids = (tl: Timeline, track: number) => tl.tracks[track]!.clips.map(c => c.id);
const spans = (tl: Timeline, track: number) => tl.tracks[track]!.clips.map(c => [c.id, c.timelineIn, clipEnd(c)]);

describe("adding and updating clips together", () => {
  it("matches one edit at a time, including repeated updates, unsorted tracks and equal start times", () => {
    const base = cut();
    base.tracks[0]!.clips.reverse();
    const ops: TimelineOp[] = [
      { op: "addClip", trackId: "v1", clip: card("first", 0, 2) },
      { op: "updateClip", clipId: "first", patch: { opacity: 0.5 } },
      { op: "updateClip", clipId: "b", patch: { volume: 0.8 } },
      { op: "addClip", trackId: "v1", clip: card("second", 0, 1) },
      { op: "updateClip", clipId: "first", patch: { color: "red" } },
      { op: "updateClip", clipId: "line", patch: { text: "New" } },
    ];
    const result = applyOps(base, ops);
    expect(result).toEqual(ops.reduce(applyOp, base));
    expect(ids(result, 0)).toEqual(["a", "first", "second", "b"]);
    expect(() => applyOps(base, [...ops, ops[0]!])).toThrow("clip first already exists");
    expect(ids(base, 0)).toEqual(["b", "a"]);
  });

  it("preserves intermediate layer order when a clip moves away and back", () => {
    const result = applyOps(cut(), [
      { op: "addClip", trackId: "v1", clip: card("front", 0, 2) },
      { op: "updateClip", clipId: "a", patch: { timelineIn: 1 } },
      { op: "updateClip", clipId: "a", patch: { timelineIn: 0 } },
    ]);
    expect(ids(result, 0)).toEqual(["front", "a", "b"]);
  });
});

it("keeps both pieces below an overlapping picture after a split and further edits", () => {
  const base = cut();
  base.tracks[0]!.clips = [card("base", 0, 10), card("overlay", 2, 8)];
  const topAt = (tl: Timeline, time: number) => clipsAt(tl, time).findLast(hit => hit.track.id === "v1")?.clip.id;
  const split = applyOp(base, { op: "splitClip", clipId: "base", at: 5, newClipId: "tail" });
  expect(topAt(split, 3)).toBe("overlay");
  expect(topAt(split, 6)).toBe("overlay");
  expect(topAt(split, 9)).toBe("tail");
  const edited = applyOps(split, [
    { op: "updateClip", clipId: "tail", patch: { color: "blue" } },
    { op: "addClip", trackId: "v1", clip: card("next", 10, 12) },
  ]);
  expect(topAt(edited, 6)).toBe("overlay");
  const gapped = applyOp(edited, { op: "rippleInsertGap", at: 4, duration: 1 });
  expect(clipsAt(gapped, 7).findLast(hit => hit.track.id === "v1")?.clip).toMatchObject({ color: "black" });
});

it("preserves a three-picture stack in previews and handoffs when the bottom and middle split", () => {
  const base = emptyTimeline("project");
  base.tracks[0]!.clips = [card("base", 0, 10), card("middle", 2, 9), card("top", 3, 8)];
  const split = applyOps(base, [
    { op: "splitClip", clipId: "base", at: 5, newClipId: "baseTail" },
    { op: "splitClip", clipId: "middle", at: 6, newClipId: "middleTail" },
  ]);
  // The extra drawing priority on the base is bookkeeping. Only the split clip changed.
  const middleOnly = applyOp(base, { op: "splitClip", clipId: "middle", at: 6, newClipId: "middleTail" });
  const diff = diffTimelines(base, middleOnly);
  expect(diff.spots).toEqual([]);
  expect(diff.clips.map(c => c.type)).toEqual(["modified", "added"]);
  const at = indexClipsAt(split);
  expect(at(5.5).map(h => h.clip.id)).toEqual(["baseTail", "middle", "top"]);
  expect(at(6.5).map(h => h.clip.id)).toEqual(["baseTail", "middleTail", "top"]);
  expect(trackLayers(split.tracks[0]!.clips).map(row => row.map(c => c.id)))
    .toEqual([["base", "baseTail"], ["middle", "middleTail"], ["top"]]);
  expect(split.tracks[0]!.clips.map(c => c.timelineIn)).toEqual([0, 2, 3, 5, 6]);
});

describe("moveClip", () => {
  it("moves a clip in time at its own length and keeps the track in time order", () => {
    const moved = applyOps(cut(), [{ op: "moveClip", clipId: "a", timelineIn: 25 }]);
    expect(spans(moved, 0)).toEqual([["b", 10, 20], ["a", 25, 35]]);
    expect(moved.tracks[0]!.clips[1]).toMatchObject({ sourceIn: 0, sourceOut: 10 });
  });

  it("moves a clip to another track, and takes a caption's word timings with it", () => {
    const base = cut();
    const toAudio = applyOps(base, [{ op: "moveClip", clipId: "b", timelineIn: 20, trackId: "a1" }]);
    expect(ids(toAudio, 0)).toEqual(["a"]);
    expect(spans(toAudio, 1)).toEqual([["music", 0, 20], ["b", 20, 30]]);
    (base.tracks[2]!.clips[0] as CaptionClip).words = [{ text: "one", start: 2, end: 3 }, { text: "two", start: 3, end: 4 }];
    const later = applyOps(base, [{ op: "moveClip", clipId: "line", timelineIn: 12 }]);
    expect(later.tracks[2]!.clips[0]).toMatchObject({ timelineIn: 12, timelineOut: 14, words: [{ start: 12, end: 13 }, { start: 13, end: 14 }] });
  });

  it("refuses a clip or a track that isn't there, and a caption on a picture track, leaving the cut as it was", () => {
    const base = cut();
    const before = structuredClone(base);
    expect(() => applyOps(base, [{ op: "moveClip", clipId: "nope", timelineIn: 1 }])).toThrow("clip nope not found");
    expect(() => applyOps(base, [{ op: "moveClip", clipId: "a", timelineIn: 1, trackId: "v9" }])).toThrow("track v9 not found");
    expect(() => applyOps(base, [{ op: "moveClip", clipId: "line", timelineIn: 1, trackId: "v1" }])).toThrow("clip kind caption cannot go on video track");
    expect(() => applyOps(base, [{ op: "moveClip", clipId: "a", timelineIn: 1, trackId: "cap" }])).toThrow("clip kind media cannot go on caption track");
    expect(() => applyOp(base, { op: "moveClip", clipId: "a", timelineIn: 1, trackId: "v9" })).toThrow(OpError);
    expect(base).toEqual(before);
  });
});

describe("setTimeline", () => {
  it("renames the timeline and sets its background and caption style, and nothing else", () => {
    const base = cut();
    const changed = applyOps(base, [{ op: "setTimeline", patch: { name: "Director's cut", background: "#101010", captionStyle: { uppercase: true } } }]);
    expect(changed).toMatchObject({ name: "Director's cut", background: "#101010", captionStyle: { uppercase: true } });
    expect(changed.tracks).toEqual(base.tracks);
    expect(base.name).toBe("Main");
    expect(applyOps(changed, [{ op: "setTimeline", patch: {} }])).toEqual(changed);
  });

  it("changes only the caption style settings a patch names, on the timeline and on a track", () => {
    const base = cut();
    base.captionStyle = { color: "#FFFF00", outlineWidth: 0.08 };
    base.tracks[2]!.captionStyle = { y: 0.2, uppercase: true };
    const changed = applyOps(base, [
      { op: "setTimeline", patch: { captionStyle: { fontSize: 0.06 } } },
      { op: "updateTrack", trackId: "cap", patch: { captionStyle: { y: 0.3 } } },
    ]);
    expect(changed.captionStyle).toEqual({ color: "#FFFF00", outlineWidth: 0.08, fontSize: 0.06 });
    expect(changed.tracks[2]!.captionStyle).toEqual({ y: 0.3, uppercase: true });
    expect(base.captionStyle).toEqual({ color: "#FFFF00", outlineWidth: 0.08 });
    // Code can still clear the whole style by naming it with no value.
    const cleared = applyOp(changed, { op: "setTimeline", patch: { captionStyle: undefined } });
    expect(cleared.captionStyle).toBeUndefined();
  });

  it("refuses a background that isn't a color", () => {
    expect(() => applyOps(cut(), [{ op: "setTimeline", patch: { background: "red,negate" } }])).toThrow(ZodError);
  });
});

describe("an op that can't be applied", () => {
  const refused: Array<[TimelineOp, string]> = [
    [{ op: "addClip", trackId: "v9", clip: makeMediaClip("cam", 0, 1, 50, { id: "new" }) }, "track v9 not found"],
    [{ op: "addClip", trackId: "a1", clip: makeMediaClip("cam", 0, 1, 50, { id: "a" }) }, "clip a already exists"],
    [{ op: "addClip", trackId: "cap", clip: makeMediaClip("cam", 0, 1, 50, { id: "new" }) }, "clip kind media cannot go on caption track"],
    [{ op: "removeClip", clipId: "nope" }, "clip nope not found"],
    [{ op: "updateClip", clipId: "nope", patch: { volume: 0 } }, "clip nope not found"],
    [{ op: "splitClip", clipId: "nope", at: 5 }, "clip nope not found"],
    // A split on the clip's own edge would leave a clip of no length.
    [{ op: "splitClip", clipId: "b", at: 10 }, "split point 10 outside clip [10, 20)"],
    [{ op: "splitClip", clipId: "b", at: 20 }, "split point 20 outside clip [10, 20)"],
    [{ op: "splitClip", clipId: "b", at: 3 }, "split point 3 outside clip [10, 20)"],
    [{ op: "splitClip", clipId: "b", at: 15, newClipId: "music" }, "clip music already exists"],
    [{ op: "rippleDelete", start: 5, end: 5 }, "end must be > start"],
    [{ op: "rippleDelete", start: 6, end: 5 }, "end must be > start"],
    [{ op: "addTrack", track: makeTrack("video", "V1 again", "v1") }, "track v1 already exists"],
    [{ op: "addTrack", track: { ...makeTrack("video", "V2", "v2"), clips: [makeMediaClip("cam", 0, 1, 0, { id: "music" })] } }, "clip music already exists"],
    [{ op: "removeTrack", trackId: "v9" }, "track v9 not found"],
    [{ op: "updateTrack", trackId: "v9", patch: { muted: true } }, "track v9 not found"],
    [{ op: "addMarker", marker: marker("here", 3) }, "marker here already exists"],
    [{ op: "removeMarker", markerId: "nope" }, "marker nope not found"],
    [{ op: "updateMarker", markerId: "nope", patch: { text: "x" } }, "marker nope not found"],
  ];

  it("fails as an OpError that names the op, and changes nothing", () => {
    const base = cut();
    base.markers = [marker("here", 1)];
    const before = structuredClone(base);
    for (const [op, message] of refused) {
      let error: unknown;
      try { applyOps(base, [op]); } catch (e) { error = e; }
      expect(error, message).toBeInstanceOf(OpError);
      expect(error).toMatchObject({ name: "OpError", message, op });
    }
    expect(base).toEqual(before);
  });
});

describe("updateClip", () => {
  it("patches a clip's fields but never its id or kind, and re-sorts the track when it moves", () => {
    const changed = applyOps(cut(), [{ op: "updateClip", clipId: "a", patch: { id: "renamed", kind: "color", volume: 0.25, timelineIn: 30 } }]);
    expect(ids(changed, 0)).toEqual(["b", "a"]);
    expect(changed.tracks[0]!.clips[1]).toMatchObject({ id: "a", kind: "media", volume: 0.25, timelineIn: 30 });
  });

  it("refuses a patch the clip's schema doesn't allow", () => {
    expect(() => applyOps(cut(), [{ op: "updateClip", clipId: "a", patch: { volume: -1 } }])).toThrow(ZodError);
    expect(() => applyOps(cut(), [{ op: "updateClip", clipId: "a", patch: { sourceIn: Number.NaN } }])).toThrow(ZodError);
  });
});

describe("tracks and markers", () => {
  it("adds a track at the end or at an index, patches it and removes it", () => {
    const v2 = makeTrack("video", "V2", "v2");
    expect(applyOps(cut(), [{ op: "addTrack", track: v2 }]).tracks.map(t => t.id)).toEqual(["v1", "a1", "cap", "v2"]);
    const inserted = applyOps(cut(), [{ op: "addTrack", track: v2, index: 1 }, { op: "updateTrack", trackId: "v2", patch: { name: "B-roll", hidden: true } }]);
    expect(inserted.tracks.map(t => t.id)).toEqual(["v1", "v2", "a1", "cap"]);
    expect(inserted.tracks[1]).toMatchObject({ name: "B-roll", hidden: true, muted: false, clips: [] });
    expect(applyOps(inserted, [{ op: "removeTrack", trackId: "a1" }]).tracks.map(t => t.id)).toEqual(["v1", "v2", "cap"]);
  });

  it("keeps markers in time order as they are added, patched and removed", () => {
    const added = applyOps(cut(), [{ op: "addMarker", marker: marker("late", 9) }, { op: "addMarker", marker: marker("early", 2, 3) }]);
    expect(added.markers.map(m => m.id)).toEqual(["early", "late"]);
    const moved = applyOps(added, [{ op: "updateMarker", markerId: "late", patch: { time: 0 } }]);
    expect(moved.markers.map(m => m.id)).toEqual(["late", "early"]);
    const patched = applyOps(added, [{ op: "updateMarker", markerId: "late", patch: { text: "Fix this", resolved: true } }, { op: "removeMarker", markerId: "early" }]);
    expect(patched.markers).toMatchObject([{ id: "late", time: 9, text: "Fix this", resolved: true }]);
  });
});

describe("a ripple", () => {
  it("leaves picture, sound and captions intact when the requested gap has no length", () => {
    const base = cut();
    expect(applyOps(base, [{ op: "rippleInsertGap", at: 3, duration: 0 }])).toEqual(base);
  });

  it("moves markers after a removal earlier and pulls ones inside it to where the footage now joins", () => {
    const base = cut();
    base.markers = [marker("before", 1), marker("inside", 5), marker("at end", 6), marker("after", 10), marker("into", 3, 5), marker("across", 3, 9), marker("out of", 5, 9)];
    const removed = applyOps(base, [{ op: "rippleDelete", start: 4, end: 6 }]);
    expect(Object.fromEntries(removed.markers.map(m => [m.id, m.end === undefined ? m.time : [m.time, m.end]]))).toEqual({
      before: 1, inside: 4, "at end": 4, after: 8, into: [3, 4], across: [3, 7], "out of": [4, 7],
    });
  });

  it("removes from, or opens a gap in, only the tracks it names", () => {
    const removed = applyOps(cut(), [{ op: "rippleDelete", start: 4, end: 6, trackIds: ["v1"] }]);
    expect(spans(removed, 0).map(([, start, end]) => [start, end])).toEqual([[0, 4], [4, 8], [8, 18]]);
    expect(spans(removed, 1)).toEqual([["music", 0, 20]]);
    expect(spans(removed, 2)).toEqual([["line", 2, 4]]);
    const gap = applyOps(cut(), [{ op: "rippleInsertGap", at: 10, duration: 2, trackIds: ["a1"] }]);
    expect(spans(gap, 0)).toEqual([["a", 0, 10], ["b", 10, 20]]);
    expect(spans(gap, 1).map(([, start, end]) => [start, end])).toEqual([[0, 10], [12, 22]]);
  });

  it("drops clips of every kind that sit inside a removal and trims the ones across its edges", () => {
    const base = cut();
    base.tracks[0]!.clips.push(card("black", 20, 26));
    base.tracks[2]!.clips.push(caption("gone", 5, 6), caption("tail", 6.5, 8));
    const removed = applyOps(base, [{ op: "rippleDelete", start: 3, end: 7 }, { op: "rippleDelete", start: 15, end: 18 }]);
    // After the first removal the card sits at 16–22; the second trims its head to 18 and closes up to 15.
    expect(spans(removed, 0).filter(([id]) => id === "black")).toEqual([["black", 15, 19]]);
    expect(spans(removed, 2)).toEqual([["line", 2, 3], ["tail", 3, 4]]);
  });
});

describe("clip pieces", () => {
  const clip = makeMediaClip("cam", 10, 30, 100, { id: "c", speed: 2, audioFadeIn: 0.2, audioFadeOut: 0.3, videoFadeIn: 0.4, videoFadeOut: 0.5 });

  it("trim at the clip's speed, and leave a clip alone when the trim point is outside it", () => {
    // 20 s of source at double speed plays for 10 s: 100–110.
    expect(clipEnd(clip)).toBe(110);
    expect(trimHead(clip, 104)).toMatchObject({ timelineIn: 104, sourceIn: 18, sourceOut: 30 });
    expect(trimTail(clip, 104)).toMatchObject({ timelineIn: 100, sourceIn: 10, sourceOut: 18 });
    expect(trimHead(clip, 100)).toBe(clip);
    expect(trimHead(clip, 90)).toBe(clip);
    expect(trimTail(clip, 110)).toBe(clip);
    expect(trimTail(clip, 120)).toBe(clip);
    expect(trimHead(card("k", 2, 6), 3)).toMatchObject({ timelineIn: 3, timelineOut: 6 });
    expect(trimTail(card("k", 2, 6), 3)).toMatchObject({ timelineIn: 2, timelineOut: 3 });
  });

  it("split into two that keep their fades only on the outer edges", () => {
    const [left, right] = splitClip(clip, 104, "c2") as [MediaClip, MediaClip];
    expect(left).toMatchObject({ id: "c", sourceIn: 10, sourceOut: 18, audioFadeIn: 0.2, videoFadeIn: 0.4, audioFadeOut: 0, videoFadeOut: 0 });
    expect(right).toMatchObject({ id: "c2", timelineIn: 104, sourceIn: 18, sourceOut: 30, audioFadeIn: 0, videoFadeIn: 0, audioFadeOut: 0.3, videoFadeOut: 0.5 });
    expect(clip).toMatchObject({ audioFadeOut: 0.3, videoFadeIn: 0.4 });
  });

  it("shift without going before the start of the timeline, where a caption keeps only the words still on it", () => {
    expect(shiftClip(clip, -30)).toMatchObject({ timelineIn: 70, sourceIn: 10 });
    expect(shiftClip(clip, -130).timelineIn).toBe(0);
    expect(shiftClip(card("k", 2, 6), -3)).toMatchObject({ timelineIn: 0, timelineOut: 3 });
    const words = [{ text: "one", start: 2, end: 3 }, { text: "two", start: 3, end: 4 }, { text: "three", start: 4, end: 5 }];
    const line: CaptionClip = { ...caption("line", 2, 5, "one two three"), words };
    expect(shiftClip(line, 1)).toMatchObject({ timelineIn: 3, timelineOut: 6, text: "one two three", words: [{ start: 3 }, { start: 4 }, { start: 5 }] });
    expect(shiftClip(line, -3.5)).toMatchObject({ timelineIn: 0, timelineOut: 1.5, text: "two three", words: [{ text: "two", start: 0, end: 0.5 }, { text: "three", start: 0.5, end: 1.5 }] });
  });

  it("keep a caption whole when the opening is cut to between its first word and a start moved later than it", () => {
    const base = cut();
    // The line was made on its words and its start was then dragged half a second later.
    const words = [{ text: "so", start: 5, end: 5.2 }, { text: "here", start: 5.2, end: 5.6 }, { text: "we", start: 5.7, end: 6 }, { text: "go", start: 6.2, end: 6.6 }];
    base.tracks[2]!.clips = [{ ...caption("line", 5.5, 7, "so here we go"), words }];
    const line = (end: number) => applyOps(base, [{ op: "rippleDelete", start: 0, end }]).tracks[2]!.clips[0] as CaptionClip;
    const [so, here, we, go] = [[0, 0], [0, 0.3], [0.4, 0.7], [0.9, 1.3]].map(([start, end]) => ({ start: expect.closeTo(start!, 9), end: expect.closeTo(end!, 9) }));
    expect(line(5.3)).toMatchObject({ timelineIn: expect.closeTo(0.2, 9), timelineOut: expect.closeTo(1.7, 9), text: "so here we go", words: [so, here, we, go] });
    // Cut into the caption itself, it keeps the words still on it, as any other does.
    expect(line(5.65)).toMatchObject({ timelineIn: 0, text: "we go" });
  });
});

describe("transitions on clips", () => {
  const timeline = () => {
    const tl = emptyTimeline("prj");
    tl.tracks[0]!.clips = [makeMediaClip("m", 0, 2, 0, { id: "a" }), makeMediaClip("m", 5, 9, 2, { id: "b", transitionIn: { type: "push", duration: 0.4, direction: "left" } })];
    return tl;
  };
  it("stays at the join it was put on when its clip is split, and comes off with null", () => {
    const split = applyOps(timeline(), [{ op: "splitClip", clipId: "b", at: 3, newId: "c" }]);
    expect(split.tracks[0]!.clips.map(c => c.kind === "media" && c.transitionIn?.type)).toEqual([undefined, "push", undefined]);
    const off = applyOps(timeline(), [{ op: "updateClip", clipId: "b", patch: { transitionIn: null } }]);
    expect(off.tracks[0]!.clips[1]).not.toHaveProperty("transitionIn");
  });
});

describe("where a transition changes the video", () => {
  it("is around its join, not along the clip it leads into", () => {
    const before = emptyTimeline("prj");
    before.tracks[0]!.clips = [makeMediaClip("m", 0, 5, 0, { id: "a" }), makeMediaClip("m", 10, 15, 5, { id: "b" })];
    const after = applyOps(before, [{ op: "updateClip", clipId: "b", patch: { transitionIn: { type: "push", duration: 0.4, direction: "left" } } }]);
    expect(diffTimelines(before, after).ranges.map(r => [r.start, r.end].map(x => Math.round(x * 100) / 100))).toEqual([[4.8, 5.2]]);
  });
});

describe("ordered removal batches", () => {
  it("matches individual operations, including retained ids, caption words, marker edges and overlapping sound", () => {
    const base = cut();
    base.markers = [marker("across", 1, 15), marker("inside", 7, 9), marker("after", 19)];
    base.tracks[1]!.clips = [
      makeMediaClip("mic", 0, 10.04, 0, { id: "left", audioFadeOut: 0.08 }),
      makeMediaClip("mic", 15, 25.04, 9.96, { id: "right", audioFadeIn: 0.08 }),
    ];
    base.tracks[2]!.clips = [{ ...caption("cue", 0, 20), words: Array.from({ length: 20 }, (_, i) => ({
      text: String(i), start: i, end: i + 1,
    })) }];
    const ops = [[17, 20], [14, 16], [11, 12], [9, 11], [6, 8], [3, 4], [0, 1]]
      .map(([start, end]) => ({ op: "rippleDelete" as const, start: start!, end: end! }));
    const before = structuredClone(base);
    const original = new Set(base.tracks.flatMap(t => t.clips.map(c => c.id)));
    const normalize = (tl: Timeline) => {
      const ids = tl.tracks.flatMap(t => t.clips.map(c => c.id));
      expect(new Set(ids).size).toBe(ids.length);
      for (const track of tl.tracks) for (const c of track.clips) if (!original.has(c.id)) c.id = "fresh";
      return tl;
    };
    expect(normalize(applyOps(base, ops))).toEqual(normalize(ops.reduce((tl, op) => applyOp(tl, op), base)));
    expect(base).toEqual(before);
  });

  it("matches sequential frame cuts on multiple tracks, including fractional rates and exact joins", () => {
    const fps = 30_000 / 1001;
    const base = emptyTimeline("project");
    base.tracks[0]!.clips = [makeMediaClip("cam", 0, 400, 0, { reverse: true })];
    base.tracks[1]!.clips = Array.from({ length: 120 }, (_, i) =>
      makeMediaClip("mic", i * 60 / fps, (i + 1) * 60 / fps, i * 60 / fps, { id: "mic" + i }));
    const ops = Array.from({ length: 120 }, (_, i) => ({
      op: "rippleDelete" as const, start: (i * 60 + i % 13) / fps, end: (i * 60 + 18) / fps,
    })).reverse();
    const batch = applyOps(base, ops);
    const single = ops.reduce((tl, op) => applyOp(tl, op), base);
    for (const [i, track] of batch.tracks.entries()) {
      expect(track.clips).toHaveLength(single.tracks[i]!.clips.length);
      for (const [j, piece] of track.clips.entries()) {
        const ref = single.tracks[i]!.clips[j]!;
        if (piece.kind !== "media" || ref.kind !== "media") throw new Error("Expected media");
        expect(piece.timelineIn).toBeCloseTo(ref.timelineIn, 9);
        expect(piece.sourceIn).toBeCloseTo(ref.sourceIn, 9);
        expect(piece.sourceOut).toBeCloseTo(ref.sourceOut, 9);
      }
    }
  });
});

describe("timeline bugs found in review (2026-12-04)", () => {
  it("opens a gap at a crossfaded join without splitting either side's fade overhang", () => {
    const tl = emptyTimeline("p");
    tl.tracks[0]!.clips = [makeMediaClip("m", 0, 10, 0, { id: "v1" }), makeMediaClip("m", 20, 30, 10, { id: "v2" })];
    tl.tracks[1]!.clips = [
      { ...makeMediaClip("m", 0, 10.1, 0, { id: "a1" }), audioFadeOut: 0.2 },
      { ...makeMediaClip("m", 19.9, 30, 9.9, { id: "a2" }), audioFadeIn: 0.2 },
    ];
    const gap = applyOps(tl, [{ op: "rippleInsertGap", at: 10, duration: 2 }]);
    expect(gap.tracks[1]!.clips.map(c => [c.id, c.timelineIn, Number(clipEnd(c).toFixed(6))])).toEqual([["a1", 0, 10], ["a2", 12, 22]]);
    expect(gap.tracks[1]!.clips.map(c => c.kind === "media" && [c.sourceIn, c.sourceOut])).toEqual([[0, 10], [20, 30]]);
  });

  it("leaves markers in place when a ripple names tracks without the main footage", () => {
    const base = cut();
    base.markers = [marker("todo", 40, 44)];
    base.tracks[0]!.clips = [makeMediaClip("cam", 0, 60, 0, { id: "talk" })];
    base.tracks[1]!.clips = [makeMediaClip("music", 0, 60, 0, { id: "music" })];
    const removed = applyOps(base, [{ op: "rippleDelete", start: 10, end: 15, trackIds: ["a1"] }]);
    expect(removed.markers.map(m => [m.time, m.end])).toEqual([[40, 44]]);
    const gap = applyOps(base, [{ op: "rippleInsertGap", at: 10, duration: 3, trackIds: ["a1"] }]);
    expect(gap.markers.map(m => [m.time, m.end])).toEqual([[40, 44]]);
    const onMain = applyOps(base, [{ op: "rippleDelete", start: 10, end: 15, trackIds: ["v1"] }]);
    expect(onMain.markers.map(m => [m.time, m.end])).toEqual([[35, 39]]);
  });

  it("drops a caption word that only touches a cut's edge by rounding", () => {
    const base = cut();
    const t = (source: number) => 4.1 + (source - 7.3);
    const words = [["so", 15.2, 16.2], ["um", 16.2, 17.2], ["anyway", 17.2, 18.2]].map(([text, s, e]) => ({ text: text as string, start: t(s as number), end: t(e as number) }));
    base.tracks[2]!.clips = [{ ...caption("line", 12, 15, "so um anyway"), words }];
    const removed = applyOps(base, [{ op: "rippleDelete", start: 13, end: 14 }]);
    const texts = removed.tracks[2]!.clips.map(c => c.kind === "caption" && c.text);
    expect(texts.join(" | ")).not.toMatch(/\bum\b/);
    for (const c of removed.tracks[2]!.clips) if (c.kind === "caption") for (const w of c.words ?? []) expect(w.end - w.start).toBeGreaterThan(1e-6);
  });

  it("drops a sub-millisecond sliver when rippleDelete lands just past a clip edge", () => {
    const base = cut();
    const removed = applyOps(base, [{ op: "rippleDelete", start: 0.000101, end: 0.3 }]);
    const v1 = removed.tracks[0]!.clips.filter(c => c.kind === "media");
    expect(v1.every(c => (c.sourceOut - c.sourceIn) / (c.speed ?? 1) > 0.001)).toBe(true);
  });
});
