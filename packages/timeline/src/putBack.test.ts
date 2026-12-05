import { expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { replayJoinFades } from "./joinCrossfade.js";
import { applyOps } from "./ops.js";
import { adjustCut, cutAdjustBounds, cutAdjustLock, putBackCut, putBackLooks, putBackMarkers, straightenJoinFades } from "./putBack.js";
import type { Timeline } from "./timelineSchema.js";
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
