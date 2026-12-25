import { expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { crossfadeJoins } from "./joinCrossfade.js";
import { leftOutJoins } from "./leftOut.js";
import { applyOps, type TimelineOp } from "./ops.js";
import { cutsLineUp, putBackPassages, reviewCopy, stillLeftOut } from "./reviewCopy.js";
import type { Clip, MediaClip, Timeline } from "./timelineSchema.js";
import { clipEnd, sourceAt, timelineDuration } from "./time.js";
import { clipGainAt } from "./volume.js";

const FPS = 30;
const round = (n: number) => Math.round(n * 1000) / 1000;
const spans = (timeline: Timeline, trackId: string) => timeline.tracks.find(t => t.id === trackId)!.clips
  .map((c: Clip) => c.kind === "media" ? [round(c.timelineIn), round(clipEnd(c)), round(c.sourceIn), round(c.sourceOut)] : [round(c.timelineIn), round(clipEnd(c))]);

/** A 30 s camera take, as first assembled: the whole take on V1. */
function take(): Timeline {
  const first = emptyTimeline("project");
  first.version = "first";
  first.tracks[0]!.clips = [makeMediaClip("camera", 0, 30, 0, { id: "camera" })];
  return first;
}

/**
 * The take with 10–20 s left out, then framed as a screen demo: a screen recording that started 5 s after the camera,
 * a camera inset over it, and a background behind both that runs across the join.
 */
function framed(): Timeline {
  const head = emptyTimeline("project");
  head.version = "head";
  head.tracks[0]!.clips = [makeMediaClip("camera", 0, 10, 0, { id: "c1" }), makeMediaClip("camera", 20, 30, 10, { id: "c2" })];
  const background = makeTrack("video", "Screen background", "bg");
  background.clips = [{ id: "bg1", kind: "color", timelineIn: 5, timelineOut: 15, color: "#000000", opacity: 1, enabled: true }];
  const screen = makeTrack("video", "Screen", "screen");
  screen.clips = [makeMediaClip("screen", 0, 5, 5, { id: "s1", volume: 0 }), makeMediaClip("screen", 15, 20, 10, { id: "s2", volume: 0 })];
  const inset = makeTrack("video", "Camera inset", "inset");
  const transform = { x: 0.7, y: 0.7, scale: 0.3, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  inset.clips = [makeMediaClip("camera", 5, 10, 5, { id: "i1", volume: 0, transform }), makeMediaClip("camera", 20, 25, 10, { id: "i2", volume: 0, transform })];
  head.tracks.push(background, screen, inset);
  return head;
}

it("lays the footage a cut took out back into the latest video, screen and inset included, on the earlier clock", () => {
  const copy = reviewCopy(take(), framed(), FPS)!;
  expect(copy).toBeDefined();
  expect(timelineDuration(copy)).toBeCloseTo(30);
  // The camera is the whole take again.
  expect(spans(copy, "v1")).toEqual([[0, 30, 0, 30]]);
  // The screen runs on through the footage put back, as far into its recording as it is from the camera.
  expect(spans(copy, "screen")).toEqual([[5, 25, 0, 20]]);
  // The inset keeps its framing through it.
  expect(spans(copy, "inset")).toEqual([[5, 25, 5, 25]]);
  expect(copy.tracks.find(t => t.id === "inset")!.clips.every(c => c.kind === "media" && c.transform?.scale === 0.3)).toBe(true);
  // The background that ran across the join runs on through it.
  expect(spans(copy, "bg")).toEqual([[5, 25]]);
});

it("keeps the voice in time and the picture slipped against it as far as it is now", () => {
  const first = take();
  // Since: 10–20 s left out, the sound moved onto a track of its own, and the picture slipped 0.2 s for lip sync.
  const head = emptyTimeline("project");
  head.version = "synced";
  head.tracks[0]!.clips = [makeMediaClip("camera", 0.2, 10.2, 0, { id: "p1", volume: 0 }), makeMediaClip("camera", 20.2, 30, 10, { id: "p2", volume: 0 })];
  head.tracks[1]!.clips = [makeMediaClip("camera", 0, 10, 0, { id: "v1" }), makeMediaClip("camera", 20, 29.8, 10, { id: "v2" })];
  const copy = reviewCopy(first, head, FPS)!;
  // The voice is the whole take again, and the picture runs 0.2 s ahead of it throughout, the passage put back included.
  expect(spans(copy, "a1")).toEqual([[0, 30, 0, 30]]);
  expect(spans(copy, "v1")).toEqual([[0, 30, 0.2, 30.2]]);
});

it("reads the latest video as it is when nothing has been left out since", () => {
  const head = framed();
  expect(reviewCopy({ ...head, version: "same" }, head, FPS)).toBe(head);
});

it("keeps footage the latest video plays in another order on the earlier clock", () => {
  const first = take();
  // The last 5 s moved to the front, and 10–15 s left out.
  const head = emptyTimeline("project");
  head.version = "moved";
  head.tracks[0]!.clips = [makeMediaClip("camera", 25, 30, 0, { id: "end" }), makeMediaClip("camera", 0, 10, 5, { id: "start" }),
    makeMediaClip("camera", 15, 25, 15, { id: "middle" })];
  const copy = reviewCopy(first, head, FPS)!;
  expect(spans(copy, "v1")).toEqual([[0, 30, 0, 30]]);
});

it("answers nothing where the earlier clock can't be kept", () => {
  const head = emptyTimeline("project");
  head.version = "faster";
  head.tracks[0]!.clips = [makeMediaClip("camera", 0, 30, 0, { id: "fast", speed: 2 })];
  expect(reviewCopy(take(), head, FPS)).toBeUndefined();
});

it("bridges captions and words across multiple restored passages even at floating-point frame edges", () => {
  const first = take();
  const cut1End = 1.4333333333333333; // 43/30 s: 0.4 + (cut1End - 0.4) lands one ulp below the half-frame bucket edge
  const head = emptyTimeline("project");
  head.version = "captioned";
  head.tracks[0]!.clips = [
    makeMediaClip("camera", 0, cut1End, 0, { id: "c1" }),
    makeMediaClip("camera", 3, 5, cut1End, { id: "c2" }),
    makeMediaClip("camera", 8, 30, cut1End + 2, { id: "c3" }),
  ];
  const captions = makeTrack("caption", "Captions", "cap");
  captions.clips = [{
    id: "cap1",
    kind: "caption",
    timelineIn: 0.4,
    timelineOut: cut1End + 3,
    text: "Hello world again",
    words: [
      { text: "Hello", start: 0.4, end: 1.0 },
      { text: "world", start: cut1End + 0.5, end: cut1End + 1.5 },
      { text: "again", start: cut1End + 2.2, end: cut1End + 2.9 },
    ],
    enabled: true,
  }];
  head.tracks.push(captions);
  const copy = reviewCopy(first, head, FPS)!;
  expect(copy).toBeDefined();
  const merged = copy.tracks.find(t => t.id === "cap")!.clips;
  expect(merged).toHaveLength(1);
  expect(merged[0]!.kind).toBe("caption");
  expect(round(merged[0]!.timelineIn)).toBe(0.4);
  expect(round(clipEnd(merged[0]!))).toBe(9);
  if (merged[0]!.kind === "caption") {
    expect(merged[0]!.words?.map(w => w.text)).toEqual(["Hello", "world", "again"]);
  }
});

/** The take without 5–8 s or 9–12 s, and a card over both joins; later the shot between them started `earlier` sooner. */
function smoothed(earlier: number): Timeline {
  const head = emptyTimeline("project");
  head.version = `smoothed-${earlier}`;
  head.tracks[0]!.clips = [makeMediaClip("camera", 0, 5, 0, { id: "c1" }), makeMediaClip("camera", 8 - earlier, 9, 5, { id: "c2" }),
    makeMediaClip("camera", 12, 30, 6 + earlier, { id: "c3" })];
  const card = makeTrack("video", "Card", "card");
  card.clips = [makeMediaClip("graphic", 0, 6, 4, { id: "g", volume: 0 })];
  head.tracks.push(card);
  return head;
}

it("tells a cut whose earlier version still runs beside the latest one from one a shot beside it was lengthened on", () => {
  // The version the second cut was made on: 5–8 s already out, so its 9–12 s is at 6–9 s.
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("camera", 0, 5, 0), makeMediaClip("camera", 8, 30, 5)];
  expect(cutsLineUp(before, smoothed(0), FPS)({ start: 6, end: 9 }, 6)).toBe(true);
  expect(cutsLineUp(before, smoothed(0.2), FPS)({ start: 6, end: 9 }, 6.2)).toBe(false);
  // A join that jumps over footage the video plays elsewhere now isn't the cut's alone.
  const moved = emptyTimeline("project");
  moved.tracks[0]!.clips = [makeMediaClip("camera", 20, 25, 0), makeMediaClip("camera", 0, 18, 5), makeMediaClip("camera", 25, 30, 23)];
  expect(cutsLineUp(take(), moved, FPS)({ start: 18, end: 20 }, 23)).toBe(false);
});

it("tells a cut named without the moment of it that the opening line repeats from one named whole", () => {
  // The video opens with a line of the recording and plays all of the recording after it. Then 16–20 s of that goes.
  const linesUp = (line: [number, number], named: [number, number]) => {
    const before = take(), by = line[1] - line[0];
    before.tracks[0]!.clips = [makeMediaClip("camera", ...line, 0, { id: "line" }), makeMediaClip("camera", 0, 30, by, { id: "camera" })];
    const head = applyOps(before, [{ op: "rippleDelete", start: 16 + by, end: 20 + by }]);
    return cutsLineUp(before, head, FPS)({ start: named[0] + by, end: named[1] + by }, 16 + by);
  };
  expect(linesUp([14, 16.2], [16, 20])).toBe(true);
  // The list names only what plays nowhere now.
  expect(linesUp([14, 16.2], [16.2, 20])).toBe(false);
  expect(linesUp([19.8, 22], [16, 19.8])).toBe(false);
  // However much of it that is: in its own version the rest would play on, which the video no longer has there.
  expect(linesUp([14, 17], [17, 20])).toBe(false);
  expect(linesUp([18.5, 22], [16, 18.5])).toBe(false);
  expect(linesUp([14, 17], [16, 20])).toBe(true);
});

it("puts cuts' footage back on the latest video, with everything else about it as it is", () => {
  const before = emptyTimeline("project");
  before.tracks[0]!.clips = [makeMediaClip("camera", 0, 5, 0), makeMediaClip("camera", 8, 30, 5)];
  const head = smoothed(0.2);
  // The first cut took out 5–8 s, and the latest video plays its last 0.2 s again.
  const first = stillLeftOut(take(), head, FPS)({ start: 5, end: 8 }, 5)!;
  expect([round(first.start), round(first.end)]).toEqual([5, 7.8]);
  const { timeline, removed } = putBackPassages(head, [{ base: before, removed: { start: 6, end: 9 }, at: 6.2 }, { base: take(), removed: first, at: 5 }], FPS);
  expect(removed.map(r => [round(r.start), round(r.end)])).toEqual([[9, 12], [5, 7.8]]);
  expect(spans(timeline, "v1")).toEqual([[0, 30, 0, 30]]);
  expect(timeline.tracks.find(t => t.id === "card")!.clips.length).toBeGreaterThan(0);
  for (const [i, at] of [6.2, 5].entries()) expect(cutsLineUp(timeline, head, FPS)(removed[i]!, at)).toBe(true);
});

it("puts back a cut at the end of a video whose sound ends a frame after its picture", () => {
  const head = emptyTimeline("project");
  head.version = "ending";
  head.tracks[0]!.clips = [makeMediaClip("camera", 0, 20, 0, { id: "p", volume: 0 })];
  head.tracks[1]!.clips = [makeMediaClip("camera", 0, 20 + 1 / FPS, 0, { id: "s" })];
  const { timeline } = putBackPassages(head, [{ base: take(), removed: { start: 20, end: 30 }, at: 20 + 1 / FPS }], FPS);
  expect(spans(timeline, "v1")).toEqual([[0, 30, 0, 30]]);
});

/** Which moment of its recording a track plays, ten times a second. */
const moments = (timeline: Timeline, trackId: string, from = 0, to = timelineDuration(timeline)) => Array.from({ length: Math.round((to - from) * 10) }, (_, i) => {
  const t = from + (i + 0.5) / 10;
  const clip = timeline.tracks.find(track => track.id === trackId)!.clips.find((c): c is MediaClip => c.kind === "media" && c.timelineIn <= t && clipEnd(c) > t);
  return clip && [clip.mediaId, round(clip.freezeFrame ? clip.sourceIn : sourceAt(clip, t))];
});

/** The other ways a shot can play: held on its first frame, which is silent, backwards, and speeding up. */
const otherWays: Partial<MediaClip>[] = [{ freezeFrame: true, volume: 0 }, { reverse: true }, { speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 1, speed: 3, ease: "linear" }] }];

it("plays all of a cut's footage where a sound effect or music ended inside it", () => {
  type Sounds = [timelineIn: number, sourceIn: number, sourceOut: number][];
  const laid = (sounds: Sounds) => sounds.map(([timelineIn, sourceIn, sourceOut], i) => makeMediaClip("sound", sourceIn, sourceOut, timelineIn, { id: `sound${i}`, volume: 0.3 }));
  // A 60 s take that plays its own sound, 24–28 s cut out of it.
  const check = (what: string, sounds: Sounds, since?: Sounds) => {
    const first = emptyTimeline("project");
    first.version = "first";
    first.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0, { id: "camera" })];
    first.tracks[1]!.clips = laid(sounds);
    const head = { ...applyOps(first, [{ op: "rippleDelete", start: 24, end: 28 }]), version: "cut" };
    if (since) head.tracks[1]!.clips = laid(since);
    // A screen recording that started 5 s after the camera was laid over the join later.
    head.tracks.push({ ...makeTrack("video", "Screen", "screen"), clips: [makeMediaClip("screen", 15, 19, 20, { id: "s1", volume: 0 }), makeMediaClip("screen", 23, 27, 24, { id: "s2", volume: 0 })] });
    const copy = reviewCopy(first, head, FPS)!;
    expect(spans(copy, "v1"), what).toEqual([[0, 60, 0, 60]]);
    expect(spans(copy, "screen"), what).toEqual([[20, 32, 15, 27]]);
    if (!since) expect(moments(copy, "a1"), what).toEqual(moments(first, "a1"));
  };
  check("a sound effect ended inside it", [[20, 0, 6]]);
  check("one song gave way to the next inside it", [[0, 0, 26], [26, 100, 134]]);
  check("the music stops before the join now, and starts again", [[0, 0, 60]], [[0, 0, 20], [22, 100, 134]]);
  check("the sound effect is one the video had elsewhere", [[10, 0, 2]], [[10, 0, 2], [23, 0, 2]]);
});

it("plays a cut's own footage where a sound in it plays elsewhere in the video too", () => {
  const whoosh = { ...makeTrack("audio", "Sounds", "sounds"), clips: [makeMediaClip("whoosh", 0, 2, 5, { id: "one" }), makeMediaClip("whoosh", 0, 2, 20, { id: "two" })] };
  const before = take();
  before.tracks.push(whoosh);
  const after = { ...applyOps(before, [{ op: "rippleDelete", start: 19, end: 23 }]), version: "after" };
  expect(spans(reviewCopy(before, after, FPS)!, "v1")).toEqual([[0, 30, 0, 30]]);
});

it("plays both recordings where a cut ran on from one into the next", () => {
  const first = emptyTimeline("project");
  first.version = "first";
  // Two takes, each with its sound on a track of its own, crossfaded where they meet at 10 s.
  first.tracks[0]!.clips = [makeMediaClip("one", 0, 10, 0, { volume: 0 }), makeMediaClip("two", 5, 60, 10, { volume: 0 })];
  first.tracks[1]!.clips = [makeMediaClip("one", 0, 10 + 1 / FPS, 0), makeMediaClip("two", 5 - 1 / FPS, 60, 10 - 1 / FPS)];
  const head = { ...applyOps(first, [{ op: "rippleDelete", start: 8, end: 13 }]), version: "cut" };
  for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed: { start: 8, end: 13 }, at: 8 }], FPS).timeline]) {
    expect(moments(copy, "v1")).toEqual(moments(first, "v1"));
    expect(moments(copy, "a1")).toEqual(moments(first, "a1"));
  }
});

it("shows the start of the shot after a cut as that shot looks and sounds", () => {
  const first = take(), transform = { x: 0, y: 0, scale: 1.25, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  first.tracks[0]!.clips = [makeMediaClip("camera", 0, 20, 0, { id: "wide" }), makeMediaClip("camera", 20, 30, 20, { id: "close", volume: 0.4, transform })];
  for (const removed of [{ start: 18, end: 23 }, { start: 20, end: 23 }]) {
    const head = { ...applyOps(first, [{ op: "rippleDelete", ...removed }]), version: "cut" };
    for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed, at: removed.start }], FPS).timeline]) {
      expect(spans(copy, "v1")).toEqual([[0, 20, 0, 20], [20, 30, 20, 30]]);
      expect(copy.tracks[0]!.clips.map(c => c.kind === "media" && [c.volume, c.transform?.scale])).toEqual([[1, undefined], [0.4, 1.25]]);
    }
  }
});

it.each([
  ["from a shot whose sound has a track of its own into one that plays its own", [4, 8], [14, 18]],
  ["from a shot that plays its own sound into one whose sound has a track of its own", [30, 34], [18, 22]],
  ["over the whole of a shot whose sound has a track of its own, between two that play their own", [22, 26], [19, 37]],
] as const)("plays the voice once where a cut runs %s", (_, faded, [from, to]) => {
  const start = emptyTimeline("project");
  start.tracks[0]!.clips = [[5, 25], [30, 50], [55, 75]].map(([a, b], i) => makeMediaClip("talk", a!, b!, i * 20, { id: `piece${i}` }));
  // A crossfaded cut inside one shot lays the sound of both its halves on a track of its own.
  const before = { ...crossfadeJoins(applyOps(start, [{ op: "rippleDelete", start: faded[0], end: faded[1] }]),
    [{ id: "talk", name: "talk", kind: "video", path: "talk.mov", duration: 90, hasAudio: true }], [faded[0]], 0.04).timeline, version: "before" };
  const now = { ...applyOps(before, [{ op: "rippleDelete", start: from, end: to }]), version: "now" };
  const heard = (timeline: Timeline) => Array.from({ length: Math.round(timelineDuration(timeline) * 10) }, (_, i) => (i + 0.5) / 10).map(at => timeline.tracks.filter(track => !track.muted)
    .flatMap(track => track.clips).flatMap(c => c.kind === "media" && c.volume > 0 && c.timelineIn <= at && clipEnd(c) > at ? [round(sourceAt(c, at))] : []));
  for (const copy of [reviewCopy(before, now, FPS)!, putBackPassages(now, [{ base: before, removed: { start: from, end: to }, at: from }], FPS).timeline]) expect(heard(copy)).toEqual(heard(before));
});

it("plays a microphone laid in since beside the camera's own sound through the footage put back", () => {
  const before = { ...take(), version: "before" };
  // Its recording started 2 s before the camera's.
  const now = { ...applyOps(before, [{ op: "rippleDelete", start: 12, end: 16 }]), version: "now" };
  now.tracks.push({ ...makeTrack("audio", "Microphone", "mic"), clips: [makeMediaClip("mic", 2, 14, 0, { id: "m1" }), makeMediaClip("mic", 18, 32, 12, { id: "m2" })] });
  expect(spans(reviewCopy(before, now, FPS)!, "mic")).toEqual([[0, 30, 2, 32]]);
});

it.each([
  ["a picture", "video", 11, 17, 5], ["a picture left where it was", "video", 12, 16, 12], ["a picture over part of it", "video", 13, 15, 5],
  ["a sound effect", "audio", 13, 15, 5], ["music", "audio", 11, 17, 5],
] as const)("plays the footage a cut took out where %s that lay over it is used again since", (_, kind, from, to, at) => {
  const before = take(), over = makeTrack(kind, "Over", "over"), volume = kind === "audio" ? 1 : 0;
  before.version = "before";
  over.clips = [makeMediaClip("extra", 0, to - from, from, { id: "over", volume })];
  before.tracks.push(over);
  const cut = applyOps(before, [{ op: "rippleDelete", start: 12, end: 16 }]);
  const now = { ...applyOps(cut, [{ op: "addClip", trackId: "over", clip: makeMediaClip("extra", 0, to - from, at, { id: "again", volume }) }]), version: "now" };
  expect(spans(reviewCopy(before, now, FPS)!, "v1")).toEqual([[0, 30, 0, 30]]);
});

it("shows other footage laid in since under B-roll that stayed where it was", () => {
  const before = take(), over = makeTrack("video", "Over", "over");
  before.version = "before";
  over.clips = [makeMediaClip("broll", 0, 4, 12, { id: "over", volume: 0 })];
  before.tracks.push(over);
  // Since: another recording in place of 12–16 s, under the same B-roll, and 20–22 s cut out.
  const now = structuredClone(before);
  now.version = "now";
  now.tracks[0]!.clips = [makeMediaClip("camera", 0, 12, 0, { id: "c1" }), makeMediaClip("second", 0, 4, 12, { id: "c2" }), makeMediaClip("camera", 16, 20, 16, { id: "c3" }), makeMediaClip("camera", 22, 30, 20, { id: "c4" })];
  const copy = reviewCopy(before, now, FPS)!;
  expect(copy.tracks.find(t => t.id === "v1")!.clips.map(c => c.kind === "media" && [c.mediaId, round(c.timelineIn), round(clipEnd(c))])).toEqual([["camera", 0, 12], ["second", 12, 16], ["camera", 16, 30]]);
  expect(spans(copy, "over")).toEqual([[12, 16, 0, 4]]);
});

it("leaves out B-roll that ended where the cut began, and runs a graphic laid over the join since straight on", () => {
  for (const mic of [false, true]) {
    // The camera jumps from 12 s to 40 s of its take inside the 10–14 s that come out.
    const first = take();
    first.tracks[0]!.clips = [makeMediaClip("camera", 0, 12, 0, { volume: mic ? 0 : 1 }), makeMediaClip("camera", 40, 60, 12, { volume: mic ? 0 : 1 })];
    if (mic) first.tracks[1]!.clips = [makeMediaClip("mic", 0, 32, 0)];
    first.tracks.push({ ...makeTrack("video", "B-roll", "roll"), clips: [makeMediaClip("street", 5, 8, 7, { volume: 0 })] });
    const head = { ...applyOps(first, [{ op: "rippleDelete", start: 10, end: 14 }]), version: "cut" };
    head.tracks.push({ ...makeTrack("video", "Card", "card"), clips: [makeMediaClip("graphic", 0, 6, 7, { volume: 0 })] });
    for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed: { start: 10, end: 14 }, at: 10 }], FPS).timeline]) {
      expect(moments(copy, "v1")).toEqual(moments(first, "v1"));
      expect(spans(copy, "roll")).toEqual([[7, 10, 5, 8]]);
      expect(spans(copy, "card")).toEqual([[7, 14, 0, 7], [14, 17, 3, 6]]);
    }
  }
});

it("plays a cut's footage as it was beside a shot held, turned round or sped up since", () => {
  const first = take();
  for (const how of otherWays) {
    // 10–12 s cut out, and since then the last 2 s before the join play another way.
    const head = emptyTimeline("project");
    const last = makeMediaClip("camera", 8, 10, 8, { id: "c2", ...how }), at = clipEnd(last);
    head.tracks[0]!.clips = [makeMediaClip("camera", 0, 8, 0, { id: "c1" }), last, makeMediaClip("camera", 12, 30, at, { id: "c3" })];
    const { timeline, removed } = putBackPassages(head, [{ base: first, removed: { start: 10, end: 12 }, at }], FPS);
    expect(moments(timeline, "v1", removed[0]!.start), JSON.stringify(how)).toEqual(moments(first, "v1", 10));
    expect(timeline.tracks[0]!.clips.filter(c => c.timelineIn >= at - 1e-6).map(c => c.kind === "media" && c.volume), JSON.stringify(how)).not.toContain(0);
    // The shot itself stays as it is now.
    expect(moments(timeline, "v1", 0, removed[0]!.start), JSON.stringify(how)).toEqual(moments(head, "v1", 0, at));
  }
});

it("plays a cut's footage held, backwards or sped up where the shot it came out of was, and holds a graphic held over the join", () => {
  for (const how of otherWays) {
    const first = emptyTimeline("project");
    first.version = "first";
    const shot = makeMediaClip("camera", 8, 16, 8, { id: "c2", ...how }), end = clipEnd(shot);
    first.tracks[0]!.clips = [makeMediaClip("camera", 0, 8, 0, { id: "c1" }), shot, makeMediaClip("camera", 16, 40, end, { id: "c3" })];
    const head = { ...applyOps(first, [{ op: "rippleDelete", start: 9, end: 11 }]), version: "cut" };
    head.tracks.push({ ...makeTrack("video", "Card", "card"), clips: [makeMediaClip("graphic", 3, 9, 7, { id: "g", volume: 0, freezeFrame: true })] });
    const { timeline } = putBackPassages(head, [{ base: first, removed: { start: 9, end: 11 }, at: 9 }], FPS);
    expect(moments(timeline, "v1"), JSON.stringify(how)).toEqual(moments(first, "v1"));
    expect(moments(timeline, "card", 7, 15).every(m => m?.[1] === 3)).toBe(true);
  }
});

it("lays the footage of every cut of a pass that also shortened a held frame into the latest video, and of the passes after it", () => {
  const first = emptyTimeline("project");
  first.version = "first";
  first.tracks[0]!.clips = [makeMediaClip("camera", 0, 6, 0, { id: "c1" }), makeMediaClip("camera", 6, 10, 6, { id: "held", freezeFrame: true, volume: 0 }), makeMediaClip("camera", 6, 26, 10, { id: "c2" })];
  const transform = { x: 0, y: 0, scale: 1.3, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  // The pass takes 2 s of talk, and a second out of the held frame, its start or its end. The next one takes more talk.
  for (const [start, end] of [[8, 9], [5, 8], [9, 11]] as const) {
    const second = { ...applyOps(first, [{ op: "rippleDelete", start: 20, end: 22 }, { op: "rippleDelete", start, end }]), version: "second" };
    const third = applyOps(second, [{ op: "rippleDelete", start: 14, end: 15 }]);
    // Then the shots after the held frame are framed closer.
    const closer = third.tracks[0]!.clips.filter(c => c.kind === "media" && c.sourceIn >= 6 && !c.freezeFrame);
    const head = { ...applyOps(third, closer.map(c => ({ op: "updateClip", clipId: c.id, patch: { transform } }))), version: "head" };
    for (const base of [first, second]) {
      const copy = reviewCopy(base, head, FPS);
      expect(copy, `${start}–${end} s, ${base.version}`).toBeDefined();
      expect(moments(copy!, "v1"), `${start}–${end} s, ${base.version}`).toEqual(moments(base, "v1"));
      const scales = (tl: Timeline) => tl.tracks[0]!.clips.flatMap(c => c.kind === "media" && !c.freezeFrame && c.sourceIn >= 6 ? [c.transform?.scale] : []);
      expect(new Set(scales(copy!)), `${start}–${end} s, ${base.version}`).toEqual(new Set([1.3]));
    }
  }
});

/** How loud a track plays in the middle of each second, in dB over its clip's own level. */
const levels = (timeline: Timeline, trackId: string, from = 0, to = timelineDuration(timeline)) => Array.from({ length: Math.round(to - from) }, (_, i) => {
  const t = from + i + 0.5;
  const clip = timeline.tracks.find(track => track.id === trackId)!.clips.find((c): c is MediaClip => c.kind === "media" && c.timelineIn <= t && clipEnd(c) > t);
  return clip && Math.round(20 * Math.log10(clipGainAt(clip, t)));
});
/** Down 18 dB from one second of a clip to another. */
const dip = (from: number, to: number) => [{ time: from - 0.2, db: 0 }, { time: from, db: -18 }, { time: to, db: -18 }, { time: to + 0.2, db: 0 }].map(k => ({ ...k, ease: "linear" as const }));

it("keeps music's dips under the speech they were made for when the opening goes back before them", () => {
  const first = take();
  first.tracks[1]!.clips = [makeMediaClip("song", 0, 30, 0, { id: "song" })];
  // 0–6 s cut out, and the music dipped at 10–14 s of the video since.
  const head = { ...applyOps(first, [{ op: "rippleDelete", start: 0, end: 6 }, { op: "updateClip", clipId: "song", patch: { volumeKeyframes: dip(10, 14) } }]), version: "ducked" };
  for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed: { start: 0, end: 6 }, at: 0 }], FPS).timeline]) {
    expect(spans(copy, "a1").map(s => [s[0], s[2]])).toContainEqual([0, 0]);
    expect(levels(copy, "a1", 6)).toEqual(levels(head, "a1"));
    expect(levels(copy, "a1", 0, 6)).toEqual([0, 0, 0, 0, 0, 0]);
  }
});

it("plays music's dip under the footage a cut took out", () => {
  const first = take();
  first.tracks[1]!.clips = [makeMediaClip("song", 0, 30, 0, { id: "song", volumeKeyframes: dip(11, 14) })];
  // All of the dip cut out, or the cut starts or ends in it.
  for (const removed of [{ start: 10, end: 16 }, { start: 12, end: 18 }, { start: 8, end: 13 }]) {
    const head = { ...applyOps(first, [{ op: "rippleDelete", ...removed }]), version: `cut${removed.start}` };
    for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed, at: removed.start }], FPS).timeline]) {
      expect(levels(copy, "a1"), JSON.stringify(removed)).toEqual(levels(first, "a1"));
    }
  }
});

it("plays a cut's footage through the level changes made for it, not again through those of the clip before it", () => {
  const first = take();
  const shots = applyOps(first, [{ op: "rippleDelete", start: 10, end: 16 }]);
  const zoom = [{ time: 0, transform: { scale: 1 }, ease: "linear" as const }, { time: 4, transform: { scale: 1.2 }, ease: "linear" as const }];
  // The shot before the join pushes in, and a cough at its 2–5 s is turned down; or it is turned down until 2 s past the join.
  for (const [volumeKeyframes, played] of [[dip(2, 5), [0, 0, 0, 0, 0, 0]], [dip(8, 12), [-18, -18, 0, 0, 0, 0]]] as const) {
    const head = { ...applyOps(shots, [{ op: "updateClip", clipId: "camera", patch: { keyframes: zoom, volumeKeyframes } }]), version: `cough${played[0]}` };
    const copy = reviewCopy(first, head, FPS)!;
    expect(levels(copy, "v1", 10, 16)).toEqual(played);
    expect([...levels(copy, "v1", 0, 10), ...levels(copy, "v1", 16)]).toEqual(levels(head, "v1"));
  }
});

/** The take with a card, a sound effect and captions over it, as they play on each track. */
function dressed(): Timeline {
  const first = take();
  first.tracks[1]!.clips = [makeMediaClip("whoosh", 0, 1, 12, { id: "whoosh" })];
  const line = (start: number, text: string): Clip => ({ id: `line${start}`, kind: "caption", timelineIn: start, timelineOut: start + 2, text, enabled: true,
    words: text.split(" ").map((word, i) => ({ text: word, start: start + i, end: start + i + 1 })) });
  first.tracks.push({ ...makeTrack("video", "B-roll", "roll"), clips: [makeMediaClip("street", 5, 8, 11, { id: "street", volume: 0 })] },
    { ...makeTrack("caption", "Captions", "cap"), clips: ["so the", "first thing", "we did", "was wrong", "but then", "it worked"].map((text, i) => line(6 + 2 * i, text)) });
  return first;
}
/** Each word a caption track shows, second by second. */
const captioned = (timeline: Timeline) => timeline.tracks.find(t => t.id === "cap")!.clips.flatMap(c => c.kind === "caption" ? c.words!.map(w => [round(w.start), w.text]) : []);

it("brings back the captions, B-roll and sounds that lay only over the footage a cut took out", () => {
  const first = dressed();
  for (const removed of [{ start: 10, end: 16 }, { start: 9, end: 15 }]) {
    const head = { ...applyOps(first, [{ op: "rippleDelete", ...removed }]), version: `cut${removed.start}` };
    for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed, at: removed.start }], FPS).timeline]) {
      for (const id of ["v1", "a1", "roll"]) expect(spans(copy, id), id).toEqual(spans(first, id));
      expect(captioned(copy)).toEqual(captioned(first));
      expect(new Set(copy.tracks.flatMap(t => t.clips.map(c => c.id))).size).toBe(copy.tracks.flatMap(t => t.clips).length);
    }
  }
});

it("shows a caption over the footage a cut took out where the cut took its words and it stays up a little longer", () => {
  const first = take();
  const words = [["Wait", 2.6, 2.9], ["let", 2.9, 3.2], ["me", 3.2, 3.6]].map(([text, start, end]) => ({ text: String(text), start: Number(start), end: Number(end) }));
  first.tracks.push({ ...makeTrack("caption", "Captions", "cap"), clips: [{ id: "line", kind: "caption", enabled: true, timelineIn: 2.6, timelineOut: 4.2, text: "Wait let me", words }] });
  const head = { ...applyOps(first, [{ op: "rippleDelete", start: 2.3, end: 3.8 }]), version: "cut" };
  expect(head.tracks.at(-1)!.clips).toEqual([]);
  for (const copy of [reviewCopy(first, head, FPS)!, putBackPassages(head, [{ base: first, removed: { start: 2.3, end: 3.8 }, at: 2.3 }], FPS).timeline])
    expect(copy.tracks.find(t => t.id === "cap")!.clips.map(c => c.kind === "caption" && [round(c.timelineIn), c.text])).toEqual([[2.6, "Wait let me"]]);
});

it("brings those back too where the cut was saved with other steps, and keeps a clip that save laid there", () => {
  const line = (id: string, timelineIn: number, timelineOut: number) => ({ id, kind: "caption" as const, timelineIn, timelineOut, text: id, enabled: true });
  const first = emptyTimeline("project");
  first.version = "made-on";
  first.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0, { id: "camera" })];
  first.tracks.push({ ...makeTrack("audio", "Music", "music"), clips: [makeMediaClip("song", 0, 60, 0, { id: "bed", volume: 0.3 })] },
    // The cut takes the first 2 s of a screen recording, a sound on it and a caption.
    { ...makeTrack("video", "B-roll", "over"), clips: [makeMediaClip("screen", 10, 16, 20, { id: "over", volume: 0 })] },
    { ...makeTrack("audio", "Effects", "fx"), clips: [makeMediaClip("whoosh", 0, 1, 20.5, { id: "fx" })] },
    { ...makeTrack("caption", "Captions", "captions"), clips: [line("said", 20.2, 21.8)] });
  const cut: TimelineOp = { op: "rippleDelete", start: 20, end: 22 };
  const saved = (before: Timeline, ops: TimelineOp[]) => {
    const head = { ...applyOps(before, ops), version: "saved-with" }, { original, joins: [join] } = leftOutJoins(before, head, FPS)!;
    const base = { ...original, version: "left-out" };
    return [reviewCopy(base, head, FPS, before)!, putBackPassages(head, [{ base, removed: join!.removed, at: join!.at, madeOn: before }], FPS).timeline];
  };
  for (const copy of saved(first, [cut, { op: "addClip", trackId: "captions", clip: line("setup", 5, 6) }])) {
    expect(spans(copy, "over")).toEqual([[20, 26, 10, 16]]);
    expect(spans(copy, "fx")).toEqual([[20.5, 21.5, 0, 1]]);
    expect(spans(copy, "captions")).toEqual([[5, 6], [20.2, 21.8]]);
  }
  // Laid by the save itself, from a recording that plays later on too.
  const bare = applyOps(first, [{ op: "moveClip", clipId: "over", trackId: "over", timelineIn: 40 }]);
  for (const copy of saved(bare, [{ op: "addClip", trackId: "over", clip: makeMediaClip("screen", 30, 36, 18, { id: "laid" }) }, cut])) {
    expect(spans(copy, "over")).toEqual([[18, 24, 30, 36], [40, 46, 10, 16]]);
  }
});

it("leaves what lay over a cut's footage as it is now where it was moved out of the way or taken off since", () => {
  const first = dressed(), removed = { start: 10, end: 16 };
  const putBack = (head: Timeline) => putBackPassages(head, [{ base: first, removed, at: 10 }], FPS).timeline;
  const read = (head: Timeline) => [reviewCopy(first, { ...head, version: "since" }, FPS)!, putBack(head)];
  // The B-roll moved to after the join in the same save, or taken off and laid there again.
  const street = makeMediaClip("street", 5, 8, 20, { id: "again", volume: 0 });
  for (const move of [[{ op: "moveClip", clipId: "street", timelineIn: 20 }], [{ op: "removeClip", clipId: "street" }, { op: "addClip", trackId: "roll", clip: street }]] as TimelineOp[][])
    expect(spans(putBack(applyOps(first, [...move, { op: "rippleDelete", ...removed }])), "roll")).toEqual([[20, 23, 5, 8]]);
  // Every caption taken off since.
  const cut = applyOps(first, [{ op: "rippleDelete", ...removed }]);
  for (const copy of read(applyOps(cut, cut.tracks.find(t => t.id === "cap")!.clips.map(c => ({ op: "removeClip", clipId: c.id })))))
    expect(copy.tracks.find(t => t.id === "cap")!.clips).toEqual([]);
  // Another graphic laid over the join since runs on through it, in place of what was under it.
  const card = makeMediaClip("card", 0, 4, 8, { id: "card", volume: 0 });
  for (const copy of read(applyOps(cut, [{ op: "addClip", trackId: "roll", clip: card }])))
    expect(copy.tracks.find(t => t.id === "roll")!.clips.every(c => c.kind === "media" && c.mediaId === "card")).toBe(true);
});

it("does not stretch a short graphic past its duration or across a cut it ended at when media info is given", () => {
  const first = take();
  first.tracks.push({ ...makeTrack("video", "Screen", "screen"), clips: [makeMediaClip("screen", 0, 30, 0, { volume: 0 })] });
  // Cut 10–22 s out (12 s removed).
  const head = { ...applyOps(first, [{ op: "rippleDelete", start: 10, end: 22 }]), version: "cut" };
  // A 5 s animated graphic replaces the screen clip from 5.1–10 s (ending right at the cut).
  head.tracks.find(t => t.id === "screen")!.clips = [
    makeMediaClip("screen", 0, 5.1, 0, { volume: 0 }),
    makeMediaClip("gfx_end", 0, 4.9, 5.1, { id: "g_end", volume: 0 }),
    makeMediaClip("screen", 22, 30, 10, { volume: 0 }),
  ];
  // A 6 s animated graphic crosses the join from 8–14 s.
  head.tracks.push({ ...makeTrack("video", "Overlay", "ov"), clips: [makeMediaClip("gfx_cross", 0, 6, 8, { id: "g_cross", volume: 0 })] });
  const media = new Map([
    ["camera", { kind: "video" as const, duration: 30 }],
    ["screen", { kind: "video" as const, duration: 30 }],
    ["gfx_end", { kind: "graphic" as const, duration: 5 }],
    ["gfx_cross", { kind: "graphic" as const, duration: 6 }],
  ]);
  for (const copy of [
    reviewCopy(first, head, FPS, undefined, media)!,
    putBackPassages(head, [{ base: first, removed: { start: 10, end: 22 }, at: 10 }], FPS, media).timeline,
  ]) {
    const endClip = copy.tracks.find(t => t.id === "screen")!.clips.find(c => c.kind === "media" && c.mediaId === "gfx_end")!;
    expect(endClip.kind === "media" && endClip.sourceOut).toBeCloseTo(4.9);
    // Original screen footage fills the restored 10–22 s stretch instead of stretching the graphic.
    const screenClips = copy.tracks.find(t => t.id === "screen")!.clips.filter(c => c.kind === "media" && c.mediaId === "screen");
    expect(screenClips.some(c => c.kind === "media" && c.timelineIn <= 10.05 && clipEnd(c) >= 21.95)).toBe(true);
    // The crossing graphic is capped at its 6 s file duration, never extended to 14 s.
    const crossClips = copy.tracks.find(t => t.id === "ov")!.clips.filter(c => c.kind === "media" && c.mediaId === "gfx_cross");
    for (const c of crossClips) {
      if (c.kind === "media") expect(c.sourceOut).toBeLessThanOrEqual(6 + 1e-6);
    }
  }
});

it("does not let a microsecond crossfade or inset overhang across a restored cut drift sync", () => {
  // Base has continuous camera picture on v2 (muted) and camera audio on v2_dialogue across 0–20 s.
  const base = emptyTimeline("p");
  base.tracks = [
    { ...makeTrack("video", "V2", "v2"), clips: [makeMediaClip("cam", 100, 120, 0, { id: "v", volume: 0 })] },
    { ...makeTrack("video", "Inset", "v4"), clips: [] },
    { ...makeTrack("audio", "Dialogue", "v2_dialogue"), clips: [makeMediaClip("cam", 100, 120, 0, { id: "a", volume: 1 })] },
  ];
  base.version = "base";
  // Case 1: cut 5.0–7.6 s (2.6 s) out, with an audio crossfade midpoint 40 us before 5.0.
  const headFade = emptyTimeline("p");
  headFade.version = "head-fade";
  headFade.tracks = [
    {
      ...makeTrack("video", "V2", "v2"),
      clips: [
        makeMediaClip("cam", 100, 105, 0, { id: "v_left", volume: 0 }),
        makeMediaClip("cam", 107.6, 120, 5, { id: "v_right", volume: 0 }),
      ],
    },
    { ...makeTrack("video", "Inset", "v4"), clips: [] },
    {
      ...makeTrack("audio", "Dialogue", "v2_dialogue"),
      clips: [
        makeMediaClip("cam", 100, 105.03329, 0, { id: "a_left", volume: 1, audioFadeOut: 0.06666 }),
        makeMediaClip("cam", 107.56663, 120, 5 - 0.03337, { id: "a_right", volume: 1, audioFadeIn: 0.06666 }),
      ],
    },
  ];
  const copyFade = reviewCopy(base, headFade, FPS)!;
  expect(copyFade).toBeDefined();
  // At t = 6.0 (inside the restored 5..7.6 s passage), v2 plays source 106 (not slipped -2.6 s to 103.4).
  expect(spans(copyFade, "v2")).toEqual([[0, 20, 100, 120]]);
  expect(spans(copyFade, "v2_dialogue")).toEqual([[0, 20, 100, 120]]);

  // Case 2: cut 5.0–7.6 s out cleanly on dialogue, with a camera inset on v4 starting 25 us before 5.0.
  // Before the fix, the 25 us overhang on the left side made the inset fill 5..7.6 s with 107.6..110.2 (2.6 s ahead).
  const headInset = emptyTimeline("p");
  headInset.version = "head-inset";
  headInset.tracks = [
    {
      ...makeTrack("video", "V2", "v2"),
      clips: [
        makeMediaClip("cam", 100, 105, 0, { id: "v_left", volume: 0 }),
        makeMediaClip("cam", 107.6, 120, 5, { id: "v_right", volume: 0 }),
      ],
    },
    {
      ...makeTrack("video", "Inset", "v4"),
      clips: [makeMediaClip("cam", 107.6, 115, 5 - 0.000025, { id: "inset", volume: 0 })],
    },
    {
      ...makeTrack("audio", "Dialogue", "v2_dialogue"),
      clips: [
        makeMediaClip("cam", 100, 105, 0, { id: "a_left", volume: 1 }),
        makeMediaClip("cam", 107.6, 120, 5, { id: "a_right", volume: 1 }),
      ],
    },
  ];
  const copyInset = reviewCopy(base, headInset, FPS)!;
  expect(copyInset).toBeDefined();
  expect(spans(copyInset, "v4")).toEqual([[5, 15, 105, 115]]);
  const insetAt6 = copyInset.tracks.find(t => t.id === "v4")!.clips.find(c => c.kind === "media" && c.timelineIn <= 6 && clipEnd(c) > 6)!;
  expect(insetAt6.kind === "media" && insetAt6.sourceIn + (6 - insetAt6.timelineIn)).toBeCloseTo(106, 3);
});
