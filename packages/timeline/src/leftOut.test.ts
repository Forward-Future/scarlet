import { describe, expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, timelineFromKeepRanges } from "./builders.js";
import { replayJoinFades } from "./joinCrossfade.js";
import { leftOutJoins } from "./leftOut.js";
import { clipEnd, timelineDuration } from "./time.js";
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
