import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { crossfadeJoins, replayJoinFades, rippleJoins } from "./joinCrossfade.js";
import type { MediaAsset } from "./mediaSchema.js";
import { applyOps, type TimelineOp } from "./ops.js";
import { pictureSyncOps } from "./pictureSync.js";
import { adjustCut, cutAdjustBounds, cutAdjustLock, followLooks, playsAsBefore, putBackCut, putBackLooks, putBackMarkers, straightenJoinFades } from "./putBack.js";
import { splitJoinOps } from "./splitJoin.js";
import type { CaptionClip, Clip, MediaClip, Timeline } from "./timelineSchema.js";
import { clipEnd, sourceAt, timelineDuration } from "./time.js";

const FPS = 30;

/** One 60 s take, picture and sound, cut at 10–12 s and at 30–31 s, with a crossfade on each join's sound. */
function cutTwice() {
  const first = emptyTimeline("project");
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0, { id: "picture", volume: 0 })];
  first.tracks[1]!.clips = [makeMediaClip("take", 0, 60, 0, { id: "sound" })];
  const cut = applyOps(first, [{ op: "rippleDelete", start: 30, end: 31 }, { op: "rippleDelete", start: 10, end: 12 }]);
  const faded = replayJoinFades(cut, [{ at: 10, trackId: "a1" }, { at: 28, trackId: "a1" }], 0.04);
  return { first, faded };
}

/** What plays, without the clips' names: a clip put back together keeps the first one's. */
const played = (timeline: Timeline) => timeline.tracks.map(track => track.clips.map(({ id: _id, ...clip }) => clip));

it("puts back the footage one cut took out and leaves the other cut as it was", () => {
  const { first, faded } = cutTwice();
  // The sound's join is a crossfade: its clips overlap round the cut.
  expect(faded.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[0, 10.02], [9.98, 28.02], [27.98, 57]]);
  const back = putBackCut(faded, 10, 2, FPS)!;
  expect(timelineDuration(back)).toBeCloseTo(59);
  // The same as cutting only at 30–31 s and fading that join.
  const only = replayJoinFades(applyOps(first, [{ op: "rippleDelete", start: 30, end: 31 }]), [{ at: 30, trackId: "a1" }], 0.04);
  expect(JSON.parse(JSON.stringify(played(back), (_k, v) => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)))
    .toEqual(JSON.parse(JSON.stringify(played(only), (_k, v) => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)));
  // Both put back, it is the take again.
  const whole = putBackCut(back, 30, 1, FPS)!;
  expect(whole.tracks.map(t => t.clips.map(c => [c.timelineIn, clipEnd(c), c.kind === "media" && c.audioFadeIn, c.kind === "media" && c.audioFadeOut])))
    .toEqual([[[0, 60, 0, 0]], [[0, 60, 0, 0]]]);
});

it("keeps a later edit's look on the clip after the join, and moves markers along", () => {
  const { faded } = cutTwice();
  const punched = applyOps(faded, [{ op: "updateClip", clipId: faded.tracks[0]!.clips[1]!.id, patch: { transform: { x: 0, y: 0, scale: 1.1, rotation: 0 } } },
    { op: "addMarker", marker: { id: "m", time: 20, text: "Here" } }]);
  const back = putBackCut(punched, 10, 2, FPS)!;
  const [before, after] = back.tracks[0]!.clips;
  // The footage put back plays in the clip before the join; the punch-in still starts where it did in the take.
  expect([before!.timelineIn, clipEnd(before!), after!.timelineIn]).toEqual([0, 12, 12]);
  expect(after!.kind === "media" && [after.sourceIn, after.transform?.scale]).toEqual([12, 1.1]);
  expect(back.markers.map(m => m.time)).toEqual([22]);
});

it("answers nothing where the join isn't the cut's own any more", () => {
  const { faded } = cutTwice();
  // No join there, or not that much footage missing at it.
  expect(putBackCut(faded, 15, 2, FPS)).toBeUndefined();
  expect(putBackCut(faded, 10, 5, FPS)).toBeUndefined();
  // A clip a later edit laid across the join.
  const music = makeTrack("audio", "Music", "a2");
  music.clips = [makeMediaClip("song", 0, 40, 0)];
  expect(putBackCut({ ...faded, tracks: [...faded.tracks, music] }, 10, 2, FPS)).toBeUndefined();
});

it("answers nothing where the shot before the join was held, turned round or sped up since, right up to the cut", () => {
  const first = emptyTimeline("project");
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0, { id: "picture" })];
  const cut = applyOps(first, [{ op: "rippleDelete", start: 10, end: 12 }]);
  // Its last second before the cut, 9–10 s, plays another way now.
  const since = (patch: Record<string, unknown>) => applyOps(cut, [{ op: "splitClip", clipId: "picture", at: 9, newClipId: "last" }, { op: "updateClip", clipId: "last", patch }]);
  expect(putBackCut(since({ freezeFrame: true }), 10, 2, FPS)).toBeUndefined();
  expect(putBackCut(since({ reverse: true }), 10, 2, FPS)).toBeUndefined();
  const faster = since({ speedKeyframes: [{ time: 0, speed: 1 }, { time: 0.5, speed: 3 }] });
  expect(putBackCut(faster, clipEnd(faster.tracks[0]!.clips[1]!), 2, FPS)).toBeUndefined();
  // The shot after the join can play any way: the footage put back runs on from the one before it.
  const held = applyOps(cut, [{ op: "splitClip", clipId: cut.tracks[0]!.clips[1]!.id, at: 11, newClipId: "rest" }, { op: "updateClip", clipId: cut.tracks[0]!.clips[1]!.id, patch: { freezeFrame: true } }]);
  expect(putBackCut(held, 10, 2, FPS)!.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, clipEnd(c), c.sourceIn, !!c.freezeFrame]))
    .toEqual([[0, 12, 0, false], [12, 13, 12, true], [13, 60, 13, false]]);
});

it("puts back each shot a cut took from, and what lay over them, as the version it was made on had them", () => {
  const first = emptyTimeline("project");
  // One take in three shots: wide, a look closer, and one that zooms in as it starts and is quieter. Their sound crossfades where they meet.
  const framing = (scale: number) => ({ x: 0, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
  const zoom = [0, 4].map(time => ({ time, transform: framing(time ? 1.4 : 1), ease: "linear" as const }));
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 20, 0, { id: "wide", volume: 0 }), makeMediaClip("take", 20, 22, 20, { id: "closer", volume: 0, transform: framing(1.2) }),
    makeMediaClip("take", 22, 60, 22, { id: "zooms", volume: 0, keyframes: zoom })];
  first.tracks[1]!.clips = [makeMediaClip("take", 0, 20, 0), makeMediaClip("take", 20, 22, 20), makeMediaClip("take", 22, 60, 22, { volume: 0.5 })];
  const made = replayJoinFades(first, [{ at: 20, trackId: "a1" }, { at: 22, trackId: "a1" }], 0.04);
  made.tracks.push({ ...makeTrack("video", "Titles", "v2"), clips: [makeMediaClip("title", 0, 5, 15, { volume: 0 })] });
  made.markers = [{ id: "m", time: 19, end: 21, kind: "note", text: "This look", resolved: false }];
  const cut = applyOps(made, [{ op: "rippleDelete", start: 18, end: 25 }]), original = { timeline: made, start: 18 };
  const back = putBackCut(cut, 18, 7, FPS, original)!;
  expect(rounded(back)).toEqual(rounded(made));
  expect(back.markers).toEqual(made.markers);
  // A cut made since took the title's first second: the rest of it goes on from what is left.
  const earlier = [{ op: "rippleDelete" as const, start: 10, end: 16 }];
  const later = putBackCut(applyOps(cut, earlier), 12, 7, FPS, original)!;
  expect(rounded(later)).toEqual(rounded(applyOps(made, earlier)));
  expect(later.markers.map(m => [m.time, m.end])).toEqual([[13, 15]]);
});

it("puts a caption, or a sound that leads its picture, back as it was where a cut took only one end of it", () => {
  // Whole frames, where adding up what is left lands a hair short of the end the cut didn't touch.
  const at = (frame: number) => frame / FPS;
  const first = emptyTimeline("project");
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0)];
  first.tracks[1]!.clips = [makeMediaClip("chime", 10, at(311), at(94), { splitEdit: { leads: 0.2 } })];
  const words = ["That’s", "all", "of", "it"].map((text, i) => ({ text, start: at(260 + i * 12.5), end: at(272.5 + i * 12.5) }));
  first.tracks.push({ ...makeTrack("caption", "Captions"), clips: [{ id: "line", kind: "caption", enabled: true, timelineIn: at(260), timelineOut: at(310), text: "That’s all\nof it", words }] });
  for (const [start, end] of [[100, 160], [205, 265]] as const) {
    const cut = applyOps(first, [{ op: "rippleDelete", start: at(start), end: at(end) }]);
    const back = putBackCut(cut, at(start), at(end - start), FPS, { timeline: first, start: at(start) });
    expect(back && rounded(back), `cut at frame ${start}`).toEqual(rounded(first));
  }
});

it("keeps a to-do on its footage as an edge of the cut that took some of it is dragged in", () => {
  // The cut takes 10-20 s. One to-do is for 7-13 s, one for a moment at 15 s, and one for 18-24 s.
  const first = emptyTimeline("project"), todo = (id: string, time: number, end?: number) => ({ id, time, ...(end && { end }), kind: "todo" as const, text: "", resolved: false });
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0)];
  first.markers = [todo("ends", 7, 13), todo("whole", 15), todo("starts", 18, 24)];
  const cut = applyOps(first, [{ op: "rippleDelete", start: 10, end: 20 }]), original = { timeline: first, start: 10 };
  const times = (tl?: Timeline) => tl?.markers.map(m => [m.time, ...m.end === undefined ? [] : [m.end]]);
  const drag = (start: number, end: number) => times(adjustCut(cut, 10, 10, start, end, FPS, undefined, { original }));
  expect(times(cut)).toEqual([[7, 10], [10], [10, 14]]);
  expect(drag(2, 0)).toEqual([[7, 12], [12], [12, 16]]);
  expect(drag(4, 0)).toEqual([[7, 13], [14], [14, 18]]);
  expect(drag(0, -4)).toEqual([[7, 10], [10], [12, 18]]);
  expect(drag(0, -6)).toEqual([[7, 10], [11], [14, 20]]);
  expect(drag(-1, 1)).toEqual([[7, 9], [9], [9, 12]]);
});

describe("a clip that a cut went through, with the cut put back", () => {
  const zoom = [0, 30].map(time => ({ time, transform: { x: 0, y: 0, scale: time ? 1.4 : 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 }, ease: "linear" as const }));
  const ducked = [[3, 0], [4, -10], [25, -10], [26, 0]].map(([time, db]) => ({ time: time!, db: db!, ease: "linear" as const }));
  /** Thirty seconds of the take, then more of it, and a cut from 27 to 29 s. */
  const setUp = (more: Partial<MediaClip>) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 30, 0, { id: "shot", ...more }), makeMediaClip("take", 40, 60, 30, { id: "next" })];
    const before = applyOps(first, []), cut = applyOps(before, [{ op: "rippleDelete", start: 27, end: 29 }]);
    return { before, cut, back: (tl = cut) => putBackCut(tl, 27, 2, FPS, { timeline: before, start: 27 })! };
  };

  it.each<[string, Partial<MediaClip>]>([
    ["with its slow zoom and its whole fade", { keyframes: zoom, videoFadeOut: 2, audioFadeOut: 2 }],
    ["with its level going down and up again and its whole fade", { volumeKeyframes: ducked, audioFadeOut: 3 }],
    ["whose sound leads its picture, and carries on past it", { splitEdit: { leads: 0.4, trails: 0.6 } }],
    ["that speeds up", { sourceOut: 55, speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 10, speed: 2, ease: "linear" }], videoFadeOut: 2 }],
  ])("is one clip again %s", (_, more) => {
    const { before, back } = setUp(more);
    expect(rounded(back())).toEqual(rounded(before));
  });

  it("stays in two where one of them has been given another zoom since", () => {
    const { cut, back } = setUp({ keyframes: zoom }), [, rest] = cut.tracks[0]!.clips as MediaClip[];
    const closer = rest!.keyframes!.map(k => ({ ...k, transform: { ...k.transform, scale: 2 } }));
    const now = applyOps(cut, [{ op: "updateClip", clipId: rest!.id, patch: { keyframes: closer } }]);
    expect(back(now).tracks[0]!.clips.map(c => [c.timelineIn, clipEnd(c), (c as MediaClip).keyframes?.at(-1)?.transform.scale])).toEqual([[0, 29, 1.4], [29, 30, 2], [30, 50, undefined]]);
  });
});

describe("a to-do over a stretch, with a cut put back", () => {
  const at = (frame: number) => frame / FPS;
  const marked = (time: number, end: number) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 90, 0)];
    first.markers = [{ id: "todo", time, end, kind: "todo", text: "", resolved: false }];
    return first;
  };

  it("stays at the later cut that took all of it, however its ends are rounded there", () => {
    const first = marked(at(1027), at(1951)), cut = { start: at(354), end: at(529) };
    const after = applyOps(first, [{ op: "rippleDelete", ...cut }]), later = applyOps(after, [{ op: "rippleDelete", start: at(601), end: after.markers[0]!.end! }]);
    const [left] = later.markers;
    // Both of its ends are at that cut, a rounding error apart.
    expect(left!.end! - left!.time).toBeLessThan(0);
    const [marker] = putBackCut(later, cut.start, cut.end - cut.start, FPS, { timeline: first, start: cut.start })!.markers;
    expect([marker!.time, marker!.end]).toEqual([expect.closeTo(at(776), 9), expect.closeTo(at(776), 9)]);
  });

  it("is back over all of it where an edge dragged before had left its start at the join", () => {
    const first = marked(22, 30), cut = applyOps(first, [{ op: "rippleDelete", start: 24, end: 34 }]);
    expect(cut.markers.map(m => [m.time, m.end])).toEqual([[22, 24]]);
    // As dragging the start out past it and in again could leave it.
    const dragged = { ...cut, markers: cut.markers.map(m => ({ ...m, time: 24 })) };
    expect(putBackCut(dragged, 24, 10, FPS, { timeline: first, start: 24 })!.markers.map(m => [m.time, m.end])).toEqual([[22, 30]]);
  });
});

describe("a shot that a cut took out whole", () => {
  const framed = (scale: number) => ({ transform: { x: 0, y: 0, scale, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } }), grey = { opacity: 0.5 };
  const zoom = (to: number): Partial<MediaClip> => ({ keyframes: [1, to].map((scale, i) => ({ time: i * 3, ...framed(scale), ease: "linear" })) });
  const cleaned = { effects: [{ type: "denoise", params: { amount: 0.5 }, enabled: true }] };
  const give = (timeline: Timeline, looks: Record<string, Partial<MediaClip>>) => applyOps(timeline, Object.entries(looks).map(([clipId, patch]) => ({ op: "updateClip", clipId, patch })));
  /** A shot of the take, 30 s of it in three more, then an outro. A cut takes 14-20 s: the end of the second, the third whole and the start of the fourth. */
  const shots = (piece: Partial<MediaClip> = {}, others: Partial<MediaClip> = {}) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 40, 45, 0, { id: "first" }), makeMediaClip("take", 2, 12, 5, { id: "left", ...others }), makeMediaClip("take", 12, 16, 15, { id: "piece", ...piece }),
      makeMediaClip("take", 16, 32, 19, { id: "right", ...others }), makeMediaClip("outro", 1, 5, 35, { id: "outro" })];
    const before = give(first, {});
    return { before, cut: applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]) };
  };
  const back = (before: Timeline, now: Timeline) => putBackCut(now, 14, 6, FPS, { timeline: before, start: 14 });
  const shot = (timeline: Timeline | undefined, id = "piece") => timeline?.tracks.flatMap(t => t.clips).find(c => c.id === id);

  it.each<[string, Partial<MediaClip>, Record<string, Partial<MediaClip>>, Partial<MediaClip>]>([
    ["as it was where only the one before it has another look now", {}, { left: grey }, {}],
    ["as it was where only the one after it has", {}, { right: grey }, {}],
    ["as it was where each of them was given something else", {}, { left: grey, right: framed(1.3) }, {}],
    ["with the look both of them were given", {}, { left: grey, right: grey }, grey],
    ["with that and its own punch-in", framed(1.3), { left: grey, right: grey }, grey],
    ["with that where each of them was given a punch-in too", framed(1.3), { left: { ...grey, ...framed(1.1) }, right: grey }, grey],
    ["with its own zoom where nothing moves over them, and that was said of them again", zoom(1.2), { left: { keyframes: [] }, right: { keyframes: [], volumeKeyframes: [] } }, {}],
  ])("comes back between the shots beside it %s", (_, piece, since, look) => {
    const { before, cut } = shots(piece);
    expect(played(back(before, give(cut, since))!)).toEqual(played(give(before, { ...since, piece: look })));
  });

  /** Two or three shots of the take, 10 s each, and a cut that takes one of them whole. */
  const row = (count: number, gone: number) => {
    const before = emptyTimeline("project");
    before.tracks[0]!.clips = Array.from({ length: count }, (_, i) => makeMediaClip("take", i * 12, i * 12 + 10, i * 10, { id: `shot${i}` }));
    return { before, cut: applyOps(before, [{ op: "rippleDelete", start: gone * 10, end: gone * 10 + 10 }]), start: gone * 10 };
  };
  const looks = (timeline: Timeline) => timeline.tracks[0]!.clips.map(c => [c.id, c.kind === "media" && c.opacity, c.kind === "media" && c.volume]);
  const halves = (id: string, at: number, ...given: Array<Partial<MediaClip>>): TimelineOp[] => [{ op: "splitClip", clipId: id, at, newClipId: "rest" }, ...given.map((patch, i): TimelineOp => ({ op: "updateClip", clipId: i ? "rest" : id, patch }))];
  const dim = { opacity: 0.5, volume: 0.3 };
  it.each<[string, number, number, TimelineOp[], Array<[string, number, number]>]>([
    ["as it was where only the start of the one after it was given a look", 2, 0, halves("shot1", 3, dim), [["shot0", 1, 1], ["shot1", 0.5, 0.3], ["rest", 1, 1]]],
    ["as it was where only the end of that was", 2, 0, halves("shot1", 7, {}, dim), [["shot0", 1, 1], ["shot1", 1, 1], ["rest", 0.5, 0.3]]],
    ["as it was where only the end of the one before it was", 2, 1, halves("shot0", 7, {}, dim), [["shot0", 1, 1], ["rest", 0.5, 0.3], ["shot1", 1, 1]]],
    ["as it was where all of the one before it was, and the start of the one after it", 3, 1, [{ op: "updateClip", clipId: "shot0", patch: dim }, ...halves("shot2", 13, dim)], [["shot0", 0.5, 0.3], ["shot1", 1, 1], ["shot2", 0.5, 0.3], ["rest", 1, 1]]],
    ["with the look that both halves of the one after it were given", 2, 0, halves("shot1", 3, dim, dim), [["shot0", 0.5, 0.3], ["shot1", 0.5, 0.3], ["rest", 0.5, 0.3]]],
    ["with the one thing both halves of that were given", 2, 0, halves("shot1", 3, dim, { volume: 0.3 }), [["shot0", 1, 0.3], ["shot1", 0.5, 0.3], ["rest", 1, 0.3]]],
  ])("comes back %s", (_, count, gone, since, expected) => {
    const { before, cut, start } = row(count, gone), now = applyOps(cut, since), was = { timeline: before, start };
    const result = putBackCut(now, start, 10, FPS, was)!;
    expect(looks(result)).toEqual(expected);
    expect(playsAsBefore(result, now, was, was, start, 10, FPS)).toBe(true);
  });

  it.each<[string, Partial<MediaClip>, Record<string, Partial<MediaClip>>]>([
    ["each of the shots beside it was framed in its own way since", {}, { left: framed(1.1), right: framed(1.3) }],
    ["each of them was given a zoom along its own length", {}, { left: zoom(1.2), right: zoom(1.2) }],
    ["it was a punch-in, and both of them were framed anew", framed(1.3), { left: framed(1.1), right: framed(1.1) }],
  ])("is left to Scarlet where %s", (_, piece, since) => {
    const { before, cut } = shots(piece);
    expect(back(before, give(cut, since))).toBeUndefined();
  });

  const muted = { volume: 0 }, heard = { volume: 1 };
  it.each<[string, Partial<MediaClip>, Partial<MediaClip>, Record<string, Partial<MediaClip>>, Partial<MediaClip>]>([
    ["muted as both of them are now", {}, {}, { left: muted, right: muted }, muted],
    ["heard as both of them are now, where all three were muted", muted, muted, { left: heard, right: heard }, heard],
    ["muted as it was where only one of those is heard now", muted, muted, { left: heard }, {}],
    ["muted where it was the only one, whatever level both of them have now", muted, {}, { left: { volume: 0.5 }, right: { volume: 0.5 } }, {}],
    ["as wide as it was, where the punch-in both of them had has been taken off", {}, framed(1.3), { left: { transform: undefined }, right: { transform: undefined } }, {}],
  ])("comes back between the shots beside it %s", (_, piece, others, since, level) => {
    const { before, cut } = shots(piece, others);
    expect(played(back(before, give(cut, since))!)).toEqual(played(give(before, { ...since, piece: level })));
  });

  /** Each of the shots beside it with its sound on a track of its own, as a crossfade puts it there. */
  const apart = (timeline: Timeline, volume: number): Timeline => ({ ...timeline, tracks: timeline.tracks.map((t, i) => i !== 1 ? t : { ...t, clips: (timeline.tracks[0]!.clips as MediaClip[]).filter(c => ["left", "right"].includes(c.id)).map(c => ({ ...c, id: `${c.id}_sound`, volume })) }) });
  it.each(["since", "already"])("comes back heard as both of them are now, where all three were muted and theirs is on a track of its own %s", when => {
    const { before: first } = shots(muted, muted), before = when === "already" ? apart(first, 0) : first, cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]);
    expect(shot(back(before, when === "already" ? give(cut, { left_sound: heard, right_sound: heard }) : apart(cut, 1)))).toEqual({ ...shot(before), ...heard });
  });

  const seen = (opacity: number) => ({ opacity });
  it.each<[string, { own?: Partial<MediaClip>; it: Partial<MediaClip>; them?: Partial<MediaClip>; left?: Partial<MediaClip> }, Record<string, Partial<MediaClip>>, Partial<MediaClip> | undefined]>([
    ["loses a look with both of them", { it: grey }, { left: seen(1), right: seen(1) }, seen(1)],
    ["loses one that only one of them has now", { it: grey }, { left: seen(1) }, seen(1)],
    ["is as it was where only one of them had been given another before that", { it: grey }, { left: seen(1), right: seen(0.9) }, seen(1)],
    ["has what both of them had been given before that", { it: grey }, { left: seen(0.8), right: seen(0.8) }, seen(0.8)],
    ["is heard again with both of them", { it: muted, them: muted }, { left: heard, right: heard }, heard],
    ["keeps one of its own", { own: seen(0.3), it: seen(0.3), them: grey }, { left: seen(1), right: seen(1) }, {}],
    ["keeps one of its own that was the same", { own: grey, it: grey }, { left: seen(1), right: seen(1) }, {}],
    ["keeps one it was given alone since", { it: seen(0.3), them: grey }, { left: seen(1), right: seen(1) }, {}],
    ["is left to Scarlet where each of them has another without it", { it: grey }, { left: seen(0.8), right: seen(0.9) }, undefined],
    ["is left to Scarlet where they are zoomed without it", { it: framed(1.3) }, { left: { transform: undefined, ...zoom(1.2) }, right: { transform: undefined, ...zoom(1.2) } }, undefined],
    ["is left to Scarlet where one of them has been given another since, so whether it was given that isn't known", { it: grey, left: seen(0.7) }, { right: seen(1) }, undefined],
  ])("%s, once a reject has put it back", (_, { own, it: look, them = look, left = them }, off, is) => {
    const { before: then } = shots(own), was = give(then, { left, piece: look, right: them }), now = give(was, off);
    expect(followLooks(was, now, new Map([["piece", then]]), FPS)).toEqual(is && give(now, { piece: is }));
  });

  it("is the video as it stands where no reject has put anything back, and a shot there stays as it is where how it was before its cut isn't known", () => {
    const { before } = shots(grey, grey), now = give(before, { left: seen(1), right: seen(1) });
    expect(followLooks(before, now, new Map(), FPS)).toBe(now);
    expect(followLooks(before, now, new Map([["piece", undefined]]), FPS)).toEqual(now);
  });

  it("is heard again, once a reject has put it back, with those beside it whose sound is on a track of its own", () => {
    const { before } = shots(muted, muted), { before: then } = shots();
    expect(followLooks(apart(before, 0), apart(before, 1), new Map([["piece", then]]), FPS)).toEqual(apart(give(before, { piece: heard }), 1));
  });

  it("loses a look with the only one of its recording beside it, whatever the shots of another one have, but not for a zoom that moves", () => {
    // The fourth shot comes back too, and the outro after it is of another recording.
    const { before: then } = shots(), all = give(then, { first: grey, left: grey, piece: grey, right: grey, outro: grey }), side = new Map(["piece", "right"].map(id => [id, then]));
    const now = give(all, { left: seen(1) });
    expect(followLooks(all, now, side, FPS)).toEqual(give(now, { piece: seen(1), right: seen(1) }));
    // Another shot of it that never had that look says it was given to these by name.
    const some = give(then, { left: grey, piece: grey, right: grey }), without = give(some, { left: seen(1) });
    expect(followLooks(some, without, side, FPS)).toEqual(without);
    const framedAll = give(then, { first: framed(1.3), left: framed(1.3), piece: framed(1.3), right: framed(1.3) });
    // A zoom only one of them has again is its own.
    const zoomed = { transform: undefined, ...zoom(1.2) }, one = give(framedAll, { left: zoomed });
    expect(followLooks(framedAll, one, side, FPS)).toEqual(give(one, { piece: { transform: undefined }, right: { transform: undefined } }));
    expect(followLooks(framedAll, give(framedAll, { first: zoomed, left: zoomed }), side, FPS)).toBeUndefined();
  });

  it.each<[string, number, Partial<MediaClip>]>([["muted", 0, muted], ["at the level it is heard at", 0.5, { volume: 0.5 }]])("comes back %s where the sound of the shots beside it is on a track of its own now", (_, volume, level) => {
    const { before, cut } = shots(), now = apart(give(cut, { left: muted, right: muted }), volume);
    // An earlier, muted copy of it is still there.
    now.tracks.splice(1, 0, { ...makeTrack("audio", "Earlier", "earlier"), clips: now.tracks[1]!.clips.map(c => ({ ...c, id: `${c.id}_earlier`, volume: 0 }) as MediaClip) });
    expect(shot(back(before, now))).toEqual({ ...shot(before), ...level });
  });

  it("stays muted where it was the only one, though the sound of the others is on a track of its own at another level now", () => {
    const { before: first } = shots(muted, muted), before = apart(first, 1), cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]);
    expect(shot(back(before, give(cut, { left_sound: { volume: 0.5 }, right_sound: { volume: 0.5 } })))).toEqual(shot(before));
  });

  it("comes back silent where another clip of its recording, the only one left on its track, is heard now", () => {
    const { before } = shots({ mediaId: "screen", ...muted });
    before.tracks[0]!.clips.push(makeMediaClip("screen", 40, 44, 39, { id: "later", ...muted }));
    expect(shot(back(before, give(applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]), { later: heard })))).toEqual(shot(before));
  });

  it.each([0.1, 0.012])("is left to Scarlet where the pictures beside it were moved by %s s to put them in time with their sound, so they are silent and out of step with it", lead => {
    const { before, cut } = shots(), take = { id: "take", name: "take", kind: "video", path: "take.mov", duration: 60, hasAudio: true } as MediaAsset;
    const now = applyOps(cut, pictureSyncOps(cut, [take], "take", lead).ops);
    expect(shot(now, "left")).toMatchObject(muted);
    expect(back(before, now)).toBeUndefined();
  });

  it.each<[string, Partial<MediaClip>]>([
    ["a zoom that moves", zoom(1.2)], ["a dip in its level", { volumeKeyframes: [0, -12, 0].map((db, i) => ({ time: 2 + i, db, ease: "linear" })) }], ["a zoom, backwards", { ...zoom(1.2), reverse: true }],
  ])("plays as before beside a shot the cut shortened that has %s on it", (_, look) => {
    // Turned round since, it would play other footage there.
    for (const side of ["left", "right"] as const) for (const since of look.reverse ? [false] : [true, false]) {
      const first = shots({}, {}), before = since ? first.before : give(first.before, { [side]: look }), cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]);
      const now = since ? give(cut, { [side]: look }) : cut, result = look.reverse ? before : back(before, now)!;
      expect(playsAsBefore(result, now, { timeline: before, start: 14 }, { timeline: before, start: 14 }, 14, 6, FPS), `${side}, ${since ? "since" : "from before it"}`).toBe(true);
      // On other footage it isn't what the shot has now.
      const keys = shot(result, side) as MediaClip, later = <T extends { time: number }>(list?: T[]) => list?.map(k => ({ ...k, time: k.time + 0.5 }));
      const moved = give(result, { [side]: { keyframes: later(keys.keyframes), volumeKeyframes: later(keys.volumeKeyframes) } });
      expect(playsAsBefore(moved, now, { timeline: before, start: 14 }, { timeline: before, start: 14 }, 14, 6, FPS), `${side}, moved`).toBe(false);
    }
  });

  it.each<[string, Partial<MediaClip>, Partial<MediaClip>]>([
    ["as it did", {}, {}],
    ["at their new level", { volume: 0.5 }, { volume: 0.5 }],
    ["cleaned up as they were", cleaned, cleaned],
  ])("sounds %s where a crossfade has put the sound of the shots beside it on a track of its own", (_, since, sound) => {
    const { before, cut } = shots();
    // Its track's own effect is on that sound too there.
    for (const timeline of [before, cut]) timeline.tracks[0]!.effects = [{ type: "loudnorm", params: {}, enabled: true }];
    const faded = crossfadeJoins(cut, undefined, [5, 29], 0.1).timeline, sounds = faded.tracks.filter(t => t.kind === "audio").flatMap(t => t.clips) as MediaClip[];
    expect(sounds.map(c => c.effects.length)).toEqual([1, 1, 1, 1]);
    const now = applyOps(faded, sounds.map(c => ({ op: "updateClip", clipId: c.id, patch: { ...since, effects: [...since.effects ?? [], ...c.effects] } })));
    expect(shot(back(before, now))).toEqual({ ...shot(before), ...sound });
  });

  it.each<[string, Partial<MediaClip>, Partial<MediaClip>, Partial<MediaClip> | undefined]>([
    ["quieter with both of them", { volume: 0.5 }, { volume: 0.5 }, { volume: 0.5 }],
    ["muted with both of them", muted, muted, muted],
    ["cleaned up with both of them", cleaned, cleaned, cleaned],
    ["as loud as it was where only one of them is quieter", { volume: 0.5 }, {}, {}],
    ["as it was where only one of them was cleaned up", {}, cleaned, {}],
  ])("has its sound back on the track it had for that, %s now", (_, left, right, own) => {
    const { before: whole } = shots(muted), voice = makeMediaClip("take", 12, 16, 15, { id: "voice" });
    const before = { ...whole, tracks: whole.tracks.map((t, i) => i === 1 ? { ...t, clips: [voice] } : t) };
    const now = give(applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]), { left, right });
    expect(played(back(before, now)!)).toEqual(played(give(before, { left, right, ...own && { voice: own } })));
  });
  describe.each(([["muted", muted], ["held on one picture", { freezeFrame: true }]] as const).flatMap(([what, silent]) => ([["quieter", { volume: 0.5 }, { volume: 1 }], ["cleaned up", cleaned, { effects: [] }]] as const)
    .map(([how, level, off]) => [what, how, silent, level, off] as const)))("where the shot beside it is %s, and those that are heard are %s now", (_what, _how, silent, level, off) => {
    const quiet = (id: string) => give(shots().before, { [id]: silent }), made = (before: Timeline) => ({ timeline: before, start: 14 });

    it("goes by the next one that is heard", () => {
      const before = quiet("left"), cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]), now = give(cut, { first: level, right: level }), result = back(before, now)!;
      expect(played(result)).toEqual(played(give(before, { first: level, piece: level, right: level })));
      expect(playsAsBefore(result, now, made(before), made(before), 14, 6, FPS)).toBe(true);
      expect(playsAsBefore(give(result, { piece: off }), now, made(before), made(before), 14, 6, FPS)).toBe(false);
      // Only one of them was given it.
      expect(played(back(before, give(cut, { right: level }))!)).toEqual(played(give(before, { right: level })));
    });

    it.each(["piece", "left"])("goes by all that are heard, for the last of its recording (%s)", id => {
      const before = quiet(id), cut = applyOps(before, [{ op: "rippleDelete", start: 18, end: 35 }]), others = ["first", "left", "piece"].filter(other => other !== id);
      const all = (ids: string[]) => Object.fromEntries(ids.map(other => [other, level])), put = (now: Timeline) => putBackCut(now, 18, 17, FPS, { timeline: before, start: 18 })!;
      expect(played(put(give(cut, all(others))))).toEqual(played(give(before, all([...others, "right"]))));
      expect(played(put(give(cut, all(others.slice(1)))))).toEqual(played(give(before, all(others.slice(1)))));
    });

    it("loses it again with them, once a reject has put it back", () => {
      const before = quiet("left"), was = give(before, { first: level, piece: level, right: level });
      expect(followLooks(was, give(was, { first: off, right: off }), new Map([["piece", before]]), FPS)).toEqual(give(was, { first: off, piece: off, right: off }));
    });

    it("is left to Scarlet where none of its recording is beside it", () => {
      const before = give(shots({ mediaId: "screen" }).before, { left: silent }), cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]);
      expect(back(before, give(cut, { first: level, right: level, outro: level }))).toBeUndefined();
      expect(played(back(before, give(cut, { first: level, right: level }))!)).toEqual(played(give(before, { first: level, right: level })));
      // Something seen that every one of them was given isn't a matter of what is heard.
      expect(back(before, give(cut, { first: grey, left: grey, right: grey, outro: grey }))).toBeUndefined();
      expect(played(back(before, give(cut, { first: grey, right: { ...grey, ...level }, outro: grey }))!)).toEqual(played(give(before, { first: grey, right: { ...grey, ...level }, outro: grey })));
    });
  });

  it("is heard at the level all of its recording has now, for a last one that was muted as the shot beside it was", () => {
    const { before } = shots(muted), last = give(before, { right: muted }), cut = applyOps(last, [{ op: "rippleDelete", start: 18, end: 35 }]), level = { volume: 0.5 };
    const put = (since: Record<string, Partial<MediaClip>>) => putBackCut(give(cut, since), 18, 17, FPS, { timeline: last, start: 18 })!;
    expect(shot(put({ first: level, left: level, piece: level }), "right")).toMatchObject(level);
    expect(shot(put({ first: level, left: level }), "right")).toMatchObject(muted);
  });

  /** Where a cut leaves only one shot of its recording beside a shot it took whole: that cut, what is beside it, and the others. */
  const alone: Array<[string, MediaClip[], [number, number], string, string[]]> = [
    ["at the start of the video", [makeMediaClip("take", 0, 10, 0, { id: "piece" }), makeMediaClip("take", 10, 20, 10, { id: "beside" }), makeMediaClip("take", 20, 60, 20, { id: "far" })], [0, 12], "beside", ["far"]],
    ["at the end of the video", [makeMediaClip("take", 0, 10, 0, { id: "far" }), makeMediaClip("take", 10, 50, 10, { id: "beside" }), makeMediaClip("take", 50, 60, 50, { id: "piece" })], [48, 60], "beside", ["far"]],
    ["after another recording", [makeMediaClip("screen", 0, 5, 0, { id: "screen" }), makeMediaClip("take", 0, 10, 5, { id: "piece" }), makeMediaClip("take", 10, 55, 15, { id: "beside" })], [3, 17], "beside", ["screen"]],
    ["before another recording, with one of its own further on", [makeMediaClip("take", 0, 10, 0, { id: "beside" }), makeMediaClip("take", 10, 20, 10, { id: "piece" }), makeMediaClip("screen", 0, 30, 20, { id: "screen" }), makeMediaClip("take", 20, 30, 50, { id: "far" })], [10, 20], "beside", ["far"]],
  ];
  it.each(alone.flatMap(([where, clips, cut, beside, others]) => ([["a look", grey, ""], ["a punch-in", framed(1.2), ""], ["a level", { volume: 0.5 }, ""], ["silence", muted, ""], ["a level", { volume: 0.5 }, " sound"], ["silence", muted, " sound"]] as const)
    .map(([what, look, on]) => [where, what, on, look, clips, cut, beside, others] as const)))(
    "comes back %s as it was where only the shot beside it was given %s since, and with that where all the others were too (on its%s)", (_where, _what, on, look, clips, [from, to], beside, others) => {
      const first = emptyTimeline("project"), looks = (ids: string[]) => Object.fromEntries(ids.map(id => [id + on, look]));
      // With its sound on its own track, or on one for it.
      first.tracks[0]!.clips = (structuredClone(clips) as MediaClip[]).map(c => on ? { ...c, volume: 0 } : c);
      if (on) first.tracks[1]!.clips = (structuredClone(clips) as MediaClip[]).map(c => ({ ...c, id: c.id + on }));
      const cut = applyOps(first, [{ op: "rippleDelete", start: from, end: to }]), whole = (ids: string[]) => putBackCut(give(cut, looks(ids)), from, to - from, FPS, { timeline: first, start: from });
      expect(played(whole([beside])!)).toEqual(played(give(first, looks([beside]))));
      expect(played(whole([beside, ...others])!)).toEqual(played(give(first, looks([beside, "piece", ...others]))));
    });
  it("comes back at the start of the video with the start of the shot after it, whose level dips, both as they are now", () => {
    const first = emptyTimeline("project"), dip = [0, -12, 0].map((db, i) => ({ time: 5 + i, db, ease: "linear" as const }));
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 4, 0, { id: "piece" }), makeMediaClip("take", 10, 30, 4, { id: "right", volumeKeyframes: dip })];
    const cut = applyOps(first, [{ op: "rippleDelete", start: 0, end: 6 }]), whole = (tl: Timeline) => putBackCut(tl, 0, 6, FPS, { timeline: first, start: 0 });
    expect(played(whole(cut)!)).toEqual(played(first));
    expect(played(whole(give(cut, { right: grey }))!)).toEqual(played(give(first, { piece: grey, right: grey })));
  });

  it.each([["heard", 1], ["muted", 0]])("stays silent where its sound was on a track of its own and %s, whatever the shots beside it were given", (_, volume) => {
    const { before } = shots({ volume: 0 }, { volume: 0 });
    before.tracks[1]!.clips = [makeMediaClip("take", 2, 32, 5, { id: "sound", volume })];
    const cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]), quieter = cut.tracks[1]!.clips.map(c => [c.id, { volume: 0.5 }]);
    const next = back(before, give(cut, { left: grey, right: grey, ...Object.fromEntries(quieter) }))!;
    expect(shot(next)).toEqual({ ...shot(before), ...grey });
    expect(next.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c), (c as MediaClip).volume])).toEqual([[5, 35, 0.5]]);
  });

  it.each([["heard", 1], ["muted", 0]])("takes its footage back with the sound of the shot before it that a crossfade has put on a track of its own since, %s", (_, volume) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 30, 0, { id: "shot", volume: 0 }), makeMediaClip("take", 30, 60, 30, { id: "next" })];
    first.tracks[1]!.clips = [makeMediaClip("take", 0, 30, 0, { id: "sound", volume })];
    const back = putBackCut(applyOps(first, [{ op: "rippleDelete", start: 25, end: 30 }]), 25, 5, FPS)!;
    expect(played(back)).toEqual(played(applyOps(first, [])));
  });

  it("comes back as it was from another recording while that still looks so elsewhere on its track, else is left to Scarlet", () => {
    const { before } = shots({ mediaId: "screen" });
    before.tracks[0]!.clips.push(makeMediaClip("screen", 40, 44, 39, { id: "later" }));
    // What the cut took of the take is 3 s here.
    const cut = applyOps(before, [{ op: "rippleDelete", start: 14, end: 20 }]), right = shot(cut, "right") as MediaClip;
    expect(right.sourceIn).toBe(17);
    const own = back(before, give(cut, { left: grey, right: grey }));
    expect(own && shot(own)).toEqual(shot(before));
    expect(back(before, give(cut, { later: grey }))).toBeUndefined();
  });
});

describe("a cut that meets another one, pulled closed by the edge that is its own", () => {
  // 10-13 s of one take, divided at an end of them as what a first cut left out divides it. The other cut takes 2 s beyond.
  const take = (divided: number, look: Partial<MediaClip> = {}) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, divided, 0, { id: "a" }), makeMediaClip("take", divided, 60, divided, { id: "b", ...look })];
    return applyOps(first, []);
  };
  const sides = [["start", 10, 10, { trail: 2 }, [3, 0]], ["end", 13, 8, { lead: 2 }, [0, -3]]] as const;
  it.each(sides)("gives back its footage by its %s where what played it was the same take", (side, divided, other, beside, [start, end]) => {
    const original = take(divided), met = applyOps(applyOps(original, [{ op: "rippleDelete", start: 10, end: 13 }]), [{ op: "rippleDelete", start: other, end: other + 2 }]);
    const back = adjustCut(met, other, 3, start, end, FPS, undefined, { ...beside, original: { timeline: original, start: 10 } });
    const [from, to] = side === "start" ? [13, 15] : [8, 10];
    expect(back?.tracks[0]!.clips.map(c => [c.timelineIn, (c as MediaClip).sourceIn, (c as MediaClip).sourceOut])).toEqual([[0, 0, from], [from, to, 60]]);
  });

  it("gives it back across a piece of that take shorter than a frame", () => {
    const original = take(10), [a, b] = original.tracks[0]!.clips as [MediaClip, MediaClip];
    original.tracks[0]!.clips = [a, { ...b, id: "sliver", sourceOut: 10.01 }, { ...b, timelineIn: 10.01, sourceIn: 10.01 }];
    const met = applyOps(applyOps(original, [{ op: "rippleDelete", start: 10, end: 13 }]), [{ op: "rippleDelete", start: 10, end: 12 }]);
    expect(adjustCut(met, 10, 3, 3, 0, FPS, undefined, { trail: 2, original: { timeline: original, start: 10 } })?.tracks[0]!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 0, sourceOut: 13 });
  });

  it.each(sides)("is left to Scarlet by its %s where that was another shot", (_, divided, other, beside, [start, end]) => {
    const original = take(divided, { opacity: 0.5 }), met = applyOps(applyOps(original, [{ op: "rippleDelete", start: 10, end: 13 }]), [{ op: "rippleDelete", start: other, end: other + 2 }]);
    expect(adjustCut(met, other, 3, start, end, FPS, undefined, { ...beside, original: { timeline: original, start: 10 } })).toBeUndefined();
  });
});

describe("a caption still up when a cut that took its words ends", () => {
  const line = (id: string, timelineIn: number, timelineOut: number, words: Array<[string, number, number]>): CaptionClip =>
    ({ id, kind: "caption", enabled: true, timelineIn, timelineOut, text: words.map(([text]) => text).join(" "), words: words.map(([text, start, end]) => ({ text, start, end })) });
  /** A take with three lines over it. The middle one, "Wait let me", is said at 2.6–3.6 s and up from `from` to `until`. */
  function said({ before = 1.9, from = 2.6, until = 4.2 } = {}) {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 30, 0, { id: "take" })];
    first.tracks.push({ ...makeTrack("caption", "Captions", "captions"), clips: [line("one", 1, before, [["So", 1, 1.2], ["here", 1.2, 1.6]]),
      line("two", from, until, [["Wait", 2.6, 2.9], ["let", 2.9, 3.2], ["me", 3.2, 3.6]]), line("three", 4.3, 5.6, [["The", 4.3, 4.6], ["model", 4.6, 5.1]])] });
    return first;
  }

  it.each<[string, Timeline, number, number]>([
    ["all of its words", said(), 2.3, 3.8],
    ["all of its words, between lines it touches", said({ before: 2.6, until: 4.3 }), 2.3, 3.8],
    ["its last words", said(), 3, 3.8],
    ["its first word, which it was up before", said({ from: 2.1 }), 2.4, 2.9],
  ])("comes back as it was with the footage where the cut took %s", (_, first, start, end) => {
    const back = putBackCut(applyOps(first, [{ op: "rippleDelete", start, end }]), start, end - start, FPS, { timeline: first, start })!;
    expect(rounded(back)).toEqual(rounded(first));
  });

  it("comes back over an empty one an earlier version of Scarlet left of it", () => {
    const first = said(), cut = applyOps(first, [{ op: "rippleDelete", start: 2.3, end: 3.8 }]);
    cut.tracks.at(-1)!.clips.splice(1, 0, { id: "two", kind: "caption", enabled: true, timelineIn: 2.3, timelineOut: 2.7, text: "", words: [] });
    expect(rounded(putBackCut(cut, 2.3, 1.5, FPS, { timeline: first, start: 2.3 })!)).toEqual(rounded(first));
  });

  it("is left to Scarlet where the next line has moved up into the time it stays for", () => {
    const first = said(), cut = applyOps(first, [{ op: "rippleDelete", start: 2.3, end: 3.8 }, { op: "rippleDelete", start: 2.4, end: 2.7 }]);
    expect(putBackCut(cut, 2.3, 1.5, FPS, { timeline: first, start: 2.3 })).toBeUndefined();
  });
});

describe("a cut whose footage more than one shot played, or that reached the video's start or end", () => {
  const cutOut = (timeline: Timeline, [start, end]: readonly [number, number]) => applyOps(timeline, [{ op: "rippleDelete", start, end }]);
  const whole = (now: Timeline, [start, end]: readonly [number, number], before?: Timeline, at = start) => putBackCut(now, at, end - start, FPS, before && { timeline: before, start });
  const give = (timeline: Timeline, looks: Array<[string, Partial<MediaClip>]>) => applyOps(timeline, looks.map(([clipId, patch]) => ({ op: "updateClip", clipId, patch })));
  /** Shots of two recordings, one of them from earlier in its own and one that plays backwards, each with its sound on its own track or on one for it. */
  const shots = (sound = false, more: Partial<MediaClip> = {}) => {
    const first = emptyTimeline("project");
    const clips = [makeMediaClip("take", 0, 10, 0, { id: "a" }), makeMediaClip("screen", 5, 15, 10, { id: "b", ...more }), makeMediaClip("take", 3, 13, 20, { id: "c" }),
      makeMediaClip("take", 40, 50, 30, { id: "d", reverse: true }), makeMediaClip("take", 60, 70, 40, { id: "e" })];
    first.tracks[0]!.clips = clips.map(c => sound ? { ...c, volume: 0 } : c);
    if (sound) first.tracks[1]!.clips = clips.map(c => ({ ...c, id: `${c.id} sound` }));
    return applyOps(first, []);
  };
  const cuts = [[8, 12], [8, 22], [10, 12], [18, 20], [18, 22], [28, 32], [33, 36], [38, 42], [30, 42], [0, 4], [0, 10], [0, 13], [46, 50], [40, 50], [38, 50]] as const;

  it.each(cuts.flatMap(cut => [false, true].map(sound => [...cut, sound] as const)))("gives each of them back what was theirs of %i–%i s, as they look now (sound on a track for it: %s)", (from, to, sound) => {
    const before = shots(sound), now = cutOut(before, [from, to]);
    expect(rounded(whole(now, [from, to], before)!)).toEqual(rounded(before));
    // The two shots at the join each in a look of its own since. A shot divided by the cut plays on in that of its first half,
    // and which of the two one it took whole should have isn't known where they are of its recording.
    const main = (tl: Timeline) => tl.tracks.find(t => t.id === "v1")!.clips, sides = [main(now).find(c => clipEnd(c) === from), main(now).find(c => c.timelineIn === from)];
    const divided = main(before).find(c => c.timelineIn < from && clipEnd(c) > to), there = divided ? applyOps(before, [{ op: "splitClip", clipId: divided.id, at: to, newClipId: sides[1]!.id }]) : before;
    const looks = sides.flatMap((c, i): Array<[string, Partial<MediaClip>]> => c ? [[c.id, { opacity: i ? 0.7 : 0.5 }]] : []);
    const back = whole(give(now, looks), [from, to], before);
    expect(back && rounded(back)).toEqual(from === 30 ? undefined : rounded(give(there, looks)));
  });

  it("goes by the footage alone where nothing says what the cut was made on: only within one shot, whichever way that plays", () => {
    const before = shots();
    expect(cuts.filter(cut => whole(cutOut(before, cut), cut)).map(([from]) => from)).toEqual([33]);
    expect(rounded(whole(cutOut(before, [33, 36]), [33, 36])!)).toEqual(rounded(before));
    // Turned round, held or sped up since, or put beside another shot, it doesn't run on from the one to the other.
    const now = cutOut(before, [33, 36]), [left, right] = [33, 33].map((at, i) => now.tracks.find(t => t.id === "v1")!.clips.find(c => (i ? c.timelineIn : clipEnd(c)) === at)!.id);
    for (const [id, patch] of [[left, { reverse: false }], [right, { reverse: false }], [left, { freezeFrame: true }], [right, { speed: 2 }], [right, { sourceIn: 41, sourceOut: 45 }], [right, { mediaId: "screen" }]] as const) {
      expect([id, patch, whole(give(now, [[id!, patch]]), [33, 36])]).toEqual([id, patch, undefined]);
    }
  });

  it.each([["start", [0, 20], 0], ["end", [20, 48], 20]] as const)("is left to Scarlet where it only came to the video's %s as another cut took all the rest there", (_, rest, at) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 50, 0, { id: "shot" })];
    expect(whole(cutOut(cutOut(first, [20, 22]), rest), [20, 22], applyOps(first, []), at)).toBeUndefined();
  });

  it.each([["in", [0, 4]], ["out", [46, 50]], ["in", [0, 13]], ["out", [38, 50]]].flatMap(([way, cut]) => ["v1", "a1"].map(track => [way, cut, track] as [string, [number, number], string])))("keeps a fade %s the video has got since at %j on %s, unless a shot comes back outside it", (way, cut, track) => {
    const at = way === "in" ? 0 : -1, fades = way === "in" ? { audioFadeIn: 0.5, videoFadeIn: 1 } : { audioFadeOut: 0.5, videoFadeOut: 1 }, end = (tl: Timeline) => tl.tracks.find(t => t.id === track)!.clips.at(at)!.id;
    const before = shots(track === "a1"), now = cutOut(before, cut), one = end(now) === end(before);
    const back = whole(give(now, [[end(now), fades]]), cut, before);
    expect(back && rounded(back)).toEqual(one ? rounded(give(before, [[end(before), fades]])) : undefined);
    // The one it had comes back, where a cut saved as a whole video left it out.
    const had = give(before, [[end(before), fades]]), without = give(cutOut(had, cut), [[end(now), Object.fromEntries(Object.keys(fades).map(f => [f, 0]))]]);
    expect(rounded(whole(without, cut, had)!)).toEqual(rounded(had));
  });

  const dissolve = (duration: number) => ({ transitionIn: { type: "dissolve" as const, duration, direction: "left" as const } });
  const moves = [1, 1.4].map((scale, i) => ({ time: i * 10, transform: { x: 0, y: 0, scale, rotation: 0 }, ease: "linear" as const }));
  it.each<[string, Partial<MediaClip>]>([
    ["", {}], [" after a transition", dissolve(1)], [" that fades in and out", { videoFadeIn: 1, videoFadeOut: 1 }], [" with a slow zoom", { keyframes: moves }],
  ])("is one shot again where it was one picture held%s", (_, more) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "a" }), makeMediaClip("take", 10, 20, 10, { id: "held", freezeFrame: true, ...more }), makeMediaClip("take", 10, 20, 20, { id: "b" })];
    const before = applyOps(first, []);
    for (const cut of [[10.5, 14], [12, 16], [15, 19.5]] as const) {
      const now = cutOut(before, cut), halves = now.tracks[0]!.clips.filter(c => c.kind === "media" && c.freezeFrame).map(c => c.id);
      expect(halves).toHaveLength(2);
      expect(rounded(whole(now, cut, before)!), cut.join()).toEqual(rounded(before));
      // Given a look since, both of them, or one alone, which stays apart.
      const grey = { opacity: 0.5 };
      expect(rounded(whole(give(now, halves.map(id => [id, grey])), cut, before)!), cut.join()).toEqual(rounded(give(before, [["held", grey]])));
      const shows = (tl?: Timeline) => tl!.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, clipEnd(c), c.opacity].map(n => Math.round(n * 1000) / 1000));
      expect(shows(whole(give(now, [[halves[1]!, grey]]), cut, before))).toEqual([[0, 10, 1], [10, cut[0], 1], [cut[0], 20, 0.5], [20, 30, 1]]);
      expect(shows(putBackCut(now, cut[0], cut[1] - cut[0], FPS, { timeline: before, start: cut[0] }, () => true))).toEqual([[0, 10, 1], [10, cut[0], 1], [cut[0], 20, 1], [20, 30, 1]]);
    }
    // Two of them, one after the other, stay two.
    const both = applyOps(before, [{ op: "splitClip", clipId: "held", at: 14, newClipId: "again" }]);
    expect(rounded(whole(cutOut(both, [14, 16]), [14, 16], both)!)).toEqual(rounded(both));
  });

  describe("beside a crossfade over another join, at 16 s", () => {
    const first = emptyTimeline("project");
    first.tracks[1]!.clips = [makeMediaClip("take", 0, 16, 0, { id: "a" }), makeMediaClip("take", 30, 50, 16, { id: "b" })];
    const before = replayJoinFades(applyOps(first, []), [{ at: 16, trackId: "a1" }], 0.4);

    it.each([[5, 15.8], [5, 15.9], [5, 16], [5, 16.1], [5, 16.2], [5, 18], [14, 25], [15.8, 25], [15.9, 25], [16, 25], [16.1, 25], [16.2, 25]] as const)("gives a cut from %d to %d s its footage back with that", (from, to) => {
      expect(before.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[0, 16.2], [15.8, 36]]);
      expect(rounded(whole(cutOut(before, [from, to]), [from, to], before)!)).toEqual(rounded(before));
    });

    it("finds it where the times only add up to a rounding error", () => {
      const first = emptyTimeline("project");
      first.tracks[1]!.clips = [makeMediaClip("take", 170.1, 179.834, 37.985, { id: "a" }), makeMediaClip("take", 210.3, 222.701, 37.985 + (179.834 - 170.1), { id: "b" })];
      const before = replayJoinFades(applyOps(first, []), [{ at: clipEnd(first.tracks[1]!.clips[0]!), trackId: "a1" }], 0.4), cut = [40.2, 47.5358] as const;
      expect(before.tracks[1]!.clips.map(c => c.kind === "media" && Math.max(c.audioFadeIn, c.audioFadeOut))).toEqual([0.4, 0.4]);
      expect(rounded(whole(cutOut(before, cut), cut, before)!)).toEqual(rounded(before));
    });

    it("leaves the straight cut where another shot was put beside it since, and asks where the one there was turned round", () => {
      for (const [cut, id, other] of [[[5, 15.8], "b", { sourceIn: 5, sourceOut: 25 }], [[16.2, 25], "a", { sourceIn: 5, sourceOut: 21 }]] as const) {
        const now = cutOut(before, cut), swapped = give(now, [[id, { mediaId: "screen", ...other }]]);
        expect(rounded(whole(swapped, cut, before)!), id).toEqual(rounded(give({ ...first, parent: null }, [[id, { mediaId: "screen", ...other }]])));
        expect(whole(give(now, [[id, { reverse: true }]]), cut, before), id).toBeUndefined();
      }
    });

    it.each([[5, 15.8, [5.3, 9]], [16.2, 25, [12, 15.9]]] as const)("leaves the straight cut there that a later cut into it made, too: %d–%d s", (from, to, later) => {
      const now = cutOut(cutOut(before, [from, to]), later), at = from < 16 ? from : from - (later[1] - later[0]);
      expect(rounded(whole(now, [from, to], before, at)!)).toEqual(rounded(cutOut(before, from < 16 ? [later[0] + to - from, later[1] + to - from] : later)));
    });

    it.each([["a", 5, 15.8, { audioFadeOut: 0.1 }], ["b", 16.2, 25, { audioFadeIn: 0.1 }]] as const)("keeps a fade that %s was given there since", (_, from, to, fade) => {
      const now = cutOut(before, [from, to]), on = now.tracks[1]!.clips.find(c => "audioFadeOut" in fade ? Math.abs(clipEnd(c) - 5.2) < 1e-6 : c.timelineIn === 16)!;
      const back = whole(give(now, [[on.id, fade]]), [from, to], before)!.tracks[1]!.clips;
      expect(back.map(c => [c.timelineIn, clipEnd(c), c.kind === "media" && c.audioFadeIn, c.kind === "media" && c.audioFadeOut].map(n => Math.round(+n * 1000) / 1000)))
        .toEqual([[0, 16, 0, "audioFadeOut" in fade ? 0.1 : 0], [16, 36, "audioFadeIn" in fade ? 0.1 : 0, 0]]);
    });
  });

  it.each([[8, 12], [8, 10], [10, 12], [12, 14], [18, 22]] as const)("leaves the transition a shot comes in with as it was, beside a cut from %i to %i s", (from, to) => {
    const before = shots(false, dissolve(0.5));
    expect(rounded(whole(cutOut(before, [from, to]), [from, to], before)!)).toEqual(rounded(before));
  });
  it("is left to Scarlet where a transition was put on it, or changed, since", () => {
    // The last is the shot's own again, in the middle of it.
    for (const [had, cut, next] of [[{}, [8, 12], 1], [{}, [18, 22], 1], [dissolve(0.5), [8, 12], 1], [dissolve(0.5), [18, 22], 1], [dissolve(0.5), [12, 14], 0.5]] as const) {
      const before = shots(false, had), now = cutOut(before, cut), after = now.tracks.find(t => t.id === "v1")!.clips.find(c => c.timelineIn === cut[0])!;
      expect([had, cut, whole(give(now, [[after.id, dissolve(next)]]), cut, before)]).toEqual([had, cut, undefined]);
    }
  });

  it.each([false, true])("comes back to a shot that runs up to it again, as another cut that met it was given back since (backwards: %s)", reverse => {
    const take = (id: string, from: number, to: number, at: number) => reverse ? makeMediaClip("take", 60 - to, 60 - from, at, { id, reverse }) : makeMediaClip("take", from, to, at, { id });
    const video = (...clips: MediaClip[]) => { const tl = emptyTimeline("project"); tl.tracks[0]!.clips = clips; return applyOps(tl, []); };
    // Made just after a cut of 20-21 s, which is back in the clip before it, or just before that, back in the one after it.
    const before = video(take("one", 0, 20, 0), take("two", 21, 60, 20)), all = rounded(video(take("one", 0, 60, 0)));
    expect(rounded(whole(video(take("one", 0, 21, 0), take("two", 23, 60, 21)), [20, 22], before, 21)!)).toEqual(all);
    expect(rounded(whole(video(take("one", 0, 18, 0), take("two", 20, 60, 18)), [18, 20], before)!)).toEqual(all);
  });
});

describe("a caption or a backdrop a cut divided", () => {
  const words = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ text: `w${from + i}`, start: from + i, end: from + i + 1 }));
  const line = (id: string, from: number, to: number): CaptionClip => ({ id, kind: "caption", enabled: true, timelineIn: from, timelineOut: to, text: words(from, to).map(w => w.text).join(" "), words: words(from, to) });
  const said = (...clips: CaptionClip[]) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [makeMediaClip("take", 0, 40, 0, { id: "take" })];
    first.tracks.push({ ...makeTrack("caption", "Captions", "captions"), clips });
    first.tracks.unshift({ ...makeTrack("video", "Backdrop", "backdrop"), clips: [{ id: "backdrop", kind: "color", enabled: true, timelineIn: 2, timelineOut: 38, color: "#112233" }] });
    return applyOps(first, []);
  };
  const whole = (now: Timeline, before: Timeline) => putBackCut(now, 10, 4, FPS, { timeline: before, start: 10 }), cutOut = (tl: Timeline, start = 10, end = 14) => applyOps(tl, [{ op: "rippleDelete", start, end }]);
  const captions = (tl: Timeline) => tl.tracks.find(t => t.id === "captions")!.clips;

  it.each<[string, CaptionClip[]]>([
    ["in the middle of one", [line("one", 6, 20)]], ["from one into the next", [line("one", 6, 12), line("two", 12, 20)]],
    ["over both sides and one between", [line("one", 6, 11), line("two", 11, 13), line("three", 13, 20)]], ["right where they start and end", [line("one", 6, 10), line("two", 10, 14), line("three", 14, 20)]],
  ])("is one again where the cut was %s", (_, clips) => {
    const before = said(...clips);
    expect(rounded(whole(cutOut(before), before)!)).toEqual(rounded(before));
  });

  it("goes only as far as it still did where another cut has taken some of either end since", () => {
    const before = said(line("one", 6, 20)), now = cutOut(cutOut(cutOut(before), 12, 18), 5, 8);
    const back = putBackCut(now, 7, 4, FPS, { timeline: before, start: 10 })!;
    expect(rounded(back)).toEqual(rounded(cutOut(cutOut(before, 16, 22), 5, 8)));
  });

  it("runs on over the footage where the cut's save had made it shorter instead of dividing it", () => {
    const before = said(), now = cutOut(before);
    now.tracks[0]!.clips = [{ ...before.tracks[0]!.clips[0]!, timelineOut: 34 } as typeof now.tracks[0]["clips"][number]];
    expect(rounded(whole(now, before)!)).toEqual(rounded(before));
  });

  it.each<[string, CaptionClip[]]>([
    ["both halves of one", [line("one", 6, 20)]], ["what was left of one, beside the line that ends there", [line("two", 6, 10), line("one", 10, 20)]],
    ["what was left of one, beside the line that starts there", [line("one", 6, 14), line("two", 14, 20)]],
  ])("stays without %s that was taken off since", (_, clips) => {
    const off = (tl: Timeline) => applyOps(tl, captions(tl).flatMap(({ id }) => id === "two" ? [] : [{ op: "removeClip" as const, clipId: id }]));
    const before = said(...clips), back = whole(off(cutOut(before)), before);
    expect(back && rounded(back)).toEqual(rounded(off(before)));
  });

  it("is left to Scarlet where a later cut took every word of the others, though not the last of the time they were up", () => {
    const quiet = line("two", 16, 20), before = said(line("one", 11, 13), { ...quiet, timelineOut: 20.5 }), now = cutOut(cutOut(before), 12, 16);
    expect(captions(now)).toEqual([]);
    expect(whole(now, before)).toBeUndefined();
    // With no captions on the video by the editor's own choice, it comes back without.
    const off = { ...cutOut(before), tracks: cutOut(before).tracks.map(t => t.id === "captions" ? { ...t, clips: [] } : t) };
    expect(captions(whole(off, before)!)).toEqual([]);
  });

  it("is left to Scarlet where either half has been changed, moved or taken off since", () => {
    const before = said(line("one", 6, 20)), now = cutOut(before), [left, right] = captions(now);
    expect(captions(now)).toHaveLength(2);
    const changed = (id: string, next?: object) => ({ ...now, tracks: now.tracks.map(t => ({ ...t, clips: t.clips.flatMap(c => c.id !== id ? [c] : next ? [{ ...c, ...next } as typeof c] : []) })) });
    for (const id of [left!.id, right!.id]) for (const next of [{ text: "corrected" }, { style: { fontSize: 80 } }, undefined]) {
      expect([id, next, whole(changed(id, next), before)]).toEqual([id, next, undefined]);
    }
  });
});

describe("a cut with an edge dragged back in, rejected after that", () => {
  const take = (start: number, end: number, extra: Partial<MediaClip> = {}) => makeMediaClip("take", start, end, start, extra);
  /** A take with something from 44.1 to 45.9 s that a cut of 44–46 s takes whole. */
  const over: Record<string, (first: Timeline) => void> = {
    "a look at something else": first => first.tracks.push({ ...makeTrack("video", "B-roll", "v2"), clips: [makeMediaClip("street", 3, 4.8, 44.1, { id: "street", volume: 0 })] }),
    "a line": first => first.tracks.push({ ...makeTrack("caption", "Captions", "captions"),
      clips: [{ id: "line", kind: "caption", enabled: true, timelineIn: 44.1, timelineOut: 45.9, text: "Wait here", words: [{ text: "Wait", start: 44.1, end: 45 }, { text: "here", start: 45, end: 45.9 }] }] }),
    "a shot zoomed in on": first => { first.tracks[0]!.clips = [take(0, 44.1), take(44.1, 45.9, { transform: { x: 0, y: 0, scale: 1.4, rotation: 0 } }), take(45.9, 90)]; },
  };
  const whole = (lay: (first: Timeline) => void) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = [take(0, 90)];
    lay(first);
    return first;
  };

  it.each(Object.keys(over))("asks Scarlet about %s it had taken whole, which isn’t all back in the footage it gave back", what => {
    const first = whole(over[what]!), made = applyOps(first, [{ op: "rippleDelete", start: 44, end: 46 }]);
    expect(rounded(putBackCut(made, 44, 2, FPS, { timeline: first, start: 44, made })!)).toEqual(rounded(first));
    // A video saved whole has new names for everything.
    const renamed = { ...made, tracks: made.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, id: `${c.id} again` })) })) };
    for (const left of [made, renamed]) for (const [start, end] of [[10 / FPS, 0], [0, -10 / FPS]] as const) {
      const dragged = adjustCut(left, 44, 2, start, end, FPS)!, at = 44 + start, length = 2 - start + end, original = { timeline: first, start: at, made: left };
      expect(timelineDuration(dragged)).toBeCloseTo(90 - length);
      expect(putBackCut(dragged, at, length, FPS, original), `${start}, ${end}`).toBeUndefined();
      expect(adjustCut(dragged, at, length, 0, -length, FPS, undefined, { original }), `${start}, ${end}, by its edges`).toBeUndefined();
    }
  });

  it.each(Object.keys(over))("asks Scarlet about %s it had taken whole, over what an edge dragged in since gave back without it", what => {
    const first = whole(over[what]!);
    for (const [start, end, from, to] of [[44, 50, 2, 0], [40, 46, 0, -2]] as const) {
      const made = applyOps(first, [{ op: "rippleDelete", start, end }]), dragged = adjustCut(made, start, end - start, from, to, FPS)!, at = start + from, length = 4;
      expect(timelineDuration(dragged)).toBeCloseTo(86);
      expect(putBackCut(dragged, at, length, FPS, { timeline: first, start: at, made }), `${start}–${end}`).toBeUndefined();
      expect(adjustCut(dragged, at, length, 0, -length, FPS, undefined, { original: { timeline: first, start: at, made } }), `${start}–${end}, by its edges`).toBeUndefined();
    }
  });

  it.each<[string, (first: Timeline) => void]>([
    ["a look at something else", first => first.tracks.push({ ...makeTrack("video", "B-roll", "v2"), clips: [makeMediaClip("street", 3, 6.9, 42, { id: "street", volume: 0 })] })],
    ["a line", first => first.tracks.push({ ...makeTrack("caption", "Captions", "captions"),
      clips: [{ id: "line", kind: "caption", enabled: true, timelineIn: 42, timelineOut: 45.9, text: "Wait here", words: [{ text: "Wait", start: 42, end: 43 }, { text: "here", start: 45, end: 45.9 }] }] })],
    ["a backdrop", first => first.tracks.push({ ...makeTrack("video", "Colour", "v2"), clips: [{ id: "backdrop", kind: "color", enabled: true, timelineIn: 42, timelineOut: 45.9, color: "#112233" }] })],
  ])("asks Scarlet about %s it had cut short, where the rest was over what an edge dragged in since gave back without it", (_, lay) => {
    const first = whole(lay), made = applyOps(first, [{ op: "rippleDelete", start: 44, end: 50 }]), dragged = adjustCut(made, 44, 6, 2, 0, FPS)!;
    const last = first.tracks.at(-1)!, id = last.clips[0]!.id, original = { timeline: first, start: 46, made };
    expect(putBackCut(dragged, 46, 4, FPS, original)).toBeUndefined();
    // Known by what it plays where a video saved whole has a new name for everything.
    const renamed = { ...made, tracks: made.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, id: `${c.id} again` })) })) };
    expect(putBackCut(adjustCut(renamed, 44, 6, 2, 0, FPS)!, 46, 4, FPS, { ...original, made: renamed })).toBeUndefined();
    // Something else is over that footage now, or the same thing was made as long again.
    const on = (...clips: Clip[]) => ({ ...dragged, tracks: dragged.tracks.map(t => t.id === last.id ? { ...t, clips: [...t.clips, ...clips] } : t) }), was = last.clips[0]!;
    const others: Clip[] = was.kind !== "media" ? [{ ...was, id: "new", timelineIn: 44, timelineOut: 46 }] : [makeMediaClip("street", 40, 42, 44, { id: "new", volume: 0 }), makeMediaClip("screen", 5, 7, 44, { id: "new", volume: 0 })];
    for (const other of others) expect(putBackCut(on(other), 46, 4, FPS, original)).toBeUndefined();
    const long = (tl: Timeline) => applyOps(tl, [{ op: "updateClip", clipId: id, patch: was.kind === "media" ? { sourceOut: was.sourceOut } : { timelineOut: 45.9, ...(was.kind === "caption" && { text: was.text, words: was.words }) } }]);
    expect(rounded(putBackCut(long(dragged), 46, 4, FPS, original)!)).toEqual(rounded(long(first)));
    // Taken off since, it isn't wanted any more.
    const without = (timeline: Timeline) => applyOps(timeline, [{ op: "removeClip", clipId: id }]);
    expect(rounded(putBackCut(without(dragged), 46, 4, FPS, original)!)).toEqual(rounded(without(first)));
  });

  it("puts back two pieces of the same shot it had taken whole, over which an edge dragged in since has drawn the shot beside them", () => {
    const zoomed = { transform: { x: 0, y: 0, scale: 1.4, rotation: 0 } };
    for (const [cut, from, to, looks] of [[[44, 50], 1.9, 0, [{}, {}, zoomed]], [[40, 46], 0, -1.9, [zoomed, {}, {}]]] as const) {
      const first = emptyTimeline("project");
      first.tracks[0]!.clips = [take(0, 44.1, { id: "a", ...looks[0] }), take(44.1, 45, { id: "piece", ...looks[1] }), take(45, 45.9, { id: "next", ...looks[1] }), take(45.9, 90, { id: "b", ...looks[2] })];
      const made = applyOps(first, [{ op: "rippleDelete", start: cut[0], end: cut[1] }]), start = cut[0] + from, original = { timeline: first, start, made };
      const dragged = adjustCut(made, cut[0], 6, from, to, FPS)!, back = putBackCut(dragged, start, 4.1, FPS, original);
      const look = (tl: Timeline, t: number) => { const c = tl.tracks[0]!.clips.find(c => c.timelineIn <= t && clipEnd(c) > t)!; return c.kind === "media" && [sourceAt(c, t), c.transform?.scale ?? 1].map(n => Math.round(n * 1000) / 1000); };
      for (let t = 0.5; t < 90; t += 0.7) expect(look(back!, t), `${cut.join("–")} at ${t}`).toEqual(look(first, t));
      // The far end of the shot beside them, moved to a track of its own since, has nothing to do with it.
      const far = from ? 1 : timelineDuration(dragged) - 1, apart = applyOps(dragged, [{ op: "addTrack", track: { ...makeTrack("video", "Up", "up"), clips: [] } }, { op: "splitClip", clipId: from ? "a" : "b", at: far, newClipId: "far" },
        { op: "moveClip", clipId: from ? "a" : "far", trackId: "up", timelineIn: from ? 0 : far }]);
      expect(putBackCut(apart, start, 4.1, FPS, original), cut.join("–")).toBeDefined();
    }
  });

  it("doesn’t ask about what it had taken whole where all that was left on that track was taken off with it since", () => {
    const first = whole(over["a look at something else"]!), track = first.tracks.at(-1)!;
    track.clips.push(makeMediaClip("street", 20, 25, 60, { id: "later", volume: 0 }));
    const made = applyOps(first, [{ op: "rippleDelete", start: 44, end: 50 }]), dragged = applyOps(adjustCut(made, 44, 6, 2, 0, FPS)!, [{ op: "removeTrack", trackId: track.id }]);
    expect(rounded(putBackCut(dragged, 46, 4, FPS, { timeline: first, start: 46, made })!)).toEqual(rounded(applyOps(first, [{ op: "removeTrack", trackId: track.id }])));
  });

  it("puts back what runs on over all of the cut as it was, with an edge dragged in", () => {
    const first = whole(first => first.tracks.push({ ...makeTrack("video", "B-roll", "v2"), clips: [makeMediaClip("street", 3, 15, 42, { id: "street", volume: 0 })] }));
    const made = applyOps(first, [{ op: "rippleDelete", start: 44, end: 50 }]);
    for (const [start, end] of [[2, 0], [0, -2]] as const) {
      const dragged = adjustCut(made, 44, 6, start, end, FPS)!;
      expect(rounded(putBackCut(dragged, 44 + start, 4, FPS, { timeline: first, start: 44 + start, made })!), `${start}, ${end}`).toEqual(rounded(first));
    }
  });

  it.each(Object.keys(over))("doesn’t ask about %s that another cut of that save took, whose edge was dragged in", what => {
    const first = whole(over[what]!);
    // The last plays the footage of the other cut a second time, so that is still in the video.
    const again = { ...first, tracks: first.tracks.map(t => t.id === "v1" ? { ...t, clips: [...t.clips, take(10, 15, { id: "again", timelineIn: 90 })] } : t) };
    for (const [video, start, end] of [[first, 60, 65], [first, 10, 15], [again, 10, 15]] as const) {
      const other = { op: "rippleDelete" as const, start: 44, end: 50 }, cut = { op: "rippleDelete" as const, start, end }, moved = start < 44 ? 5 : 0;
      const made = applyOps(video, start < 44 ? [other, cut] : [cut, other]), at = start < 44 ? start : start - 4;
      const back = putBackCut(adjustCut(made, 44 - moved, 6, 2, 0, FPS)!, at, 5, FPS, { timeline: video, start, made });
      expect(back && rounded(back), `${start}`).toEqual(rounded(adjustCut(applyOps(video, [other]), 44, 6, 2, 0, FPS)!));
    }
  });

  it("puts the footage back without what the cut had left some of and was taken off since", () => {
    const first = whole(over["a look at something else"]!), made = applyOps(first, [{ op: "rippleDelete", start: 45, end: 47 }]);
    const without = (timeline: Timeline) => applyOps(timeline, [{ op: "removeClip", clipId: "street" }]);
    for (const [start, end] of [[0, 0], [10 / FPS, 0], [0, -10 / FPS]] as const) {
      const dragged = start || end ? adjustCut(made, 45, 2, start, end, FPS)! : made, at = 45 + start, length = 2 - start + end;
      expect(rounded(putBackCut(without(dragged), at, length, FPS, { timeline: first, start: at, made })!), `${start}, ${end}`).toEqual(rounded(without(first)));
    }
    // With another look beside it that starts at the join.
    first.tracks.at(-1)!.clips.push(makeMediaClip("street", 20, 22, 45.9, { id: "next", volume: 0 }));
    const both = applyOps(first, [{ op: "rippleDelete", start: 45, end: 47 }]);
    expect(rounded(putBackCut(without(both), 45, 2, FPS, { timeline: first, start: 45, made: both })!)).toEqual(rounded(without(first)));
  });
});

describe("a cut put back where what it ran through was changed since", () => {
  const shot = (id: string, from: number, to: number) => makeMediaClip("talk", from, to, from, { id });
  /** One take, or three shots of it, with another camera in the corner, a song, and a look at something else at 20–24 s. */
  const video = (shots = [shot("talk", 0, 60)]) => {
    const first = emptyTimeline("project");
    first.tracks[0]!.clips = shots;
    first.tracks[1]!.clips = [makeMediaClip("song", 0, 60, 0, { id: "song", volume: 0.2 })];
    first.tracks.push({ ...makeTrack("video", "Corner", "corner"), clips: [makeMediaClip("side", 0, 60, 0, { id: "side", volume: 0 })] },
      { ...makeTrack("video", "B-roll", "over"), clips: [makeMediaClip("street", 100, 104, 20, { id: "street", volume: 0 })] });
    return first;
  };
  type Later = (video: Timeline, at: (time: number) => number) => TimelineOp[];
  /** What plays on a track from one time to another given this, or taken off. */
  const from = (track: string, start: number, end: number, patch?: Record<string, unknown>): Later => (video, at) => video.tracks.find(t => t.id === track)!.clips.flatMap((clip, i): TimelineOp[] => {
    const [a, b] = [Math.max(at(start), clip.timelineIn), Math.min(at(end), clipEnd(clip))];
    if (b - a < 1e-6) return [];
    const [head, tail] = [a > clip.timelineIn + 1e-6, b < clipEnd(clip) - 1e-6], id = head ? `part${i}` : clip.id;
    return [...head ? [{ op: "splitClip" as const, clipId: clip.id, at: a, newClipId: id }] : [], ...tail ? [{ op: "splitClip" as const, clipId: id, at: b, newClipId: `rest${i}` }] : [],
      patch ? { op: "updateClip", clipId: id, patch } : { op: "removeClip", clipId: id }];
  });
  const street = (patch: Record<string, unknown>): Later => () => [{ op: "updateClip", clipId: "street", patch }];
  it.each<[string, Later, MediaClip[]?]>([
    ["another camera was switched in there", from("v1", 20, 28, { mediaId: "wide" })],
    ["another camera was switched in, over two shots it had cut into", from("v1", 20, 28, { mediaId: "wide" }), [shot("one", 0, 24), shot("two", 24, 60)]],
    ["another camera was switched in, over a shot it had taken whole", from("v1", 20, 28, { mediaId: "wide" }), [shot("one", 0, 23.5), makeMediaClip("other", 5, 6, 23.5, { id: "two" }), shot("three", 24.5, 60)]],
    ["the song was taken off there", from("a1", 20, 28)],
    ["the song ends before it", from("a1", 20, 60)],
    ["the camera in the corner was taken off there", from("corner", 22, 30)],
    ["the camera's file was swapped for a better one", from("corner", 0, 60, { mediaId: "graded" })],
    ["the look at something else ends sooner", street({ sourceOut: 102 })],
    ["the look at something else was moved away", () => [{ op: "updateClip", clipId: "street", patch: { sourceOut: 103 } }, { op: "moveClip", clipId: "street", timelineIn: 4 }]],
    ["the look at something else shows other footage", street({ sourceIn: 150, sourceOut: 153 })],
  ])("leaves that as it is now: %s", (_, later, shots) => {
    const first = video(shots), made = applyOps(first, [{ op: "rippleDelete", start: 23, end: 25 }]);
    const now = applyOps(made, later(made, time => time > 23 ? time - 2 : time));
    // As the video without the cut would be. The camera switched in is one shot there, whichever shots it is over.
    expect(rounded(putBackCut(now, 23, 2, FPS, { timeline: first, start: 23, made })!)).toEqual(rounded(applyOps(video(), later(video(), time => time))));
  });

  it.each([["second", 23, 58, [[0, 23, 0]]], ["first", 0, 23, [[25, 60, 25]]]] as const)("leaves the camera in the corner where it ends or starts, with the %s half of it taken off since", (_, start, end, stays) => {
    const first = video(), made = applyOps(first, [{ op: "rippleDelete", start: 23, end: 25 }]);
    const back = putBackCut(applyOps(made, from("corner", start, end)(made, time => time)), 23, 2, FPS, { timeline: first, start: 23, made })!;
    expect(back.tracks.map(t => t.clips.map(c => c.kind === "media" && [c.timelineIn, clipEnd(c), c.sourceIn]))).toEqual([[[0, 60, 0]], [[0, 60, 0]], stays, [[20, 24, 100]]]);
  });

  it.each([["start", 0, 2], ["end", 58, 60]] as const)("is left to Scarlet at the video's %s, where another song plays in place of the one it had there", (_, start, end) => {
    const first = video(), made = applyOps(first, [{ op: "rippleDelete", start, end }]), put = (tl: Timeline) => putBackCut(tl, start, 2, FPS, { timeline: first, start, made });
    expect(put(applyOps(made, from("a1", 0, 58, { mediaId: "other" })(made, time => time)))).toBeUndefined();
    // Taken off, it stays off.
    expect(put(applyOps(made, from("a1", 0, 58)(made, time => time)))!.tracks.map(t => t.clips.map(c => [c.timelineIn, clipEnd(c)]))).toEqual([[[0, 60]], [], [[0, 60]], [[20, 24]]]);
  });

  it("is left to Scarlet where the picture itself was taken off there", () => {
    const first = video(), made = applyOps(first, [{ op: "rippleDelete", start: 23, end: 25 }]);
    expect(putBackCut(applyOps(made, from("v1", 20, 26)(made, time => time)), 23, 2, FPS, { timeline: first, start: 23, made })).toBeUndefined();
  });

  it("is left to Scarlet where what is left of it there plays another way", () => {
    const first = video(), made = applyOps(first, [{ op: "rippleDelete", start: 23, end: 25 }]);
    // Its end at the join is a second sooner in its recording: how it went on from there isn't what it did then.
    for (const [track, patch] of [["over", { opacity: 0.5 }], ["corner", { speed: 2 }]] as const) {
      const now = structuredClone(made), clip = now.tracks.find(t => t.id === track)!.clips[0]!;
      Object.assign(clip, patch, track === "corner" && { sourceIn: 0, sourceOut: 46 });
      expect(putBackCut(now, 23, 2, FPS, { timeline: first, start: 23, made }), track).toBeUndefined();
    }
  });
});

it("puts back a cut made in the save that laid the clip it goes through, where that recording also plays elsewhere", () => {
  const first = emptyTimeline("project");
  first.tracks[0]!.clips = [makeMediaClip("talk", 0, 60, 0, { id: "talk" })];
  const screen = (id: string, from: number, at: number) => makeMediaClip("screen", from, from + 6, at, { id, volume: 0 });
  first.tracks.push({ ...makeTrack("video", "B-roll", "over"), clips: [screen("later", 40, 50)] });
  // Laid in, or moved there from further on. Neither played over the footage in the version the save was made on.
  const laid: TimelineOp[] = [{ op: "addClip", trackId: "over", clip: screen("laid", 10, 20) }, { op: "moveClip", clipId: "later", trackId: "over", timelineIn: 20 }];
  for (const op of laid) {
    const whole = applyOps(first, [op]), cut = applyOps(whole, [{ op: "rippleDelete", start: 23, end: 23.5 }]);
    expect(putBackCut(cut, 23, 0.5, FPS, { timeline: first, start: 23 })?.tracks, op.op).toEqual(whole.tracks);
  }
});

it("knows footage back in the shot beside its own as what played before, where one of the two has its sound on a track for it", () => {
  /** One take in two shots that meet at `join`, the second from `from` in the recording. `faded` gives it a track for its sound. */
  const shots = (join: number, from: number, faded = true, level = 1): Timeline => {
    const tl = emptyTimeline("project"), second = (id: string, volume: number) => makeMediaClip("take", from, 60, join, { id, volume });
    tl.tracks[0]!.clips = [makeMediaClip("take", 0, join, 0, { id: "one" }), second("two", faded ? 0 : level)];
    if (faded) tl.tracks[1]!.clips = [second("voice", level)];
    return tl;
  };
  // 23.5–28.5 s was cut, a crossfade then gave the shot after it a track for its sound, and the cut's end was dragged to 28.9 s.
  const asked = (level: number, back = shots(28.9, 28.9, true, level)) => playsAsBefore(back, shots(23.5, 28.9, true, level), { timeline: shots(23.5, 28.5, true, level), start: 23.5 },
    { timeline: shots(23.5, 28.5, false), start: 23.5 }, 28.5, 0.4, FPS);
  expect(asked(1)).toBe(true);
  // It was quieter there than in the shot it is back in.
  expect(asked(0.4)).toBe(false);
  // Its picture alone is back in its own shot, whose sound still starts after it.
  const silent = shots(28.5, 28.5);
  silent.tracks[1]!.clips = shots(28.9, 28.9).tracks[1]!.clips;
  expect(asked(1, silent)).toBe(false);
  expect(asked(1, shots(28.5, 28.5))).toBe(true);
});

it("knows a shot back that plays its own sound as the one whose sound was on a track of its own, as loud as those beside it have been made since", () => {
  /** Three shots of one take, ten seconds each, with their sound on a track for it, or without the middle one. */
  const shots = (level: number, middle: boolean, own?: number): Timeline => {
    const tl = emptyTimeline("project"), at = middle ? [0, 10, 20] : [0, undefined, 10];
    const clips = (sound: boolean) => at.flatMap((t, i) => t === undefined || (sound && i === 1 && own !== undefined) ? []
      : [makeMediaClip("take", i * 10, i * 10 + 10, t, { id: `${i}${sound ? " sound" : ""}`, volume: sound ? level : i === 1 ? own ?? 0 : 0 })]);
    tl.tracks[0]!.clips = clips(false);
    tl.tracks[1]!.clips = clips(true);
    return tl;
  };
  const before = { timeline: shots(1, true), start: 10 };
  const asked = (own: number) => playsAsBefore(shots(0.5, true, own), shots(0.5, false), before, before, 10, 10, FPS);
  expect(asked(0.5)).toBe(true);
  expect(asked(1)).toBe(false);
});

describe("footage put back into a shot whose sound a J or L cut has put on a track of its own", () => {
  const media = [{ id: "take", name: "take.mov", kind: "video", path: "take.mov", hasAudio: true, duration: 90 }] as MediaAsset[];
  const first = emptyTimeline("project");
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 90, 0)];
  const cut = (timeline: Timeline, start: number, end: number) => applyOps(timeline, [{ op: "rippleDelete", start, end }]);
  const split = (timeline: Timeline, at: number, shift: number) => applyOps(timeline, splitJoinOps(timeline, media, FPS, [{ at, shift }]).ops);
  /** What is seen, or heard: each stretch of the recording as where it starts and ends, and the recording's second at 0:00. */
  const plays = (timeline: Timeline, heard: boolean) => timeline.tracks.filter(t => heard || t.kind === "video").flatMap(t => t.clips as MediaClip[])
    .filter(c => !heard || c.volume > 0).sort((a, b) => a.timelineIn - b.timelineIn).reduce<number[][]>((all, c) => {
      const last = all.at(-1), from = c.sourceIn - c.timelineIn;
      if (last && Math.abs(last[1]! - c.timelineIn) < 1e-6 && Math.abs(last[2]! - from) < 1e-6) last[1] = clipEnd(c);
      else all.push([c.timelineIn, clipEnd(c), from]);
      return all;
    }, []).map(run => run.map(n => Math.round(n * 1e6) / 1e6));
  const both = (timeline?: Timeline) => timeline && { seen: plays(timeline, false), heard: plays(timeline, true) };

  it.each([["leads", -0.3], ["trails", 0.3]])("brings its sound back too when a later cut in it is rejected, where its sound %s", (_name, shift) => {
    const head = split(cut(cut(first, 53.5, 64), 24, 32.5), 24, shift), never = split(cut(first, 24, 32.5), 24, shift);
    expect(both(putBackCut(head, 45, 10.5, FPS, { timeline: first, start: 53.5 }))).toEqual(both(never));
    expect(both(putBackCut(head, 45, 10.5, FPS))).toEqual(both(never));
    // The rest of the shot was zoomed in on since.
    const zoomed = applyOps(head, [{ op: "updateClip", clipId: head.tracks[0]!.clips[2]!.id, patch: { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } } }]);
    expect(both(putBackCut(zoomed, 45, 10.5, FPS, { timeline: first, start: 53.5 }))).toEqual(both(never));
  });

  it("brings it back to each of the two shots a rejected cut took it from", () => {
    // The second shot starts at 28 s with a zoom, and the cut takes the end of the first and the start of the second.
    const zoom = { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } };
    const shots = applyOps(first, [{ op: "splitClip", clipId: first.tracks[0]!.clips[0]!.id, at: 28, newClipId: "zoomed" }, { op: "updateClip", clipId: "zoomed", patch: zoom }]);
    const head = split(cut(cut(shots, 53.5, 64), 24, 32.5), 45, -0.3), never = split(cut(shots, 53.5, 64), 53.5, -0.3);
    expect(both(head)!.heard).toEqual([[0, 24, 0], [24, 44.7, 8.5], [44.7, 71, 19]]);
    expect(both(putBackCut(head, 24, 8.5, FPS, { timeline: cut(shots, 53.5, 64), start: 24 }))).toEqual(both(never));
  });

  /**
   * The recording in two shots that meet at its 28 s, the second as `patch` has it. A J or L cut at the far end of the
   * second, or of the first, has put that one's sound on a track of its own.
   */
  const seam = (shift: number, patch: Partial<MediaClip>, on: "first" | "second" = "second") => {
    const [start, end] = on === "second" ? [53.5, 64] as const : [8, 12] as const;
    return split(cut(applyOps(first, [{ op: "splitClip", clipId: first.tracks[0]!.clips[0]!.id, at: 28, newClipId: "second" }, { op: "updateClip", clipId: "second", patch }]), start, end), start, shift);
  };
  const zoomed = { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } };

  it.each([[-0.3, "plain", {}], [0.3, "plain", {}], [-0.3, "zoomed", zoomed], [0.3, "zoomed", zoomed]] as const)(
    "is each shot’s own again where a rejected cut reached one whose sound had its own track already (sound cut %s s from the picture, second shot %s)", (shift, _look, patch) => {
      const looks = (timeline: Timeline) => Array.from({ length: 40 }, (_, i) => (timeline.tracks[0]!.clips as MediaClip[]).find(c => c.timelineIn <= i + 0.1 && clipEnd(c) > i + 0.1)!.transform?.scale);
      for (const on of ["first", "second"] as const) for (const [from, to] of [[-4, 4.5], [-2, 0], [0, 2]] as const) {
        const then = seam(shift, patch, on), meet = on === "first" ? 24 : 28;
        const back = putBackCut(cut(then, meet + from, meet + to), meet + from, to - from, FPS, { timeline: then, start: meet + from });
        expect(both(back), `${on}, ${from} to ${to}`).toEqual(both(then));
        expect(looks(back!), `${on}, ${from} to ${to}`).toEqual(looks(then));
      }
    });

  it("starts where it did and fades in as it did, however much sooner its picture starts", () => {
    const plain = seam(-0.3, {}), sound = plain.tracks.find(t => t.kind === "audio" && t.clips.length)!.clips[0]! as MediaClip;
    // The second shot is seen from 28 s and heard from 28.5 s, faded in.
    const then = applyOps(plain, [{ op: "updateClip", clipId: sound.id, patch: { timelineIn: 28.5, sourceIn: 28.5, audioFadeIn: 0.4 } }]);
    const back = putBackCut(cut(then, 24, 32.5), 24, 8.5, FPS, { timeline: then, start: 24 });
    expect(both(back)).toEqual(both(then));
    expect(back!.tracks.flatMap(t => t.clips).some(c => c.kind === "media" && Math.abs(c.timelineIn - 28.5) < 1e-6 && c.audioFadeIn === 0.4)).toBe(true);
  });

  it.each([-0.3, 0.3])("goes with its picture as either edge of a cut is dragged outward, with the sound cut %s s from the picture", shift => {
    const cuts = cut(cut(first, 53.5, 64), 24, 32.5);
    const before = split(cuts, 24, shift), after = split(cuts, 45, shift);
    expect(both(adjustCut(before, 45, 10.5, 2, 0, FPS, media))).toEqual(both(split(cut(cut(first, 55.5, 64), 24, 32.5), 24, shift)));
    expect(both(adjustCut(after, 24, 8.5, 0, -2, FPS, media))).toEqual(both(split(cut(cut(first, 53.5, 64), 24, 30.5), 47, shift)));
    // The other edge's shot plays its own sound, and an edge dragged to cut more takes the sound out with the picture.
    expect(both(adjustCut(before, 45, 10.5, -1, -2, FPS, media))).toEqual(both(split(cut(cut(first, 52.5, 62), 24, 32.5), 24, shift)));
    expect(both(adjustCut(after, 24, 8.5, 2, 1, FPS, media))).toEqual(both(split(cut(cut(first, 53.5, 64), 26, 33.5), 46, shift)));
  });
});

it("takes one punch-in off again, wherever its footage is now, and leaves what was set since", () => {
  const { faded } = cutTwice();
  const [a, b, c] = faded.tracks[0]!.clips.map(clip => clip.id);
  const punch = { x: 0, y: 0, scale: 1.1, rotation: 0 };
  const ops = [{ op: "updateClip" as const, clipId: b!, patch: { transform: punch } }, { op: "updateClip" as const, clipId: c!, patch: { transform: punch, opacity: 0.5 } }];
  const punched = applyOps(faded, ops);
  // Since then the second stretch was cut in two, and the editor's later request set the third clip's opacity again.
  const later = applyOps(punched, [{ op: "rippleDelete", start: 20, end: 21 }, { op: "updateClip", clipId: c!, patch: { opacity: 0.8 } }]);
  const both = [{ start: 10, end: 28 }, { start: 28, end: 57 }];
  const looks = (timeline: Timeline) => timeline.tracks[0]!.clips.map(clip => clip.kind === "media" && [clip.transform?.scale, clip.opacity]);
  expect(looks(later)).toEqual([[undefined, 1], [1.1, 1], [1.1, 1], [1.1, 0.8]]);
  // The punch-in on the second stretch (10–28 s as the change saved it) comes off both of its pieces, and only them.
  expect(looks(putBackLooks(later, faded, punched, ops, { start: 10, end: 28 }, both, FPS)!)).toEqual([[undefined, 1], [undefined, 1], [undefined, 1], [1.1, 0.8]]);
  // The third stretch's punch-in comes off; the opacity set since stays.
  expect(looks(putBackLooks(later, faded, punched, ops, { start: 28, end: 57 }, both, FPS)!)).toEqual([[undefined, 1], [1.1, 1], [1.1, 1], [undefined, 0.8]]);
  // Nothing of the change plays in the first stretch, and a change that moved footage isn't only a look.
  expect(putBackLooks(later, faded, punched, ops, { start: 0, end: 10 }, [...both, { start: 0, end: 10 }], FPS)).toBeUndefined();
  expect(putBackLooks(later, faded, punched, [...ops, { op: "rippleDelete", start: 1, end: 2 }], { start: 10, end: 28 }, both, FPS)).toBeUndefined();
  // A change that also set a clip outside the edits it named did more than those edits: Scarlet is asked.
  expect(putBackLooks(later, faded, punched, ops, { start: 10, end: 28 }, [{ start: 10, end: 28 }], FPS)).toBeUndefined();
  expect(a).toBe("picture");
});

describe("rejecting one of two zooms a save made on one shot", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0, { id: "take" })];
  const zooms = [{ start: 10, end: 14 }, { start: 30, end: 35 }];
  const scales = (timeline?: Timeline) => timeline?.tracks[0]!.clips.map(clip => clip.kind === "media" && clip.transform?.scale);
  const rejected = (ops: TimelineOp[], i: number, named = zooms, since: TimelineOp[] = []) => {
    const after = applyOps(before, ops);
    return putBackLooks(applyOps(after, since), before, after, ops, named[i]!, named, FPS);
  };

  it("asks Scarlet where both are keyed on the one clip", () => {
    const keys = [[9, 1], [10, 1.2], [14, 1.2], [15, 1], [29, 1], [30, 1.3], [35, 1.3], [36, 1]].map(([time, scale]) => ({ time, transform: { scale }, ease: "linear" }));
    const both: TimelineOp = { op: "updateClip", clipId: "take", patch: { keyframes: keys } };
    // Taking either off would take the other.
    for (const i of [0, 1]) expect(rejected([both], i)).toBeUndefined();
    // A third, on a shot of its own, still goes back. Its range was given to a tenth of a second and starts a hair early.
    const timeline = structuredClone(before), named = [...zooms, { start: 60, end: 70 }];
    timeline.tracks[0]!.clips.push(makeMediaClip("take", 80, 89.96, 60.04, { id: "next" }));
    timeline.tracks[0]!.clips[0] = makeMediaClip("take", 0, 60.04, 0, { id: "take" });
    const ops: TimelineOp[] = [both, { op: "updateClip", clipId: "next", patch: { transform: { x: 0, y: 0, scale: 1.1, rotation: 0 } } }], after = applyOps(timeline, ops);
    expect(putBackLooks(after, timeline, after, ops, named[2]!, named, FPS)).toEqual({ ...after, tracks: applyOps(timeline, [both]).tracks });
  });

  it("takes one off the piece of the shot it was made on", () => {
    const framed = (clipId: string, scale: number): TimelineOp => ({ op: "updateClip", clipId, patch: { transform: { x: 0, y: 0, scale, rotation: 0 } } });
    const split = (clipId: string, at: number, newClipId?: string): TimelineOp => ({ op: "splitClip", clipId, at, newClipId });
    // The save splits the shot at both ends of each zoom, and frames the piece between.
    const apart = [split("take", 10, "first"), split("first", 14, "between"), framed("first", 1.2), split("between", 30, "second"), split("second", 35, "rest"), framed("second", 1.3)];
    expect(scales(rejected(apart, 0))).toEqual([undefined, undefined, undefined, 1.3, undefined]);
    expect(scales(rejected(apart, 1))).toEqual([undefined, 1.2, undefined, undefined, undefined]);
    // Under a cut made since, through the first of them.
    expect(scales(rejected(apart, 0, zooms, [{ op: "rippleDelete", start: 12, end: 13 }]))).toEqual([undefined, undefined, undefined, undefined, 1.3, undefined]);
    // A look set on the shot before it was split is on the pieces too, and which edit it is of can't be told.
    const graded: TimelineOp = { op: "updateClip", clipId: "take", patch: { opacity: 0.9 } };
    for (const i of [0, 1]) expect(rejected([graded, ...apart], i, [{ start: 0, end: 60 }, ...zooms])).toBeUndefined();
    // Without the new piece's name there is no telling which it is.
    expect(rejected([split("take", 50), ...apart], 0)).toBeUndefined();
  });
});

describe("rejecting an edit whose stretch plays over another edit's", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("take", 0, 28, 0, { id: "ask" }), makeMediaClip("take", 28, 36, 28, { id: "claim" }), makeMediaClip("take", 36, 60, 36, { id: "rest" })];
  before.tracks.push({ id: "bed", kind: "audio", name: "Music", muted: false, hidden: false, clips: [makeMediaClip("song", 0, 60, 0, { id: "song" })] });
  before.tracks.push({ id: "words", kind: "caption", name: "Captions", muted: false, hidden: false, clips: [{ id: "said", kind: "caption", timelineIn: 29, timelineOut: 31, text: "helo", enabled: true }] });
  const set = (clipId: string, patch: Record<string, unknown>): TimelineOp => ({ op: "updateClip", clipId, patch });
  const punch = { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } };
  // One row lowers the music under all of it and punches in on the first shot, the other punches in on the second.
  const named = [{ start: 0, end: 60 }, { start: 28, end: 36 }];
  const reject = (ops: TimelineOp[], i: number, rows = named) => { const after = applyOps(before, ops); return putBackLooks(after, before, after, ops, rows[i]!, rows, FPS); };

  it("takes off what is its own, and nothing of the other's", () => {
    const own = [[set("song", { volume: 0.3 }), set("ask", punch)], [set("claim", punch)]];
    for (const i of [0, 1]) expect(reject(own.flat(), i)?.tracks).toEqual(applyOps(before, own[1 - i]!).tracks);
  });

  it("asks Scarlet where a clip can be part of both", () => {
    const dips = [[29, 0], [29.2, -9], [34, -9], [34.2, 0]].map(([time, db]) => ({ time, db }));
    const graded = ["ask", "claim", "rest"].map(id => set(id, { effects: [{ type: "grade", params: {}, enabled: true }] }));
    for (const i of [0, 1]) {
      // The music dips under the second punch-in. Or that shot is graded too, with the others.
      expect(reject([set("song", { volumeKeyframes: dips }), set("claim", punch)], i)).toBeUndefined();
      expect(reject([...graded, set("claim", punch)], i)).toBeUndefined();
      // The music has one level all through, listed as two edits of parts of it.
      expect(reject([set("song", { volume: 0.3 })], i, [{ start: 0, end: 20 }, { start: 25, end: 60 }])).toBeUndefined();
    }
  });

  it("asks Scarlet where it also changed a caption, which would stay changed", () => {
    expect(reject([set("ask", punch), set("claim", punch), set("said", { text: "hello" })], 1, [{ start: 0, end: 28 }, named[1]!])).toBeUndefined();
  });
});

it("takes a rejected look off a piece of its shot a later edit moved to another track, and leaves a copy laid there as it was made", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "ask" }), makeMediaClip("take", 20, 50, 10, { id: "answer" })];
  const set = (clipId: string, patch: Record<string, unknown>): TimelineOp => ({ op: "updateClip", clipId, patch });
  const zoom = set("ask", { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } }), dim = set("answer", { opacity: 0.4 });
  const after = applyOps(before, [zoom, dim]), named = [{ start: 0, end: 10 }, { start: 10, end: 40 }];
  const small: TimelineOp[] = [{ op: "splitClip", clipId: "answer", at: 20, newClipId: "small" }, { op: "splitClip", clipId: "small", at: 25, newClipId: "rest" },
    { op: "addTrack", track: makeTrack("video", "Above", "above") }, { op: "moveClip", clipId: "small", timelineIn: 20, trackId: "above" }];
  expect(putBackLooks(applyOps(after, small), before, after, [zoom, dim], named[1]!, named, FPS)!.tracks).toEqual(applyOps(before, [zoom, ...small]).tracks);
  // The shot still plays the footage of this one itself.
  const again: TimelineOp[] = [{ op: "addTrack", track: { ...makeTrack("video", "Above", "above"), clips: [makeMediaClip("take", 25, 30, 2, { id: "again", opacity: 0.4 })] } }];
  expect(putBackLooks(applyOps(after, again), before, after, [zoom, dim], named[1]!, named, FPS)!.tracks).toEqual(applyOps(before, [zoom, ...again]).tracks);
});

it("takes a rejected look off the one frame of its shot a later cut left", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "ask" }), makeMediaClip("take", 20, 50, 10, { id: "answer" })];
  const set = (clipId: string, patch: Record<string, unknown>): TimelineOp => ({ op: "updateClip", clipId, patch });
  const zoom = set("answer", { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } }), dim = set("ask", { opacity: 0.4 });
  const after = applyOps(before, [zoom, dim]), named = [{ start: 10, end: 40 }, { start: 0, end: 10 }];
  // The frame is all that is left of the shot's end, of its start, or of its middle.
  for (const cuts of [[[4, 299 / FPS]], [[1 / FPS, 6]], [[5 + 1 / FPS, 9], [3, 5]]]) {
    const cut = (timeline: Timeline) => applyOps(timeline, cuts.map(([start, end]) => ({ op: "rippleDelete", start: start!, end: end! })));
    const back = putBackLooks(cut(after), before, after, [zoom, dim], named[1]!, named, FPS);
    expect(back && played(back), JSON.stringify(cuts)).toEqual(played(cut(applyOps(before, [zoom]))));
  }
});

it("takes a rejected effect off a clip whose effects a later edit added to, and leaves what it added", () => {
  const effect = (type: string, params = {}) => ({ type, params, enabled: true });
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "a", effects: [effect("lut")] }), makeMediaClip("take", 20, 30, 10, { id: "b" }), makeMediaClip("take", 40, 50, 20, { id: "c" })];
  const set = (clipId: string, ...effects: ReturnType<typeof effect>[]): TimelineOp => ({ op: "updateClip", clipId, patch: { effects } });
  const named = [{ start: 0, end: 20 }, { start: 20, end: 30 }];
  /** The effects of the first edit's two clips once it is rejected, where a later edit set the first one's. */
  const back = (made: ReturnType<typeof effect>[], since: ReturnType<typeof effect>[]) => {
    const ops = [set("a", ...made), set("b", effect("voiceCleanup")), set("c", effect("eq"))], after = applyOps(before, ops);
    const [a, b, c] = putBackLooks(applyOps(after, [set("a", ...since)]), before, after, ops, named[0]!, named, FPS)!.tracks[0]!.clips.map(clip => clip.kind === "media" && clip.effects);
    expect([b, c]).toEqual([[], [effect("eq")]]);
    return a;
  };
  const lut = effect("lut"), clean = effect("voiceCleanup"), grade = effect("grade", { warmth: 0.2 });
  expect(back([lut, clean], [lut, clean, grade])).toEqual([lut, grade]);
  expect(back([clean], [clean, grade])).toEqual([lut, grade]);
  const twoOfAKind = [effect("eq", { low: 2 }), effect("compressor"), effect("eq", { high: 1 })];
  expect(back([lut, ...twoOfAKind], [lut, ...twoOfAKind, grade])).toEqual([lut, grade]);
  // What the later edit set again itself stays as it set it.
  expect(back([lut, effect("grade")], [lut, grade])).toEqual([lut, grade]);
  expect(back([lut, clean, effect("grade")], [lut, clean, grade])).toEqual([lut, grade]);
});

describe("rejecting a voice cleanup and a level once later edits moved the shot's sound to a track of its own", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "ask" }), makeMediaClip("take", 20, 50, 10, { id: "answer" })];
  const media = [{ id: "take", name: "take.mov", kind: "video", path: "take.mov", hasAudio: true, duration: 60 }] as MediaAsset[];
  const zoom: TimelineOp = { op: "updateClip", clipId: "ask", patch: { transform: { x: 0, y: 0, scale: 1.2, rotation: 0 } } };
  const clean = (clipId: string): TimelineOp => ({ op: "updateClip", clipId, patch: { effects: [{ type: "voiceCleanup", params: {}, enabled: true }], volume: 0.5,
    volumeKeyframes: [{ time: 0, db: 0, ease: "linear" }, { time: 20, db: -6, ease: "linear" }] } });
  const named = [{ start: 0, end: 10 }, { start: 10, end: 40 }];
  const cut = (start: number, end: number): TimelineOp[] => [{ op: "rippleDelete", start, end }];
  const crossfaded = (timeline: Timeline, start: number, end: number) => crossfadeJoins(applyOps(timeline, cut(start, end)), undefined, rippleJoins(cut(start, end)), 0.04).timeline;
  /** The second shot's sound leads its picture, or the first one's carries on past it. */
  const split = (timeline: Timeline, shift: number) => applyOps(timeline, splitJoinOps(timeline, media, FPS, [{ clipId: "answer", shift }]).ops);
  /** The video once the look on one of the shots is rejected, where the save set `other` besides. */
  const reject = (edit: (timeline: Timeline) => Timeline, i = 1, other: TimelineOp = zoom) => {
    const ops = i ? [other, clean("answer")] : [clean("ask"), other], after = applyOps(before, ops);
    return putBackLooks(edit(after), before, after, ops, named[i]!, named, FPS);
  };
  const same = (timeline: Timeline) => JSON.parse(JSON.stringify(played(timeline), (_key, v) => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v));

  it.each<[string, (timeline: Timeline) => Timeline]>([
    ["a J cut", tl => split(tl, -0.3)],
    ["a crossfaded cut", tl => crossfaded(tl, 20, 22)],
    ["two crossfaded cuts", tl => crossfaded(crossfaded(tl, 20, 22), 30, 32)],
    ["a J cut, then a cut", tl => applyOps(split(tl, -0.3), cut(20, 22))],
    ["an L cut, then two crossfaded cuts", tl => crossfaded(crossfaded(split(tl, 0.3), 20, 22), 30, 32)],
  ])("takes them off all of it after %s", (_name, edit) => {
    const back = reject(edit);
    expect(back && same(back)).toEqual(same(edit(applyOps(before, [zoom]))));
    // A shot the same save set alike keeps its own, on every piece of its sound.
    const both = reject(edit, 1, clean("ask"));
    expect(both && same(both)).toEqual(same(edit(applyOps(before, [clean("ask")]))));
  });

  it("asks Scarlet where it can't tell whose sound a piece is, which would be left with them", () => {
    // The first shot's sound carries on under the second one's picture, and a later cut went through just that.
    expect(reject(tl => applyOps(split(tl, 0.5), cut(9.9, 10.1)), 0)).toBeUndefined();
    // The picture was moved since, to put it in time with the sound.
    const slid = (timeline: Timeline) => applyOps(timeline, pictureSyncOps(timeline, media, "take", 0.2).ops);
    expect(reject(tl => slid(crossfaded(crossfaded(tl, 20, 22), 30, 32)))).toBeUndefined();
    // The sound was on a track of its own all along. It leads its picture since, and only that lead is left where it began.
    const apart: Timeline = { ...before, tracks: [{ ...before.tracks[0]!, clips: before.tracks[0]!.clips.map(c => ({ ...c, volume: 0 }) as MediaClip) },
      { ...before.tracks[1]!, clips: before.tracks[0]!.clips.map(c => ({ ...c, id: `${c.id}-voice` })) }] };
    const ops = [zoom, clean("answer-voice")], after = applyOps(apart, ops);
    expect(putBackLooks(applyOps(split(after, -0.5), cut(10, 30)), apart, after, ops, named[1]!, named, FPS)).toBeUndefined();
  });
});

it("rejects the level on just the selected occurrence of repeated footage", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("cam", 0, 5, 0, { id: "first" }), makeMediaClip("cam", 0, 5, 5, { id: "again" })];
  const ops = ["first", "again"].map(clipId => ({ op: "updateClip" as const, clipId, patch: { volume: 0.5 } }));
  const after = applyOps(before, ops), ranges = [{ start: 0, end: 5 }, { start: 5, end: 10 }];
  const fixed = putBackLooks(after, before, after, ops, ranges[0]!, ranges, FPS)!;
  expect(fixed.tracks[0]!.clips.map(c => c.kind === "media" && c.volume)).toEqual([1, 0.5]);
  const duplicate = applyOps(after, [{ op: "addClip", trackId: "v1", clip: makeMediaClip("cam", 0, 5, 10, { volume: 0.5 }) }]);
  const later = putBackLooks(duplicate, before, after, ops, ranges[0]!, ranges, FPS)!;
  expect(later.tracks[0]!.clips.map(c => c.kind === "media" && c.volume)).toEqual([1, 0.5, 0.5]);
  const split = applyOps(after, [{ op: "splitClip", clipId: "first", at: 2, newClipId: "piece" }]);
  expect(putBackLooks(split, before, after, ops, ranges[0]!, ranges, FPS)).toBeUndefined();
});

it("takes off the marker a to-do left, wherever later edits moved it, and leaves the others", () => {
  const { faded: before } = cutTwice();
  const after = applyOps(before, [{ op: "addMarker", marker: { id: "boats", time: 5, kind: "todo", text: "Add B-roll of the boats" } },
    { op: "addMarker", marker: { id: "harbour", time: 20, kind: "todo", text: "Add B-roll of the harbour" } }]);
  // A later edit moved the marker and added one of its own.
  const head = { ...after, markers: [...after.markers.map(m => m.id === "boats" ? { ...m, time: 7 } : m), { ...after.markers[0]!, id: "later", time: 5 }] };
  expect(putBackMarkers(head, before, after, { start: 4, end: 6 }, FPS)!.markers.map(m => m.id)).toEqual(["harbour", "later"]);
  // No marker of the change's in that stretch, or the marker is already gone.
  expect(putBackMarkers(head, before, after, { start: 10, end: 12 }, FPS)).toBeUndefined();
  expect(putBackMarkers({ ...head, markers: [] }, before, after, { start: 4, end: 6 }, FPS)).toBeUndefined();
});

it("takes off only the rejected ranged to-do when two ranged markers sit back to back", () => {
  const { faded: before } = cutTwice();
  const after = applyOps(before, [
    { op: "addMarker", marker: { id: "sudoku_check", time: 10, end: 22, kind: "todo", text: "Show checking a solved Sudoku grid." } },
    { op: "addMarker", marker: { id: "sudoku_solve", time: 22, end: 38, kind: "todo", text: "Animate brute-forcing a blank Sudoku grid." } },
  ]);
  expect(putBackMarkers(after, before, after, { start: 10, end: 22 }, FPS)!.markers.map(m => m.id)).toEqual(["sudoku_solve"]);
  expect(putBackMarkers(after, before, after, { start: 22, end: 38 }, FPS)!.markers.map(m => m.id)).toEqual(["sudoku_check"]);
});

it("adjusts an applied cut's left and right edges locally, preserves crossfades, and refuses spanned joins", () => {
  const { faded } = cutTwice();
  const bounds = cutAdjustBounds(faded, 10, 2, FPS)!;
  expect(bounds.minStartDelta).toBeLessThan(-9);
  expect(bounds.maxStartDelta).toBeCloseTo(2);
  expect(bounds.minEndDelta).toBeCloseTo(-2);
  expect(bounds.maxEndDelta).toBeGreaterThan(17);

  // Pull left edge right by 0.5 s (restores 0.5 s onto clip before join): duration grows 57 -> 57.5 s, join moves to 10.5 s.
  const restoredLeft = adjustCut(faded, 10, 2, 0.5, 0, FPS)!;
  expect(timelineDuration(restoredLeft)).toBeCloseTo(57.5);
  expect(restoredLeft.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut]))
    .toEqual([[0, 0, 10.5], [10.5, 12, 30], [28.5, 31, 60]]);
  // Sound crossfade is re-centered on the moved join at 10.5 s.
  expect(restoredLeft.tracks[1]!.clips.map(c => [Math.round(c.timelineIn * 1000) / 1000, Math.round(clipEnd(c) * 1000) / 1000]))
    .toEqual([[0, 10.52], [10.48, 28.52], [28.48, 57.5]]);

  // Pull right edge right by 0.4 s (trims 0.4 s more off clip after join): duration shrinks 57 -> 56.6 s, join stays at 10 s.
  const trimmedRight = adjustCut(faded, 10, 2, 0, 0.4, FPS)!;
  expect(timelineDuration(trimmedRight)).toBeCloseTo(56.6);
  expect(trimmedRight.tracks[0]!.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut]))
    .toEqual([[0, 0, 10], [10, 12.4, 30], [27.6, 31, 60]]);

  // Pull edges together (deltaStart = 2): puts back the whole cut cleanly.
  const pulledToZero = adjustCut(faded, 10, 2, 2, 0, FPS)!;
  expect(timelineDuration(pulledToZero)).toBeCloseTo(59);
  expect(pulledToZero.tracks[0]!.clips.length).toBe(2);

  // Spanning clip on another track refuses adjustment safely.
  const music = makeTrack("audio", "Music", "a2");
  music.clips = [makeMediaClip("song", 0, 40, 0)];
  expect(cutAdjustBounds({ ...faded, tracks: [...faded.tracks, music] }, 10, 2, FPS)).toBeUndefined();
  expect(adjustCut({ ...faded, tracks: [...faded.tracks, music] }, 10, 2, 0.5, 0, FPS)).toBeUndefined();
});

it("keeps a sped-up shot's sound in step with its picture when the cut before it moves and only its own sound fades", () => {
  const lead = 0.04;
  // It speeds up a second in, or is already speeding up at the join.
  for (const from of [1, -0.5]) {
    const tl = emptyTimeline("project");
    const ramp = (start: number) => [{ time: start + from, speed: 1, ease: "linear" as const }, { time: start + from + 1, speed: 8, ease: "linear" as const }];
    const shot = makeMediaClip("take", 14, 60, 10, { volume: 0, speedKeyframes: ramp(0) });
    tl.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { volume: 0 }), shot];
    // The shot's sound starts 40 ms before the join, as it does in a crossfade. The sound before it ends on the join.
    tl.tracks[1]!.clips = [makeMediaClip("take", 0, 10, 0, { audioFadeOut: lead }),
      makeMediaClip("take", sourceAt(shot, 10 - lead), 60, 10 - lead, { audioFadeIn: 2 * lead, speedKeyframes: ramp(lead) })];
    const [picture, sound] = adjustCut(tl, 10, 4, 0, -0.2, FPS)!.tracks.map(track => track.clips[1] as MediaClip);
    expect(picture!.sourceIn).toBeLessThan(13.9);
    expect(sound!.audioFadeIn).toBe(2 * lead);
    for (const t of [0, 0.5, 1.2, 1.5, 2, 3, 5]) expect(sourceAt(sound!, picture!.timelineIn + t), `speeding up from ${from} s, ${t} s in`).toBeCloseTo(sourceAt(picture!, picture!.timelineIn + t), 6);
  }
});

it.each([["at a join", false], ["at the end of the video", true]])("runs a sped-up shot's sound on past its picture as far as it did when the cut after it moves, %s", (_, closing) => {
  const over = 0.04;
  // Up to 8x half a second before the cut.
  const speedKeyframes = [{ time: 8.5, speed: 1, ease: "linear" as const }, { time: 9.5, speed: 8, ease: "linear" as const }];
  const shot = makeMediaClip("take", 0, 60, 0, { speedKeyframes }), next = closing ? [] : [makeMediaClip("take", sourceAt(shot, 10) + 4, 60, 10, { audioFadeIn: over })];
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [{ ...shot, volume: 0, sourceOut: sourceAt(shot, 10) }, ...next.map(c => ({ ...c, volume: 0 }))];
  tl.tracks[1]!.clips = [{ ...shot, sourceOut: sourceAt(shot, 10 + over), audioFadeOut: 2 * over }, ...next];
  for (const by of [-0.2, 0.1]) {
    const [picture, sound] = adjustCut(tl, 10, 4, by, 0, FPS)!.tracks.map(track => track.clips[0] as MediaClip);
    expect(clipEnd(picture!)).toBeCloseTo(10 + by, 6);
    expect(clipEnd(sound!) - clipEnd(picture!), `moved ${by} s`).toBeCloseTo(over, 6);
    expect(sound!.audioFadeOut).toBe(2 * over);
  }
});

it("says why an applied cut's edges can't move on the spot", () => {
  const { faded } = cutTwice();
  // A clean join moves, so there is nothing to say.
  expect(cutAdjustLock(faded, 10, 2, FPS)).toBeUndefined();
  // A clip laid across the join is named, the first one found.
  const music = makeTrack("audio", "Music", "a2");
  music.clips = [makeMediaClip("song", 0, 40, 0, { id: "song", label: "Theme" })];
  const across = cutAdjustLock({ ...faded, tracks: [...faded.tracks, music] }, 10, 2, FPS);
  expect(across?.why === "across" && [across.clip.id, across.track.id]).toEqual(["song", "a2"]);
  // Not that much footage missing at the join any more.
  expect(cutAdjustLock(faded, 10, 5, FPS)).toEqual({ why: "footage" });
  // Another recording after the join, or the same one at another speed.
  const swapped = structuredClone(faded);
  swapped.tracks[0]!.clips[1] = { ...swapped.tracks[0]!.clips[1]!, mediaId: "other" } as typeof swapped.tracks[0]["clips"][1];
  expect(cutAdjustLock(swapped, 10, 2, FPS)).toEqual({ why: "recordings" });
  const faster = structuredClone(faded);
  faster.tracks[0]!.clips[1] = { ...faster.tracks[0]!.clips[1]!, speed: 2 } as typeof faster.tracks[0]["clips"][1];
  expect(cutAdjustLock(faster, 10, 2, FPS)).toEqual({ why: "speed" });
});

it("adjusts an opening cut and a closing cut cleanly", () => {
  const open = emptyTimeline("project");
  open.tracks[0]!.clips = [makeMediaClip("take", 2.5, 20, 0, { id: "v" })];
  const openBounds = cutAdjustBounds(open, 0, 2.5, FPS)!;
  expect(openBounds).toMatchObject({ minStartDelta: 0, maxStartDelta: 0, minEndDelta: -2.5 });
  const restoredOpen = adjustCut(open, 0, 2.5, 0, -1, FPS)!;
  expect(timelineDuration(restoredOpen)).toBeCloseTo(18.5);
  expect(restoredOpen.tracks[0]!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 1.5, sourceOut: 20 });

  const close = emptyTimeline("project");
  close.tracks[0]!.clips = [makeMediaClip("take", 0, 18, 0, { id: "v" })];
  const closeBounds = cutAdjustBounds(close, 18, 2, FPS)!;
  expect(closeBounds).toMatchObject({ maxStartDelta: 2, minEndDelta: 0, maxEndDelta: 0 });
  const restoredClose = adjustCut(close, 18, 2, 1, 0, FPS)!;
  expect(timelineDuration(restoredClose)).toBeCloseTo(19);
  expect(restoredClose.tracks[0]!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 0, sourceOut: 19 });
});

describe("the edge of a cut at the start or the end of the video", () => {
  type Shot = [recording: string, from: number, to: number, look?: Partial<MediaClip>];
  const video = (...shots: Shot[]) => {
    const tl = emptyTimeline("project");
    let at = 0;
    tl.tracks[0]!.clips = shots.map(([recording, from, to, look]) => makeMediaClip(recording, from, to, (at += to - from) - (to - from), look));
    return tl;
  };
  const cut = (tl: Timeline, ...cuts: [start: number, end: number][]) => cuts.reduce((now, [start, end]) => applyOps(now, [{ op: "rippleDelete", start, end }]), tl);
  /** How much of the cut `start` to `end` of `original` its edge can give back on `head`, or why it can't be dragged. */
  const gives = (head: Timeline, original: Timeline, [start, end]: [number, number], since = {}) => {
    const at = start ? timelineDuration(head) : 0, context = { original: { timeline: original, start }, ...since }, bounds = cutAdjustBounds(head, at, end - start, FPS, undefined, context);
    const back = (by: number) => adjustCut(head, at, end - start, start ? by : 0, start ? 0 : -by, FPS, undefined, context);
    if (!bounds) {
      expect([back(1), back(end - start)]).toEqual([undefined, undefined]);
      return cutAdjustLock(head, at, end - start, FPS, undefined, context)?.why;
    }
    const most = Math.abs(start ? bounds.maxStartDelta : bounds.minEndDelta);
    expect(back(most + 1)).toBeUndefined();
    return Math.round(most * 1e6) / 1e6;
  };

  it("gives back no other footage where another cut took more there since", () => {
    const talk = video(["camera", 10, 40]);
    expect(gives(cut(talk, [0, 4], [0, 1]), talk, [0, 4])).toBe("footage");
    expect(gives(cut(talk, [26, 30], [25, 26]), talk, [26, 30])).toBe("footage");
    // The later cut's own edge can: it was made on the video the first one left.
    expect(gives(cut(talk, [0, 4], [0, 1]), cut(talk, [0, 4]), [0, 1])).toBe(1);
    expect(gives(cut(talk, [26, 30], [25, 26]), cut(talk, [26, 30]), [25, 26])).toBe(1);
    // Known to have met it there, neither has anywhere to go.
    expect(gives(cut(talk, [0, 4], [0, 1]), talk, [0, 4], { trail: 1 })).toBe(0);
    expect(gives(cut(talk, [26, 30], [25, 26]), talk, [26, 30], { lead: 1 })).toBe(0);
  });

  it("doesn't run another recording on into it where the shot it was cut from has gone since", () => {
    const before = video(["camera", 10, 20], ["street", 5, 25]), after = video(["street", 5, 25], ["camera", 10, 20]);
    expect(gives(cut(before, [0, 4], [0, 6]), before, [0, 4])).toBe("footage");
    expect(gives(cut(after, [26, 30], [20, 26]), after, [26, 30])).toBe("footage");
  });

  it("goes as far as the shot beside it played there", () => {
    const before = video(["camera", 10, 20], ["street", 5, 25]), after = video(["street", 5, 25], ["camera", 10, 20]);
    expect([gives(cut(before, [0, 10]), before, [0, 10]), gives(cut(before, [0, 12]), before, [0, 12])]).toEqual([0, 2]);
    expect([gives(cut(after, [20, 30]), after, [20, 30]), gives(cut(after, [18, 30]), after, [18, 30])]).toEqual([0, 2]);
    // Through shots of one take, each framed its own way.
    const framed = video(["camera", 10, 12], ["camera", 12, 13, { opacity: 0.5 }], ["camera", 13, 40]);
    expect(gives(cut(framed, [0, 4]), framed, [0, 4])).toBe(4);
    expect(gives(cut(framed, [0.5, 30]), framed, [0.5, 30])).toBe(29.5);
  });

  it("still goes all the way where its shot was given a look or a speed, or its picture was moved to sit with its sound, since", () => {
    const talk = video(["camera", 10, 40]);
    talk.tracks[1]!.clips = [makeMediaClip("camera", 10, 40, 0)];
    const since = (range: [number, number], patch: (clip: MediaClip) => Partial<MediaClip>) => {
      const head = cut(talk, range);
      head.tracks[0]!.clips = head.tracks[0]!.clips.map(clip => ({ ...clip, ...patch(clip as MediaClip) } as MediaClip));
      return gives(head, talk, range);
    };
    for (const patch of [() => ({ opacity: 0.5 }), () => ({ speed: 0.5 }), (c: MediaClip) => ({ sourceIn: c.sourceIn + 0.2, sourceOut: c.sourceOut + 0.2 })]) {
      expect(since([0, 4], patch)).toBe(4);
    }
    expect(since([26, 30], () => ({ opacity: 0.5 }))).toBe(4);
    expect(since([26, 30], c => ({ sourceIn: c.sourceIn + 0.2, sourceOut: c.sourceOut + 0.2 }))).toBe(4);
  });
});

it("adjusts and puts back cuts whose audio crossfades drifted sub-millisecond or were cleaned asymmetrically", () => {
  const rate = 29.970037204161414;
  const twoFrames = 2 / rate;
  const oneFrame = 1 / rate;
  // Sub-millisecond rounded crossfade (e.g. 0.57 ms shorter overlap than audioFadeOut/audioFadeIn, as after frame-snapping).
  const drifted = emptyTimeline("project");
  drifted.tracks[0]!.clips = [
    makeMediaClip("take", 0, 10, 0, { id: "v_l", volume: 0 }),
    makeMediaClip("take", 26, 40, 10, { id: "v_r", volume: 0 }),
  ];
  drifted.tracks[1]!.clips = [
    makeMediaClip("take", 0, 10 + oneFrame - 0.00057, 0, { id: "a_l", audioFadeOut: twoFrames }),
    makeMediaClip("take", 26 - oneFrame, 40, 10 - oneFrame, { id: "a_r", audioFadeIn: twoFrames }),
  ];
  const bounds = cutAdjustBounds(drifted, 10, 16, rate)!;
  expect(bounds.maxStartDelta).toBeCloseTo(16, 4);
  expect(bounds.minEndDelta).toBeCloseTo(-16, 4);
  const moved = adjustCut(drifted, 10, 16, 0, -1, rate)!;
  expect(timelineDuration(moved)).toBeCloseTo(25, 2);
  // Crossfade is replayed cleanly on the audio track, and a second consecutive drag succeeds too.
  const [aLeft, aRight] = moved.tracks[1]!.clips;
  expect(aLeft!.kind === "media" && aLeft.audioFadeOut).toBeGreaterThan(0.05);
  expect(aRight!.kind === "media" && aRight.audioFadeIn).toBeGreaterThan(0.05);
  expect(cutAdjustBounds(moved, 10, 15, rate)).toBeDefined();
  expect(putBackCut(drifted, 10, 16, rate)).toBeDefined();

  // Asymmetric cleaned audio join: left ends right at join with a 1-frame fade out; right still leads 1 frame early with a 2-frame fade in.
  const asym = emptyTimeline("project");
  asym.tracks[0]!.clips = [
    makeMediaClip("take", 0, 10, 0, { id: "v_l", volume: 0 }),
    makeMediaClip("take", 14, 24, 10, { id: "v_r", volume: 0 }),
  ];
  asym.tracks[1]!.clips = [
    makeMediaClip("take", 0, 10, 0, { id: "a_l", audioFadeOut: oneFrame }),
    makeMediaClip("take", 14 - oneFrame, 24, 10 - oneFrame, { id: "a_r", audioFadeIn: twoFrames }),
  ];
  expect(cutAdjustBounds(asym, 10, 4, rate)).toBeDefined();
  const movedAsym = adjustCut(asym, 10, 4, 0.5, 0, rate)!;
  expect(timelineDuration(movedAsym)).toBeCloseTo(20.5, 2);
  const [al2, ar2] = movedAsym.tracks[1]!.clips;
  expect(al2!.kind === "media" && [clipEnd(al2), al2.audioFadeOut]).toEqual([expect.closeTo(10.5, 3), expect.closeTo(oneFrame, 3)]);
  expect(ar2!.kind === "media" && [ar2.timelineIn, ar2.audioFadeIn]).toEqual([expect.closeTo(10.5 - oneFrame, 3), expect.closeTo(twoFrames, 3)]);
  expect(cutAdjustBounds(movedAsym, 10.5, 3.5, rate)).toBeDefined();
  expect(putBackCut(asym, 10, 4, rate)).toBeDefined();
});

it("adjusts synced multi-track opening cuts and closing cuts with an audio fade-out tail", () => {
  // Opening cut: camera track has full 10 s pre-roll while synced screen recording started 1.5 s later (8.5 s pre-roll).
  const open = emptyTimeline("project");
  const cam = makeTrack("video", "Camera", "v2");
  open.tracks[0]!.clips = [makeMediaClip("screen", 8.5, 30, 0, { id: "s0", volume: 0 })];
  cam.clips = [makeMediaClip("cam", 10, 31.5, 0, { id: "c0", volume: 0 })];
  open.tracks[1]!.clips = [makeMediaClip("cam", 10, 31.5, 0, { id: "a0" })];
  open.tracks.push(cam);
  const openBounds = cutAdjustBounds(open, 0, 10, FPS)!;
  expect(openBounds.minEndDelta).toBeCloseTo(-8.5, 4);
  expect(openBounds.maxEndDelta).toBeGreaterThan(20);
  const movedOpen = adjustCut(open, 0, 10, 0, -2, FPS)!;
  expect(timelineDuration(movedOpen)).toBeCloseTo(23.5, 4);
  expect(movedOpen.tracks[0]!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 6.5 });
  expect(movedOpen.tracks[2]!.clips[0]).toMatchObject({ timelineIn: 0, sourceIn: 8 });

  // Closing cut: video ends at 18 s while dialogue track carries a 1-frame fade-out tail to 18 + 1/30 s.
  const close = emptyTimeline("project");
  const tail = 1 / FPS;
  close.tracks[0]!.clips = [makeMediaClip("take", 0, 18, 0, { id: "v", volume: 0 })];
  close.tracks[1]!.clips = [makeMediaClip("take", 0, 18 + tail, 0, { id: "a", audioFadeOut: 2 / FPS })];
  const closeBounds = cutAdjustBounds(close, 18, 5, FPS)!;
  expect(closeBounds.maxStartDelta).toBeCloseTo(5, 4);
  const movedClose = adjustCut(close, 18, 5, 1, 0, FPS)!;
  expect(movedClose.tracks[0]!.clips[0]).toMatchObject({ sourceOut: 19 });
  expect(clipEnd(movedClose.tracks[1]!.clips[0]!)).toBeCloseTo(19 + tail, 4);
  expect(movedClose.tracks[1]!.clips[0]!.kind === "media" && movedClose.tracks[1]!.clips[0]!.audioFadeOut).toBeCloseTo(2 / FPS, 4);
});

/** One take cut at 10–12 s, with captions and B-roll laid over it either side of the join at 10 s. */
function cutWithOverlays() {
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "v_l", volume: 0 }), makeMediaClip("take", 12, 30, 10, { id: "v_r", volume: 0 })];
  tl.tracks[1]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "a_l" }), makeMediaClip("take", 12, 30, 10, { id: "a_r" })];
  const caption = (id: string, timelineIn: number, timelineOut: number, words?: [string, number, number][]) => ({
    id, kind: "caption" as const, timelineIn, timelineOut, text: words?.map(w => w[0]).join(" ") ?? id, enabled: true,
    ...(words && { words: words.map(([text, start, end]) => ({ text, start, end })) }),
  });
  const captions = makeTrack("caption", "Captions", "c1");
  captions.clips = [
    caption("one", 7, 8),
    caption("two", 8.5, 9.4, [["two", 8.5, 8.9], ["more", 9.1, 9.4]]),
    caption("three", 9.5, 9.9),
    caption("four", 10.1, 10.45),
    caption("five", 10.5, 11.5, [["five", 10.5, 10.8], ["alive", 11.1, 11.5]]),
    caption("six", 13, 14),
  ];
  const broll = makeTrack("video", "B-roll", "v2");
  broll.clips = [makeMediaClip("b", 0, 1.4, 8.2, { id: "b_before", volume: 0 }), makeMediaClip("b", 5, 6.6, 10.4, { id: "b_after", volume: 0 })];
  tl.tracks.push(broll, captions);
  return tl;
}
const spans = (timeline: Timeline, trackId: string) => timeline.tracks.find(t => t.id === trackId)!.clips
  .map(c => [c.id, ...[c.timelineIn, clipEnd(c)].map(t => Math.round(t * 1e6) / 1e6)]);
/** No two clips of one track play at once. */
const overlaps = (timeline: Timeline) => timeline.tracks.flatMap(t => t.clips.flatMap((c, i) =>
  t.clips.slice(i + 1).filter(d => d.timelineIn < clipEnd(c) - 1e-6 && clipEnd(d) > c.timelineIn + 1e-6).map(d => [c.id, d.id])));

it("takes what plays over the newly cut footage out with it when a cut's start is dragged to cut more", () => {
  // The cut's start goes 1 s earlier: 9–10 s of the video is cut too, and everything after moves up 1 s.
  const moved = adjustCut(cutWithOverlays(), 10, 2, -1, 0, FPS)!;
  expect(spans(moved, "v1")).toEqual([["v_l", 0, 9], ["v_r", 9, 27]]);
  expect(overlaps(moved)).toEqual([]);
  // A caption that ran into the cut stretch ends where it starts, one wholly inside it goes, and the rest move up.
  expect(spans(moved, "c1")).toEqual([["one", 7, 8], ["two", 8.5, 9], ["four", 9.1, 9.45], ["five", 9.5, 10.5], ["six", 12, 13]]);
  const two = moved.tracks.find(t => t.id === "c1")!.clips[1]!;
  expect(two.kind === "caption" && [two.text, two.words]).toEqual(["two", [{ text: "two", start: 8.5, end: 8.9 }]]);
  // B-roll that ran into it is cut where it starts, on the footage it was showing.
  expect(moved.tracks.find(t => t.id === "v2")!.clips.map(c => c.kind === "media" && [c.id, c.timelineIn, c.sourceIn, c.sourceOut].map(v => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)))
    .toEqual([["b_before", 8.2, 0, 0.8], ["b_after", 9.4, 5, 6.6]]);
  expect(timelineDuration(moved)).toBeCloseTo(27);
});

it("takes what plays over the newly cut footage out with it when a cut's end is dragged to cut more", () => {
  // The cut's end goes 1 s later: 10–11 s of the video is cut too, and everything after moves up 1 s.
  const moved = adjustCut(cutWithOverlays(), 10, 2, 0, 1, FPS)!;
  expect(spans(moved, "v1")).toEqual([["v_l", 0, 10], ["v_r", 10, 27]]);
  expect(overlaps(moved)).toEqual([]);
  // A caption wholly inside the cut stretch goes, one that ran out of it starts at the join, and the rest move up.
  expect(spans(moved, "c1")).toEqual([["one", 7, 8], ["two", 8.5, 9.4], ["three", 9.5, 9.9], ["five", 10, 10.5], ["six", 12, 13]]);
  const five = moved.tracks.find(t => t.id === "c1")!.clips[3]!;
  expect(five.kind === "caption" && [five.text, five.words?.map(w => [w.text, Math.round(w.start * 1e6) / 1e6, Math.round(w.end * 1e6) / 1e6])]).toEqual(["alive", [["alive", 10.1, 10.5]]]);
  expect(moved.tracks.find(t => t.id === "v2")!.clips.map(c => c.kind === "media" && [c.id, c.timelineIn, c.sourceIn, c.sourceOut].map(v => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)))
    .toEqual([["b_before", 8.2, 0, 1.4], ["b_after", 10, 5.6, 6.6]]);
  expect(timelineDuration(moved)).toBeCloseTo(27);
});

it("cuts more at both edges at once, and at the opening of the video", () => {
  const both = adjustCut(cutWithOverlays(), 10, 2, -1, 1, FPS)!;
  expect(overlaps(both)).toEqual([]);
  expect(spans(both, "c1")).toEqual([["one", 7, 8], ["two", 8.5, 9], ["five", 9, 9.5], ["six", 11, 12]]);
  expect(spans(both, "v2")).toEqual([["b_before", 8.2, 9], ["b_after", 9, 10]]);

  // An opening cut of 2 s, dragged to cut 1 s more: the caption over that second goes, the next starts at 0:00.
  const open = emptyTimeline("project");
  open.tracks[0]!.clips = [makeMediaClip("take", 2, 20, 0, { id: "v" })];
  const captions = makeTrack("caption", "Captions", "c1");
  captions.clips = [
    { id: "gone", kind: "caption", timelineIn: 0.2, timelineOut: 0.9, text: "gone", enabled: true },
    { id: "cut", kind: "caption", timelineIn: 0.95, timelineOut: 1.5, text: "cut", enabled: true },
    { id: "kept", kind: "caption", timelineIn: 3, timelineOut: 4, text: "kept", enabled: true },
  ];
  open.tracks.push(captions);
  const opened = adjustCut(open, 0, 2, 0, 1, FPS)!;
  expect(spans(opened, "v1")).toEqual([["v", 0, 17]]);
  expect(spans(opened, "c1")).toEqual([["cut", 0, 0.5], ["kept", 2, 3]]);
});

it("leaves what plays over the video as it was, moved along, when a cut's edge is dragged to cut less", () => {
  const tl = cutWithOverlays();
  // 0.5 s put back on the clip before the join: nothing before it moves, everything after it moves 0.5 s later.
  const left = adjustCut(tl, 10, 2, 0.5, 0, FPS)!;
  expect(spans(left, "c1")).toEqual([["one", 7, 8], ["two", 8.5, 9.4], ["three", 9.5, 9.9], ["four", 10.6, 10.95], ["five", 11, 12], ["six", 13.5, 14.5]]);
  expect(spans(left, "v2")).toEqual([["b_before", 8.2, 9.6], ["b_after", 10.9, 12.5]]);
  // 0.5 s put back on the clip after it: the same.
  const right = adjustCut(tl, 10, 2, 0, -0.5, FPS)!;
  expect(spans(right, "c1")).toEqual(spans(left, "c1"));
  expect(spans(right, "v2")).toEqual(spans(left, "v2"));
});

it("straightens centered and asymmetric audio join fades without altering real J/L-cut overhangs or mutating the input", () => {
  const rate = 29.97003720654572;
  const oneFrame = 1 / rate;
  const twoFrames = 2 / rate;
  const tl = emptyTimeline("project");
  tl.tracks[0]!.clips = [
    makeMediaClip("take", 0, 10, 0, { id: "v0", volume: 0 }),
    makeMediaClip("take", 20, 30, 10, { id: "v1", volume: 0 }),
    makeMediaClip("take", 34, 44, 20, { id: "v2", volume: 0 }),
    makeMediaClip("take", 50, 60, 30, { id: "v3", volume: 0 }),
  ];
  tl.tracks[1]!.clips = [
    // Join at 10: standard 2-frame centered audio crossfade.
    makeMediaClip("take", 0, 10 + oneFrame, 0, { id: "a0", audioFadeOut: twoFrames }),
    // Join at 20: asymmetric audio fade overlap (left ends at 20 with 1-frame fade out; right leads 1 frame early with 2-frame fade in).
    makeMediaClip("take", 20 - oneFrame, 30, 10 - oneFrame, { id: "a1", audioFadeIn: twoFrames, audioFadeOut: oneFrame }),
    // Join at 30: intentional 0.5 s L-cut overhang with no fade covering it — must stay untouched.
    makeMediaClip("take", 34 - oneFrame, 44.5, 20 - oneFrame, { id: "a2", audioFadeIn: twoFrames }),
    makeMediaClip("take", 50, 60, 30, { id: "a3" }),
  ];

  const beforeSnapshot = JSON.stringify(tl);
  const straight = straightenJoinFades(tl, rate);
  expect(JSON.stringify(tl)).toBe(beforeSnapshot);

  const audio = straight[1]!.clips;
  const a0 = audio[0]!, a1 = audio[1]!, a2 = audio[2]!, a3 = audio[3]!;
  expect(a0.kind === "media" && [clipEnd(a0), a0.sourceOut]).toEqual([expect.closeTo(10, 5), expect.closeTo(10, 5)]);
  expect(a1.kind === "media" && [a1.timelineIn, a1.sourceIn, clipEnd(a1), a1.sourceOut]).toEqual([
    expect.closeTo(10, 5), expect.closeTo(20, 5), expect.closeTo(20, 5), expect.closeTo(30, 5),
  ]);
  expect(a2.kind === "media" && [a2.timelineIn, a2.sourceIn, clipEnd(a2), a2.sourceOut]).toEqual([
    expect.closeTo(20, 5), expect.closeTo(34, 5), expect.closeTo(30.5, 5), expect.closeTo(44.5, 5),
  ]);
  expect(a3.kind === "media" && [a3.timelineIn, a3.sourceIn]).toEqual([expect.closeTo(30, 5), expect.closeTo(50, 5)]);
});

/** One 60 s take cut at 10–12 s and at 13–20 s, leaving a second of footage between the joins, each with a crossfade. */
function cutsASecondApart() {
  const first = emptyTimeline("project");
  first.tracks[0]!.clips = [makeMediaClip("take", 0, 60, 0, { id: "picture", volume: 0 })];
  first.tracks[1]!.clips = [makeMediaClip("take", 0, 60, 0, { id: "sound" })];
  const cut = applyOps(first, [{ op: "rippleDelete", start: 13, end: 20 }, { op: "rippleDelete", start: 10, end: 12 }]);
  return replayJoinFades(cut, [{ at: 10, trackId: "a1" }, { at: 11, trackId: "a1" }], 0.04);
}
const rounded = (timeline: Timeline) => JSON.parse(JSON.stringify(played(timeline), (_k, v) => typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v));
const pieces = (timeline: Timeline) => timeline.tracks.map(t => t.clips.map(c => c.kind === "media" && [c.timelineIn, c.sourceIn, c.sourceOut].map(v => Math.round(v * 1e3) / 1e3)));

it("connects a cut to the one before it when its start is dragged onto that cut, the second between them going too", () => {
  const faded = cutsASecondApart();
  // The second's start can go back a little under a second while a clip is left there (a frame, and the length the
  // sound's fade needs), and back to the first cut's join at 10 s, where the two meet.
  const bounds = cutAdjustBounds(faded, 11, 7, FPS)!;
  expect(bounds.connectStart!.delta).toBeCloseTo(-1);
  expect(bounds.connectStart!.short).toBeCloseTo(-(1.02 - 0.04 - 1 / FPS));
  expect(bounds.minStartDelta).toBeCloseTo(-1);
  const met = adjustCut(faded, 11, 7, -1, 0, FPS)!;
  expect(timelineDuration(met)).toBeCloseTo(50);
  expect(pieces(met)[0]).toEqual([[0, 0, 10], [10, 20, 60]]);
  // One join, crossfaded as both were.
  expect(met.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)].map(t => Math.round(t * 1e3) / 1e3))).toEqual([[0, 10.02], [9.98, 50]]);
  // Dragged short of it, where too little would be left for a clip, it connects all the same; past it, it doesn't move.
  // Where a clip can be left, it is, however short.
  expect(pieces(adjustCut(faded, 11, 7, -0.94, 0, FPS)!)[0]).toEqual([[0, 0, 10], [10, 12, 12.06], [10.06, 20, 60]]);
  expect(rounded(adjustCut(faded, 11, 7, -0.95, 0, FPS)!)).toEqual(rounded(met));
  expect(adjustCut(faded, 11, 7, -1.2, 0, FPS)).toBeUndefined();
  // The first cut's end dragged onto the second's join meets it the same way.
  expect(cutAdjustBounds(faded, 10, 2, FPS)!.connectEnd!.delta).toBeCloseTo(1);
  expect(rounded(adjustCut(faded, 10, 2, 0, 1, FPS)!)).toEqual(rounded(met));
});

it("moves the free edge of two cuts that meet, and keeps the edge they share where it is", () => {
  const met = adjustCut(cutsASecondApart(), 11, 7, -1, 0, FPS)!;
  // Their join is missing both cuts' footage, so neither alone matches it any more.
  expect(cutAdjustBounds(met, 10, 8, FPS)).toBeUndefined();
  // The second (now 12–20 s of the take) with the first's 2 s before it: its end moves, its start is the first's.
  const second = cutAdjustBounds(met, 10, 8, FPS, undefined, { lead: 2 })!;
  expect([second.minStartDelta, second.maxStartDelta, second.minEndDelta]).toEqual([0, 0, -8]);
  expect(second.connectStart).toBeUndefined();
  expect(pieces(adjustCut(met, 10, 8, 0, -1, FPS, undefined, { lead: 2 })!)[0]).toEqual([[0, 0, 10], [10, 19, 60]]);
  // Pulled to nothing it goes, and the first cut is left as it was, crossfade and all.
  const alone = adjustCut(met, 10, 8, 0, -8, FPS, undefined, { lead: 2 })!;
  expect(pieces(alone)[0]).toEqual([[0, 0, 10], [10, 12, 60]]);
  expect(alone.tracks[1]!.clips.map(c => [c.timelineIn, clipEnd(c)].map(t => Math.round(t * 1e3) / 1e3))).toEqual([[0, 10.02], [9.98, 58]]);
  // The first, with the second's 8 s after it: its start moves, its end is the second's.
  const first = cutAdjustBounds(met, 10, 2, FPS, undefined, { trail: 8 })!;
  expect([first.minEndDelta, first.maxEndDelta, first.maxStartDelta]).toEqual([0, 0, 2]);
  expect(first.minStartDelta).toBeLessThan(-9);
  expect(pieces(adjustCut(met, 10, 2, 0.5, 0, FPS, undefined, { trail: 8 })!)[0]).toEqual([[0, 0, 10.5], [10.5, 20, 60]]);
});

it("doesn't connect a cut to footage that runs to the video's start, or across another recording", () => {
  // The only cut: dragged back, its start stops a frame short of 0:00.
  const one = emptyTimeline("project");
  one.tracks[0]!.clips = [makeMediaClip("take", 0, 10, 0, { id: "l", volume: 0 }), makeMediaClip("take", 12, 30, 10, { id: "r", volume: 0 })];
  expect(cutAdjustBounds(one, 10, 2, FPS)!.connectStart).toBeUndefined();
  // Before the footage is another recording: that isn't a cut to meet.
  const other = emptyTimeline("project");
  other.tracks[0]!.clips = [makeMediaClip("intro", 0, 5, 0, { id: "i", volume: 0 }), makeMediaClip("take", 3, 10, 5, { id: "l", volume: 0 }),
    makeMediaClip("take", 12, 30, 12, { id: "r", volume: 0 })];
  expect(cutAdjustBounds(other, 12, 2, FPS)!.connectStart).toBeUndefined();
});

/** The take cut at 10–12 s and at 30–31 s, sitting on a black backdrop laid across the join at 10 s from 4 s to 20 s. */
function cutOnBackdrop() {
  const { faded } = cutTwice();
  const backdrop = makeTrack("video", "Screen background", "v_screen");
  backdrop.clips = [{ id: "bg", kind: "color", timelineIn: 4, timelineOut: 20, color: "#000000", opacity: 1, enabled: true }];
  return { ...faded, tracks: [...faded.tracks, backdrop] };
}
const backdropOf = (timeline: Timeline) => spans(timeline, "v_screen")[0];

it("moves a cut's edges under a colour laid across its join, which runs on and ends as much later or earlier", () => {
  const tl = cutOnBackdrop();
  // The backdrop doesn't hold the edges: they reach as far as they would without it, keeping the join inside it.
  const bounds = cutAdjustBounds(tl, 10, 2, FPS)!;
  expect(bounds).toBeDefined();
  expect(bounds.maxStartDelta).toBeCloseTo(2);
  expect(bounds.minEndDelta).toBeCloseTo(-2);
  expect(bounds.minStartDelta).toBeCloseTo(-6 + 2 / FPS);
  // The cut's start 1 s earlier takes out a second more; the backdrop ends a second earlier.
  const more = adjustCut(tl, 10, 2, -1, 0, FPS)!;
  expect(timelineDuration(more)).toBeCloseTo(timelineDuration(tl) - 1);
  expect(backdropOf(more)).toEqual(["bg", 4, 19]);
  // Its end 0.5 s earlier puts half a second back; the backdrop ends half a second later.
  const back = adjustCut(tl, 10, 2, 0, -0.5, FPS)!;
  expect(backdropOf(back)).toEqual(["bg", 4, 20.5]);
  expect(spans(back, "v1").map(s => s.slice(1))).toEqual([[0, 10], [10, 28.5], [28.5, 57.5]]);
  // Put back whole, the backdrop runs on over all of it.
  expect(backdropOf(putBackCut(tl, 10, 2, FPS)!)).toEqual(["bg", 4, 22]);
});

it("keeps a cut's join inside a colour laid across it, and still holds it for any other clip laid across", () => {
  const tl = cutOnBackdrop();
  tl.tracks.at(-1)!.clips[0] = { ...tl.tracks.at(-1)!.clips[0]!, timelineIn: 9.5 } as (typeof tl.tracks)[number]["clips"][number];
  const bounds = cutAdjustBounds(tl, 10, 2, FPS)!;
  expect(bounds.minStartDelta).toBeCloseTo(-0.5 + 2 / FPS);
  expect(adjustCut(tl, 10, 2, -1, 0, FPS)).toBeUndefined();
  // A caption across the join still holds it.
  const captions = makeTrack("caption", "Captions", "c1");
  captions.clips = [{ id: "c", kind: "caption", timelineIn: 9, timelineOut: 11, text: "words", enabled: true }];
  const captioned = { ...tl, tracks: [...tl.tracks, captions] };
  expect(cutAdjustBounds(captioned, 10, 2, FPS)).toBeUndefined();
  expect(putBackCut(captioned, 10, 2, FPS)).toBeUndefined();
});

it.each([-0.3, 0.3])("keeps a verified silent picture cut %s seconds from the dialogue as either edge moves", offset => {
  const { first, faded } = cutTwice();
  const screen = makeTrack("video", "Screen", "screen");
  first.tracks.unshift({ ...screen, clips: [makeMediaClip("screen", 5, 65, 0, { volume: 0 })] });
  faded.tracks.unshift({ ...screen, clips: [
    makeMediaClip("screen", 5, 15 + offset, 0, { volume: 0 }),
    makeMediaClip("screen", 17 + offset, 25, 10 + offset, { volume: 0 }),
  ] });
  const context = { original: { timeline: first, start: 10 } };
  const bounds = cutAdjustBounds(faded, 10, 2, FPS, undefined, context)!;
  expect(bounds.anchorTrackIds).toEqual(["v1"]);
  expect(bounds.minStartDelta).toBeGreaterThan(-10);
  expect(bounds.maxEndDelta).toBeLessThan(8);
  const adjusted = adjustCut(faded, 10, 2, 0.5, -0.25, FPS, undefined, context)!;
  const [left, right] = adjusted.tracks[0]!.clips;
  expect(clipEnd(left!)).toBeCloseTo(10.5 + offset);
  expect(right!.timelineIn).toBeCloseTo(10.5 + offset);
  expect(right!.kind === "media" && right!.sourceIn).toBeCloseTo(16.75 + offset);
  expect(timelineDuration(adjusted)).toBeCloseTo(timelineDuration(faded) + 0.75);

  // Matching lengths don't identify a cut on their own. Require the source, a separate aligned join and a silent track.
  expect(cutAdjustBounds(faded, 10, 2, FPS)).toBeUndefined();
  expect(cutAdjustBounds(faded, 10, 2, FPS, undefined, { original: { timeline: first, start: 9 } })).toBeUndefined();
  expect(cutAdjustBounds({ ...faded, tracks: [faded.tracks[0]!] }, 10, 2, FPS, undefined, context)).toBeUndefined();
  const clip = faded.tracks[0]!.clips[0]!;
  if (clip.kind === "media") clip.volume = 1;
  expect(cutAdjustBounds(faded, 10, 2, FPS, undefined, context)).toBeUndefined();
});

it("keeps a speed ramp on its footage when a cut's edges beside it are dragged to cut more", () => {
  const tl = emptyTimeline("project");
  const ramp = [{ time: 0, speed: 1, ease: "linear" as const }, { time: 1, speed: 1, ease: "linear" as const }, { time: 2, speed: 2, ease: "linear" as const }];
  const left = { ...makeMediaClip("take", 0, 12, 0, { id: "left" }), speedKeyframes: ramp };
  const leftEnd = clipEnd(left);
  const right = { ...makeMediaClip("take", 14, 40, leftEnd, { id: "right" }), speedKeyframes: ramp };
  tl.tracks[0]!.clips = [left, right];
  tl.tracks[1]!.clips = [];
  const at = leftEnd, length = 2 / 1;
  const moved = adjustCut(tl, at, length, -0.5, 0.5, FPS)!;
  expect(moved).toBeDefined();
  const [l, r] = moved.tracks[0]!.clips as typeof left[];
  // The footage either side plays as it did, the newly cut half-second either side of the join gone.
  for (const t of [0, 0.4, 1, 1.5, 3, 6]) {
    if (t < clipEnd(l) - l.timelineIn) expect(sourceAt(l, l.timelineIn + t)).toBeCloseTo(sourceAt(left, left.timelineIn + t), 4);
    expect(sourceAt(r, r.timelineIn + t)).toBeCloseTo(sourceAt(right, right.timelineIn + 0.5 + t), 4);
  }
  expect(clipEnd(l)).toBeCloseTo(leftEnd - 0.5, 4);
  expect(r.timelineIn).toBeCloseTo(clipEnd(l), 6);
  expect(clipEnd(r)).toBeCloseTo(clipEnd(right) - 1, 4);
});
