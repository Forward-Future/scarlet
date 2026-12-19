import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, timelineFromKeepRanges } from "./builders.js";
import { replayJoinFades } from "./joinCrossfade.js";
import { leftOutJoins } from "./leftOut.js";
import { applyOps } from "./ops.js";
import { adjustCut, cutAdjustBounds, putBackCut } from "./putBack.js";
import { splitJoinOps } from "./splitJoin.js";
import { clipEnd, sourceAt, timelineDuration } from "./time.js";
import type { MediaClip, Timeline } from "./timelineSchema.js";

/** A screen recording under a camera recorded with it, the camera `offset` seconds ahead, with the camera's sound. */
function screenAndCamera(keep: Array<[number, number]>, { offset = 2, screenFrom = 0 } = {}): Timeline {
  const tl = emptyTimeline("p");
  const [v1, a1] = [tl.tracks[0]!, tl.tracks[1]!];
  const v2 = { ...v1, id: "v2", name: "Camera", clips: [] as MediaClip[] };
  tl.tracks.push(v2);
  let at = 0;
  keep.forEach(([start, end], i) => {
    if (i >= screenFrom) v1.clips.push(makeMediaClip("screen", start, end, at, { volume: 0 }));
    v2.clips.push(makeMediaClip("camera", start + offset, end + offset, at, { volume: 0 }));
    a1.clips.push(makeMediaClip("camera", start + offset, end + offset, at));
    at += end - start;
  });
  return tl;
}

/** Pieces of one recording played one after another, each as [from, to] in the recording and how it plays. */
function pieces(...played: Array<[number, number, Partial<MediaClip>?]>): Timeline {
  const tl = emptyTimeline("p");
  let at = 0;
  tl.tracks[0]!.clips = played.map(([start, end, how], i) => {
    const clip = makeMediaClip("take", start, end, at, { id: `c${i}`, ...how });
    at = clipEnd(clip);
    return clip;
  });
  return tl;
}

/** What each second of the picture plays, from its middle: the moment of the recording, or the frame it holds. */
const seconds = (tl: Timeline) => Array.from({ length: Math.round(timelineDuration(tl)) }, (_, i) => {
  const clip = (tl.tracks[0]!.clips as MediaClip[]).find(c => c.timelineIn <= i + 0.5 && clipEnd(c) > i + 0.5);
  return clip && Math.round(sourceAt(clip, i + 0.5) * 100) / 100;
});
/** The middle of each second from one to another. */
const from = (start: number, end: number) => Array.from({ length: end - start }, (_, i) => start + i + 0.5);

describe("leftOutJoins", () => {
  const empty = emptyTimeline("p");

  it("checks all uses of a recording, including a long take that surrounds shorter repeats", () => {
    const built = timelineFromKeepRanges("p", "m", [
      { start: 0, end: 30 }, { start: 5, end: 6 }, { start: 15, end: 18 }, { start: 35, end: 40 },
    ]);
    // The first take covers the apparent gaps at 5 and 15. The only unused footage is 30–35.
    const found = leftOutJoins(empty, built)!;
    expect(found.joins).toEqual([{ at: 34, removed: { start: 34, end: 39 } }]);
    expect((found.original.tracks[0]!.clips.at(-1) as MediaClip).sourceIn).toBe(30);
  });

  it("keeps a half-frame edge distinct from footage that runs through a join", () => {
    const built = timelineFromKeepRanges("p", "m", [
      { start: 0, end: 10 }, { start: 2, end: 3 }, { start: 10.015625, end: 13 },
    ]);
    expect(leftOutJoins(empty, built, 32)).toBeNull();
    expect(leftOutJoins(empty, built, 60)?.joins).toEqual([{ at: 11, removed: { start: 11, end: 11.015625 } }]);
  });

  it("opens a long assembly in the same exact clock as opening the last join first", () => {
    const ranges = Array.from({ length: 120 }, (_, i) => ({ start: i * 2 + 0.13, end: i * 2 + 1.7 }));
    const built = timelineFromKeepRanges("p", "m", ranges);
    const clips = built.tracks[0]!.clips as MediaClip[];
    const found = leftOutJoins(empty, built, 30, new Map([["m", 240]]))!;
    expect(found.joins).toHaveLength(121);
    const expected = clips.map((clip, i) => {
      let at = clip.timelineIn;
      for (let j = i; j > 0; j--) at += ranges[j]!.start - ranges[j - 1]!.end;
      return { ...clip, timelineIn: i ? at + 0.13 : 0, sourceIn: i ? clip.sourceIn : 0,
        sourceOut: clip.sourceOut + ((ranges[i + 1]?.start ?? 240) - clip.sourceOut) };
    });
    expect(found.original.tracks[0]!.clips).toEqual(expected);
    expect(clips[0]!.sourceIn).toBe(0.13);
  });

  it("reads the footage a version built from pieces of two recordings left out between them", () => {
    const built = screenAndCamera([[10, 20], [25, 40], [40, 50], [80, 90]]);
    const found = leftOutJoins(empty, built)!;
    // The start of the recording, then each join, in the clock of the version that plays them all. A split that
    // keeps every frame (40) is no join.
    expect(found.joins).toEqual([
      { at: 0, removed: { start: 0, end: 10 } },
      { at: 10, removed: { start: 20, end: 25 } },
      { at: 35, removed: { start: 50, end: 80 } },
    ]);
    expect(timelineDuration(found.original)).toBeCloseTo(90);
    for (const track of found.original.tracks) {
      const clips = track.clips as MediaClip[];
      // Each track plays its own recording straight through, the camera still two seconds ahead.
      const ahead = clips[0]!.mediaId === "camera" ? 2 : 0;
      expect(clips[0]!.sourceIn).toBeCloseTo(ahead);
      for (const clip of clips) expect(clip.sourceIn - clip.timelineIn).toBeCloseTo(ahead);
      for (let i = 1; i < clips.length; i++) expect(clips[i]!.timelineIn).toBeCloseTo(clipEnd(clips[i - 1]!));
    }
  });

  it("reads the end of the recording a whole first cut didn't use, given the recordings' lengths", () => {
    // Matt's talking head was cut from 28 minutes to 15 from the pieces to keep, and the 1:56 after his last line was
    // never on a timeline (2026-11-23). A version built in parts has more to come, so only a first cut is read so.
    const built = screenAndCamera([[10, 20], [25, 40]]);
    const lengths = new Map([["screen", 100], ["camera", 102]]);
    const found = leftOutJoins(empty, built, 30, lengths)!;
    expect(found.joins).toEqual([
      { at: 0, removed: { start: 0, end: 10 } },
      { at: 10, removed: { start: 20, end: 25 } },
      { at: 25, removed: { start: 40, end: 100 } },
    ]);
    // The version that plays it all runs to the end of the recording, each track still in sync with itself.
    expect(timelineDuration(found.original)).toBeCloseTo(100);
    for (const track of found.original.tracks) for (const clip of track.clips as MediaClip[]) expect(clip.sourceIn - clip.timelineIn).toBeCloseTo(clip.mediaId === "camera" ? 2 : 0);
    expect(leftOutJoins(empty, built)!.joins).toHaveLength(2);
    expect(leftOutJoins(built, screenAndCamera([[10, 20], [25, 40], [60, 70]]), 30, lengths)!.joins).toEqual([{ at: 25, removed: { start: 25, end: 45 } }]);
  });

  it("takes a join whose sound is a millisecond off its picture for the join it already was", () => {
    // Picture sync moved the picture of Matt's talking head and gave its sound a track of its own, the pieces a
    // millisecond or two apart or overlapping. Where they no longer met, the picture's join read as footage newly left
    // out: 5 cuts and 44 s that save never made (2026-11-23).
    const cut = timelineFromKeepRanges("p", "take", [{ start: 10, end: 20 }, { start: 25, end: 40 }, { start: 50, end: 60 }]);
    const synced: Timeline = { ...cut, tracks: [
      { ...cut.tracks[0]!, clips: (cut.tracks[0]!.clips as MediaClip[]).map(c => ({ ...c, sourceIn: c.sourceIn + 0.16, sourceOut: c.sourceOut + 0.16, volume: 0 })) },
      cut.tracks[1]!,
      { ...cut.tracks[1]!, id: "v1_dialogue", clips: (cut.tracks[0]!.clips as MediaClip[]).map((c, i) => ({ ...c, id: `${c.id}_audio`, timelineIn: c.timelineIn + [0, 0.0015, -0.0012][i]! })) },
    ] };
    expect(leftOutJoins(cut, synced)).toBeNull();
  });

  it("leaves a cut the video already had to the save that made it when its sound is led or trailed", () => {
    // A J cut starts the next line's sound before its picture, and an L cut lets the last line's carry on after it: the
    // sound joins somewhere else, over the footage the first request cut.
    const media = [{ id: "talk", kind: "video" as const, hasAudio: true, duration: 60 }];
    const whole = timelineFromKeepRanges("p", "talk", [{ start: 0, end: 60 }]);
    const cut = timelineFromKeepRanges("p", "talk", [{ start: 0, end: 10 }, { start: 13, end: 60 }]);
    const split = (tl: Timeline, shift: number) => applyOps(tl, splitJoinOps(tl, media, 30, [{ at: 10, shift }]).ops);
    for (const shift of [-0.5, 0.5]) {
      const led = split(cut, shift);
      expect(leftOutJoins(cut, led), `${shift}`).toBeNull();
      expect(leftOutJoins(led, split(led, shift * 2)), `${shift}, then further`).toBeNull();
      // Cut and split in one save, it is one cut, and picture and sound both play through it where it was.
      const found = leftOutJoins(whole, led)!;
      expect(found.joins, `${shift}, with the cut`).toEqual([{ at: 10, removed: { start: 10, end: 13 } }]);
      expect(timelineDuration(found.original)).toBeCloseTo(60);
      for (const { clips } of found.original.tracks.filter(t => t.clips.length)) {
        for (const clip of clips as MediaClip[]) expect(clip.sourceIn).toBeCloseTo(clip.timelineIn);
        for (let i = 1; i < clips.length; i++) expect(clips[i]!.timelineIn).toBeCloseTo(clipEnd(clips[i - 1]!));
      }
    }
    // At 29.97 frames a second no frame starts on a whole millisecond, and the same moment reached two ways can round either way.
    const fps = 30000 / 1001, broadcast = timelineFromKeepRanges("p", "talk", [{ start: 0, end: 464 / fps }, { start: 525 / fps, end: 725 / fps }]);
    const trailed = applyOps(broadcast, splitJoinOps(broadcast, media, fps, [{ at: 464 / fps, shift: 7 / fps }]).ops);
    expect(leftOutJoins(broadcast, trailed, fps)).toBeNull();
  });

  it("measures the footage left out beside a held frame, and plays it there", () => {
    const hold = { freezeFrame: true };
    // The frame at 10 s stands for 3 s and the 10 s after it are cut.
    const found = leftOutJoins(empty, pieces([0, 10], [10, 13, hold], [20, 30]))!;
    expect(found.joins).toEqual([{ at: 13, removed: { start: 13, end: 23 } }]);
    expect(seconds(found.original)).toEqual([...from(0, 10), 10, 10, 10, ...from(10, 30)]);
    // However long it stands, and whichever side of the cut its frame is from.
    expect(leftOutJoins(empty, pieces([0, 10], [10, 13, hold], [12, 30]))!.joins).toEqual([{ at: 13, removed: { start: 13, end: 15 } }]);
    const next = leftOutJoins(empty, pieces([0, 10], [20, 23, hold], [20, 30]))!;
    expect(next.joins).toEqual([{ at: 10, removed: { start: 10, end: 20 } }]);
    expect(seconds(next.original)).toEqual([...from(0, 20), 20, 20, 20, ...from(20, 30)]);
    // A frame held where nothing was cut, or at a cut the video already had, leaves nothing out.
    expect(leftOutJoins(empty, pieces([0, 10], [10, 13, hold], [10, 30]))).toBeNull();
    expect(leftOutJoins(pieces([0, 10], [20, 30]), pieces([0, 10], [10, 13, hold], [20, 30]))).toBeNull();
    expect(leftOutJoins(pieces([0, 10], [20, 30]), pieces([0, 10], [10 - 1 / 30, 13, hold], [20, 30]))).toBeNull();
  });

  it("takes a frame held in place of the footage it stands over for no cut, and counts one after it from there", () => {
    const hold = { freezeFrame: true };
    // The picture stands still for the 3 s after 10, and the video goes on from where it had got to.
    const frozen = pieces([0, 10], [10, 13, hold], [13, 40]);
    expect(leftOutJoins(empty, frozen)).toBeNull();
    expect(leftOutJoins(pieces([0, 40]), frozen)).toBeNull();
    // Its frame can be from a moment before, and it can stand right up to a cut the video already had, on from it, or to the end.
    expect(leftOutJoins(empty, pieces([0, 10], [9, 12, hold], [13, 40]))).toBeNull();
    expect(leftOutJoins(pieces([0, 13], [20, 40]), pieces([0, 10], [10, 13, hold], [20, 40]))).toBeNull();
    expect(leftOutJoins(pieces([0, 10], [20, 40]), pieces([0, 10], [20, 23, hold], [23, 40]))).toBeNull();
    expect(leftOutJoins(empty, pieces([0, 57], [57, 60, hold]), 30, new Map([["take", 60]]))).toBeNull();
    expect(leftOutJoins(frozen, pieces([0, 10], [10, 13, hold], [23, 40]))!.joins).toEqual([{ at: 13, removed: { start: 13, end: 23 } }]);
    // The sound ran on under it: it had got to 13 s where both were cut to 20 s.
    const under = pieces([0, 10, { volume: 0 }], [10, 13, { ...hold, volume: 0 }], [20, 40, { volume: 0 }]);
    under.tracks[1]!.clips = [makeMediaClip("take", 0, 13, 0), makeMediaClip("take", 20, 40, 13)];
    const { original, joins } = leftOutJoins(empty, under)!;
    expect(joins).toEqual([{ at: 13, removed: { start: 13, end: 20 } }]);
    expect(seconds(original)).toEqual([...from(0, 10), 10, 10, 10, ...from(13, 40)]);
    expect((original.tracks[1]!.clips as MediaClip[]).map(c => [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 0, 20], [20, 20, 40]]);
  });

  it("puts the footage back after a held frame or a piece that runs backwards, and leaves that as it is", () => {
    const built = [pieces([0, 10], [10, 13, { freezeFrame: true }], [20, 30]), pieces([0, 5], [5, 10, { reverse: true }], [20, 30]),
      // Two frames held, and the footage between them left out: it is a piece of its own.
      pieces([0, 10], [10, 12, { freezeFrame: true }], [20, 22, { freezeFrame: true }], [20, 30])];
    for (const after of built) {
      const { original, joins: [cut] } = leftOutJoins(empty, after)!;
      const { start, end } = cut!.removed;
      expect(seconds(putBackCut(after, cut!.at, end - start, 30, { timeline: original, start })!)).toEqual(seconds(original));
    }
    // The version from before the save that held the frame and cut plays it all in one shot, after an older cut or not.
    const saves: Array<[Timeline, number, Timeline, number]> = [[pieces([0, 30]), 10, built[0]!, 13], [pieces([0, 8], [10, 30]), 8, pieces([0, 8], [10, 13, { freezeFrame: true }], [20, 30]), 11]];
    for (const [before, start, after, at] of saves) {
      expect(seconds(putBackCut(after, at, 10, 30, { timeline: before, start })!)).toEqual([...seconds(after).slice(0, at), ...from(10, 30)]);
    }
    // One made after the frame was held goes back too: the version it was made on says how much it took.
    const held = pieces([0, 10], [10, 13, { freezeFrame: true }], [10, 40]), after = applyOps(held, [{ op: "rippleDelete", start: 13, end: 23 }]);
    expect(seconds(putBackCut(after, 13, 10, 30, { timeline: held, start: 13 })!)).toEqual(seconds(held));
    // The end of the cut moves over all of the footage after the frame, and its start only shortens the frame.
    expect(cutAdjustBounds(built[0]!, 13, 10, 30)).toMatchObject({ maxStartDelta: 0, minEndDelta: -10 });
    expect(seconds(adjustCut(built[0]!, 13, 10, 0, -8, 30)!)).toEqual([...from(0, 10), 10, 10, 10, ...from(12, 30)]);
  });

  it("puts no footage back after a held frame without the sound that stopped while it stood", () => {
    // The voice, on a track of its own, has nothing before the join to say how much of it was cut there.
    const apart = pieces([0, 10, { volume: 0 }], [10, 13, { freezeFrame: true, volume: 0 }], [20, 30, { volume: 0 }]);
    apart.tracks[1]!.clips = [makeMediaClip("voice", 0, 10, 0), makeMediaClip("voice", 20, 30, 13)];
    expect(cutAdjustBounds(apart, 13, 10, 30)).toMatchObject({ maxStartDelta: 0, minEndDelta: 0 });
    expect(adjustCut(apart, 13, 10, 0, -1, 30)).toBeUndefined();
    // More of both can still be cut.
    const shorter = adjustCut(apart, 13, 10, 0, 1, 30)!;
    expect(shorter.tracks.slice(0, 2).map(t => (t.clips as MediaClip[]).at(-1)!).map(c => [c.timelineIn, c.sourceIn, clipEnd(c)])).toEqual([[13, 21, 22], [13, 21, 22]]);
    // The version it was cut from says which sound was cut: the voice, and none of music that only comes in after the footage.
    const whole = pieces([0, 10, { volume: 0 }], [10, 13, { freezeFrame: true, volume: 0 }], [10, 30, { volume: 0 }]), scored = structuredClone(apart);
    whole.tracks[1]!.clips = [makeMediaClip("voice", 0, 10, 0), makeMediaClip("voice", 10, 30, 13)];
    expect(cutAdjustBounds(apart, 13, 10, 30, undefined, { original: { timeline: whole, start: 13 } })).toMatchObject({ minEndDelta: 0 });
    whole.tracks[1]!.clips = [makeMediaClip("song", 0, 10, 23)];
    scored.tracks[1]!.clips = [makeMediaClip("song", 0, 10, 13)];
    expect(cutAdjustBounds(scored, 13, 10, 30, undefined, { original: { timeline: whole, start: 13 } })).toMatchObject({ minEndDelta: -10 });
  });

  it("plays the sound left out before and after a held frame where it is on a track of its own", () => {
    const after = pieces([2, 10, { volume: 0 }], [15, 18, { freezeFrame: true, volume: 0 }], [25, 40, { volume: 0 }]);
    // It stops while the frame stands.
    after.tracks[1]!.clips = [makeMediaClip("take", 2, 10, 0), makeMediaClip("take", 25, 40, 11)];
    const { original, joins } = leftOutJoins(empty, after)!;
    expect(joins).toEqual([{ at: 0, removed: { start: 0, end: 2 } }, { at: 8, removed: { start: 10, end: 15 } }, { at: 11, removed: { start: 18, end: 28 } }]);
    expect((original.tracks[1]!.clips as MediaClip[]).map(c => [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 0, 15], [18, 15, 40]]);
    // As much of a separate microphone's, which started 5 s before the camera, wherever it plays in step with the picture.
    const mic = (...clips: MediaClip[]) => { const tl = structuredClone(after); tl.tracks[1]!.clips = clips; return leftOutJoins(empty, tl)!; };
    const apart = mic(makeMediaClip("mic", 7, 15, 0), makeMediaClip("mic", 30, 45, 11));
    expect(apart.joins).toEqual(joins);
    expect((apart.original.tracks[1]!.clips as MediaClip[]).map(c => [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 5, 20], [18, 20, 45]]);
    // Music that stops while the frame stands and goes on from there after it lost nothing.
    const song = mic(makeMediaClip("song", 0, 6, 2), makeMediaClip("song", 6, 21, 11));
    expect(song.joins).toEqual(joins);
    expect((song.original.tracks[1]!.clips as MediaClip[]).map(c => [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[4, 0, 6], [28, 6, 21]]);
  });

  it("plays the start and end of a recording left out beside a held frame, which can't run on into them", () => {
    const hold = { freezeFrame: true };
    const found = leftOutJoins(empty, pieces([5, 8, hold], [5, 20], [20, 23, hold]), 30, new Map([["take", 30]]))!;
    expect(found.joins).toEqual([{ at: 0, removed: { start: 0, end: 5 } }, { at: 21, removed: { start: 26, end: 36 } }]);
    expect(seconds(found.original)).toEqual([...from(0, 5), 5, 5, 5, ...from(5, 20), 20, 20, 20, ...from(20, 30)]);
    // Between two held frames neither side can.
    const both = leftOutJoins(empty, pieces([0, 10], [10, 12, hold], [20, 22, hold], [20, 30]))!;
    expect(both.joins).toEqual([{ at: 12, removed: { start: 12, end: 22 } }]);
    expect(seconds(both.original)).toEqual([...from(0, 10), 10, 10, ...from(10, 20), 20, 20, ...from(20, 30)]);
  });

  it("plays what was left out after a piece that runs backwards or changes speed forwards, at its own speed", () => {
    const backwards = leftOutJoins(empty, pieces([0, 5], [5, 10, { reverse: true }], [20, 30]))!;
    expect(backwards.joins).toEqual([{ at: 10, removed: { start: 10, end: 20 } }]);
    expect(seconds(backwards.original)).toEqual([...from(0, 5), ...from(5, 10).reverse(), ...from(10, 30)]);
    const built = pieces([0, 12, { speedKeyframes: [{ time: 0, speed: 1, ease: "hold" }, { time: 4, speed: 2, ease: "linear" }] }], [22, 30]);
    const faster = leftOutJoins(empty, built)!;
    expect(faster.joins).toEqual([{ at: 8, removed: { start: 8, end: 18 } }]);
    expect(seconds(faster.original)).toEqual([...seconds(built).slice(0, 8), ...from(12, 30)]);
  });

  it("shows footage left out once when the piece after it starts two pieces of the video", () => {
    // The video opens on a line from later in the talk, which plays again in its place after the pause cut before it.
    const found = leftOutJoins(empty, timelineFromKeepRanges("p", "m", [{ start: 300, end: 308 }, { start: 0, end: 290 }, { start: 300, end: 600 }]),
      30, new Map([["m", 600]]))!;
    expect(found.joins).toEqual([{ at: 298, removed: { start: 298, end: 308 } }]);
    // Where neither follows the footage before it, it is at the first of them: the start of the talk, never played.
    const opening = leftOutJoins(empty, timelineFromKeepRanges("p", "m", [{ start: 5, end: 8 }, { start: 5, end: 30 }]))!;
    expect(opening.joins).toEqual([{ at: 0, removed: { start: 0, end: 5 } }]);
  });

  it("leaves a join an earlier version already had to that version", () => {
    const first = screenAndCamera([[10, 20], [25, 40]]);
    const next = screenAndCamera([[10, 20], [25, 40], [60, 70]]);
    expect(leftOutJoins(first, next)!.joins).toEqual([{ at: 25, removed: { start: 25, end: 45 } }]);
    expect(leftOutJoins(next, next)).toBeNull();
  });

  it("finds nothing left out by a screen and an inset laid over a camera already cut where they join", () => {
    // The camera is cut first. The demo then lays the screen and a camera inset over it, piece by piece, following those
    // cuts: the screen recorded with the camera skips the same stretches, and nothing more comes out.
    const cut = screenAndCamera([[10, 20], [25, 40], [60, 70]], { offset: 0 });
    const camera = cut.tracks[2]!;
    const before: Timeline = { ...cut, tracks: [cut.tracks[1]!, camera] };
    const inset = { ...camera, id: "inset", clips: camera.clips.map(c => ({ ...c, id: `${c.id}_inset` })) };
    const framed: Timeline = { ...cut, tracks: [cut.tracks[1]!, camera, cut.tracks[0]!, inset] };
    expect(leftOutJoins(before, framed)).toBeNull();
    // Without the camera's cuts there before, the same pieces left the footage between them out.
    expect(leftOutJoins(empty, framed)!.joins.map(j => j.at)).toEqual([0, 10, 25]);
  });

  it("opens the join on a track that plays through it or has nothing there", () => {
    // The screen comes in at the third piece, and a title holds across the first join.
    const built = screenAndCamera([[0, 10], [14, 20], [30, 40]], { screenFrom: 2, offset: 0 });
    built.tracks.push({ ...built.tracks[0]!, id: "v3", clips: [makeMediaClip("title", 0, 12, 4)] });
    const found = leftOutJoins(empty, built)!;
    expect(found.joins).toEqual([{ at: 10, removed: { start: 10, end: 14 } }, { at: 16, removed: { start: 20, end: 30 } }]);
    const screen = found.original.tracks[0]!.clips as MediaClip[];
    expect(screen.map(c => [c.timelineIn, c.sourceIn])).toEqual([[30, 30]]);
    const title = found.original.tracks.at(-1)!.clips as MediaClip[];
    expect(title.map(c => [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[4, 0, 10], [14, 6, 12]]);
  });

  it("leaves out only the footage a first cut built in a new order never plays", () => {
    // Matt's first cut put the intro he recorded again at 18:55 in front of the talk it was for, and the 18:55 before it
    // was shown as one cut although all but a couple of minutes of it played straight after (2026-11-23).
    const built = timelineFromKeepRanges("p", "m", [{ start: 50, end: 60 }, { start: 10, end: 20 }, { start: 30, end: 45 }, { start: 70, end: 80 }]);
    const lengths = new Map([["m", 100]]);
    const found = leftOutJoins(empty, built, 30, lengths)!;
    // 20..30 before the first piece, the start of the recording before the step back to 10, 20..30 is played, 45..50
    // before the moved piece is never played, and the end of the recording.
    expect(found.joins).toEqual([
      { at: 0, removed: { start: 0, end: 5 } },
      { at: 10, removed: { start: 15, end: 25 } },
      { at: 20, removed: { start: 35, end: 45 } },
      { at: 35, removed: { start: 60, end: 70 } },
      { at: 45, removed: { start: 80, end: 100 } },
    ]);
    // Every second left out is footage the cut never plays, each shown once.
    const removed = found.joins.reduce((sum, j) => sum + j.removed.end - j.removed.start, 0);
    expect(removed).toBeCloseTo(100 - 45);
    expect(timelineDuration(found.original)).toBeCloseTo(100);
    const clips = found.original.tracks[0]!.clips as MediaClip[];
    expect(clips.map(c => [c.timelineIn, c.sourceIn, c.sourceOut])).toEqual([[0, 45, 60], [15, 0, 30], [45, 30, 45], [60, 60, 100]]);
  });

  it("finds nothing left out where footage was rearranged, repeated or cut differently on each track", () => {
    const whole = timelineFromKeepRanges("p", "m", [{ start: 0, end: 100 }]);
    expect(leftOutJoins(whole, timelineFromKeepRanges("p", "m", [{ start: 0, end: 60 }, { start: 30, end: 100 }]))).toBeNull();
    const uneven = screenAndCamera([[0, 10], [14, 20]]);
    (uneven.tracks[0]!.clips[1] as MediaClip).sourceIn = 12;
    (uneven.tracks[0]!.clips[1] as MediaClip).sourceOut = 18;
    expect(leftOutJoins(whole, uneven)).toBeNull();
  });

  it("keeps sound in sync across a crossfaded join when opening the footage it left out", () => {
    // Two cuts with centered audio crossfades; the second cut is then extended 2 s earlier and crossfaded again.
    const before = replayJoinFades(
      screenAndCamera([[10, 20], [25, 42], [48, 60]], { offset: 2 }),
      [{ at: 10, trackId: "a1" }, { at: 27, trackId: "a1" }],
      0.0667,
    );
    const after = replayJoinFades(
      screenAndCamera([[10, 20], [25, 40], [48, 60]], { offset: 2 }),
      [{ at: 10, trackId: "a1" }, { at: 25, trackId: "a1" }],
      0.0667,
    );
    const found = leftOutJoins(before, after, 30)!;
    // Only the extended join at 25 s is new (the whole 8 s stretch 40..48 left out there); 10 s was already cut.
    expect(found.joins).toEqual([{ at: 25, removed: { start: 25, end: 33 } }]);
    expect(timelineDuration(found.original)).toBeCloseTo(45);

    const video = found.original.tracks[2]!.clips as MediaClip[];
    const audio = found.original.tracks[1]!.clips as MediaClip[];
    expect(audio).toHaveLength(3);
    expect(audio.map(c => c.id).some(id => id.includes("_after"))).toBe(false);
    // The opened join at 25..33 s plays straight through in sync with the camera, with its crossfade cleared.
    expect(audio[1]!.timelineIn).toBeCloseTo(10 - 0.0667 / 2);
    expect(clipEnd(audio[1]!)).toBeCloseTo(33);
    expect(audio[1]!.sourceOut).toBeCloseTo(50);
    expect(audio[1]!.audioFadeOut).toBe(0);
    expect(audio[2]!.timelineIn).toBeCloseTo(33);
    expect(audio[2]!.sourceIn).toBeCloseTo(50);
    expect(audio[2]!.audioFadeIn).toBe(0);
    // The untouched cut at 10 s keeps its crossfade.
    expect(audio[0]!.audioFadeOut).toBeCloseTo(0.0667);
    expect(audio[1]!.audioFadeIn).toBeCloseTo(0.0667);
    // Every clip on the audio track stays in exact sync with its camera clip (no 8 s slip across 25..33 s).
    for (let i = 0; i < audio.length; i++) {
      expect(audio[i]!.sourceIn - audio[i]!.timelineIn).toBeCloseTo(video[i]!.sourceIn - video[i]!.timelineIn);
    }
  });

  it("reads the footage actually removed when an overlay already had a timeline gap there", () => {
    const before = screenAndCamera([[0, 15]], { offset: 0 });
    const overlay = before.tracks[0]!;
    overlay.clips = [makeMediaClip("screen", 0, 5, 0), makeMediaClip("screen", 10, 15, 10)];
    const after = screenAndCamera([[0, 5], [10, 15]], { offset: 0 });
    const restored = leftOutJoins(before, after)!;
    expect(restored.joins).toEqual([{ at: 5, removed: { start: 5, end: 10 } }]);
    expect(restored.original.tracks[0]!.clips.map(c => [c.timelineIn, clipEnd(c)])).toEqual([[0, 5], [10, 15]]);
    expect(clipEnd(restored.original.tracks[2]!.clips[0]!)).toBe(10);
  });

  it("finds nothing left out when an existing later segment is moved earlier on the timeline", () => {
    // Moving a sponsor segue from the end (270..295, after a 140 s unused stretch 130..270 that `before` already
    // never played) up to right after 20 s creates a new pair (20, 270) without cutting any footage (2026-12-01).
    const before = screenAndCamera([[0, 20], [20, 50], [100, 130], [270, 280], [285, 295]]);
    const moved = screenAndCamera([[0, 20], [270, 280], [285, 295], [20, 50], [100, 130]]);
    expect(leftOutJoins(before, moved)).toBeNull();
    // Swapping two existing clips leaves nothing out either.
    const swapped = screenAndCamera([[0, 20], [100, 130], [20, 50], [270, 280], [285, 295]]);
    expect(leftOutJoins(before, swapped)).toBeNull();
    // Moving a clip AND trimming 2 s that `before` played off its start still reports the removed footage.
    const movedAndTrimmed = screenAndCamera([[0, 20], [272, 280], [285, 295], [20, 50], [100, 130]]);
    expect(leftOutJoins(before, movedAndTrimmed)!.joins).toEqual([{ at: 20, removed: { start: 20, end: 22 } }]);
  });

  it("opens multiple adjacent crossfaded joins in sync and treats already-crossfaded joins as known", () => {
    const plain = screenAndCamera([[10, 20], [25, 40], [50, 60]], { offset: 2 });
    const faded = replayJoinFades(plain, [{ at: 10, trackId: "a1" }, { at: 25, trackId: "a1" }], 0.0667);
    // Adding crossfades to cuts `before` already had leaves nothing new out.
    expect(leftOutJoins(plain, faded, 30)).toBeNull();
    // Nudging a video clip at a join `before`'s crossfaded dialogue already had leaves nothing new out.
    const nudged = structuredClone(faded);
    const v2Clip = nudged.tracks[2]!.clips[1] as MediaClip;
    v2Clip.sourceIn -= 0.05;
    v2Clip.sourceOut -= 0.05;
    expect(leftOutJoins(faded, nudged, 30)).toBeNull();
    // Building all pieces with crossfades from empty opens every join cleanly and in sync.
    const found = leftOutJoins(empty, faded, 30)!;
    expect(found.joins).toEqual([
      { at: 0, removed: { start: 0, end: 10 } },
      { at: 10, removed: { start: 20, end: 25 } },
      { at: 25, removed: { start: 40, end: 50 } },
    ]);
    const audio = found.original.tracks[1]!.clips as MediaClip[];
    expect(audio).toHaveLength(3);
    for (const clip of audio) {
      expect(clip.sourceIn - clip.timelineIn).toBeCloseTo(2);
      expect(clip.audioFadeIn).toBe(0);
      expect(clip.audioFadeOut).toBe(0);
    }
    for (let i = 1; i < audio.length; i++) expect(audio[i]!.timelineIn).toBeCloseTo(clipEnd(audio[i - 1]!));
  });
});
