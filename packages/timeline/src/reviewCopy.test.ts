import { expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { cutsLineUp, putBackPassages, reviewCopy, stillLeftOut } from "./reviewCopy.js";
import type { Clip, Timeline } from "./timelineSchema.js";
import { clipEnd, timelineDuration } from "./time.js";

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
      { word: "Hello", start: 0.4, end: 1.0 },
      { word: "world", start: cut1End + 0.5, end: cut1End + 1.5 },
      { word: "again", start: cut1End + 2.2, end: cut1End + 2.9 },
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
    expect(merged[0]!.words?.map(w => w.word)).toEqual(["Hello", "world", "again"]);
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
