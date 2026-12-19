import { describe, expect, it } from "vitest";
import {
  applyOps,
  assignSpots,
  canApproveSpots,
  changedSpots,
  clipEnd,
  clipsAt,
  indexClipsAt,
  independentCutSpots,
  independentClipSpots,
  diffTimelines,
  emptyTimeline,
  makeTimeMap,
  playedAtJoin,
  removedJoins,
  replacedStretches,
  makeMediaClip,
  makeTrack,
  crossfadeJoins,
  pictureSyncOps,
  splitJoinOps,
  planApply,
  putBackCut,
  rebaseOp,
  replayOps,
  timelineDuration,
  timelineFromKeepRanges,
  timelineToSource,
  type MediaAsset,
  type MediaClip,
  type Timeline,
  type TimelineOp,
} from "./index.js";

const P = "prj";
/** One 20 s take laid end to end on V1 (and its audio comes with it). */
const take = (): Timeline => timelineFromKeepRanges(P, "m1", [{ start: 0, end: 20 }]);

it("maps later markers through both a skipped cut and the cuts already on the timeline", () => {
  const base = take();
  const head = applyOps(base, [{ op: "rippleDelete", start: 1, end: 3 }]);
  const marker = (id: string, time: number): TimelineOp => ({
    op: "addMarker", marker: { id, time, kind: "note", text: id, resolved: false },
  });
  const ops: TimelineOp[] = [marker("first", 5), { op: "rippleDelete", start: 6, end: 9 }, marker("second", 10)];
  const replayed = replayOps(base, ops, head, i => i !== 1);
  expect(replayed.markers.map(m => [m.id, m.time])).toEqual([["first", 3], ["second", 11]]);
  expect(head.markers).toEqual([]);
});

it("preserves unrelated marker fields and refuses stale changes to the same field", () => {
  const base = take();
  base.markers.push({ id: "beat", time: 12, text: "First", kind: "note", resolved: false });
  const head = applyOps(base, [{ op: "updateMarker", markerId: "beat", patch: { text: "Approved" } }]);
  const approve = (op: TimelineOp) => planApply({ from: base, to: applyOps(base, [op]), head, ops: [op], changeRanges: [] });
  expect(approve({ op: "updateMarker", markerId: "beat", patch: { text: "Older proposal" } }).kind).toBe("conflict");
  expect(approve({ op: "removeMarker", markerId: "beat" }).kind).toBe("conflict");
  expect(approve({ op: "updateMarker", markerId: "beat", patch: { resolved: true } })).toMatchObject({
    kind: "rebased", timeline: { markers: [{ text: "Approved", resolved: true }] },
  });
});

it("conflicts when a pending marker edit targets footage that was cut", () => {
  const base = take();
  const marker = { id: "chapter", time: 1, kind: "chapter" as const, text: "Intro", resolved: false };
  base.markers.push(marker);
  const head = applyOps(base, [{ op: "rippleDelete", start: 6, end: 9 }]);
  const approve = (op: TimelineOp) => planApply({ from: base, to: applyOps(base, [op]), head, ops: [op], changeRanges: [] });
  for (const op of [
    { op: "addMarker", marker: { ...marker, id: "new", time: 8 } },
    { op: "addMarker", marker: { ...marker, id: "new", end: 8 } },
    { op: "updateMarker", markerId: marker.id, patch: { time: 6 } },
    { op: "updateMarker", markerId: marker.id, patch: { end: 8 } },
  ] as const) expect(approve(op).kind).toBe("conflict");
  expect(approve({ op: "updateMarker", markerId: marker.id, patch: { time: 9, end: 11 } })).toMatchObject({
    kind: "rebased", timeline: { markers: [{ time: 6, end: 8 }] },
  });
});

it("keeps marker starts and ends on the intended side of a new gap", () => {
  const base = take();
  const marker = { id: "beat", time: 8, end: 8, kind: "note" as const, text: "", resolved: false };
  base.markers.push(marker);
  const head = applyOps(base, [{ op: "rippleInsertGap", at: 8, duration: 5 }]);
  const approve = (op: TimelineOp) => planApply({ from: base, to: applyOps(base, [op]), head, ops: [op], changeRanges: [] });
  expect(approve({ op: "removeMarker", markerId: marker.id })).toMatchObject({ kind: "rebased", timeline: { markers: [] } });
  for (const [time, end, expectedTime, expectedEnd] of [[7, 8, 7, 8], [8, 8, 13, 13], [8, 9, 13, 14]] as const) {
    const plan = approve({ op: "addMarker", marker: { ...marker, id: "new", time, end } });
    expect(plan.kind).toBe("rebased");
    if (plan.kind === "rebased") expect(plan.timeline.markers.find(m => m.id === "new")).toMatchObject({ time: expectedTime, end: expectedEnd });
  }
});

it("keeps a marker's absolute time on a timeline with only a color card", () => {
  const base = take();
  base.tracks[0]!.clips = [{ id: "card", kind: "color", enabled: true, color: "red", opacity: 1, timelineIn: 0, timelineOut: 10 }];
  const head = applyOps(base, [{ op: "updateClip", clipId: "card", patch: { color: "blue" } }]);
  const op: TimelineOp = { op: "addMarker", marker: { id: "beat", time: 3, end: 6, kind: "note", text: "", resolved: false } };
  expect(planApply({ from: base, to: applyOps(base, [op]), head, ops: [op], changeRanges: [] })).toMatchObject({
    kind: "rebased", timeline: { markers: [{ time: 3, end: 6 }] },
  });
});

it("matches linear clip hits at cuts, gaps and nested overlaps in stored order", () => {
  const timeline = take();
  const track = makeTrack("video", "overlays");
  timeline.tracks.push(track);
  track.clips.push(makeMediaClip("m", 0, 4, 10), makeMediaClip("m", 3, 3.5, 2), makeMediaClip("m", 0, 20, 0));
  const at = indexClipsAt(timeline);
  for (const time of [0, 2, 2.5, 10, 12.5, 14, 20, 25]) expect(at(time)).toEqual(clipsAt(timeline, time));
});

/** Source time shown at timeline time t on V1. */
function sourceAt(tl: Timeline, t: number): number | null {
  const hit = clipsAt(tl, t).find((c) => c.track.id === "v1" && c.clip.kind === "media");
  return hit ? timelineToSource(hit.clip as MediaClip, t) : null;
}

function close(a: number | null, b: number) {
  expect(a).not.toBeNull();
  expect(Math.abs((a ?? 0) - b)).toBeLessThan(1e-6);
}

describe("removedJoins", () => {
  const whole = timelineFromKeepRanges("p", "m", [{ start: 0, end: 100 }]);

  it("finds each stretch a later version no longer plays, where its two sides now join", () => {
    const cut = timelineFromKeepRanges("p", "m", [{ start: 0, end: 10 }, { start: 12, end: 50 }, { start: 50.5, end: 100 }]);
    expect(removedJoins(whole, cut)).toEqual([
      { at: 10, removed: { start: 10, end: 12 } }, { at: 48, removed: { start: 50, end: 50.5 } }]);
    // A split that keeps every frame is no join, and neither is a version that changed nothing.
    expect(removedJoins(whole, timelineFromKeepRanges("p", "m", [{ start: 0, end: 40 }, { start: 40, end: 100 }]))).toEqual([]);
    expect(removedJoins(whole, whole)).toEqual([]);
  });

  it("finds footage trimmed off the start and the end", () => {
    expect(removedJoins(whole, timelineFromKeepRanges("p", "m", [{ start: 5, end: 95 }]))).toEqual([
      { at: 0, removed: { start: 0, end: 5 } }, { at: 90, removed: { start: 95, end: 100 } }]);
  });

  it("read the other way, finds the footage a later version put back", () => {
    const cut = timelineFromKeepRanges("p", "m", [{ start: 0, end: 10 }, { start: 12, end: 100 }]);
    const refined = timelineFromKeepRanges("p", "m", [{ start: 0, end: 10.5 }, { start: 12, end: 100 }]);
    expect(removedJoins(refined, cut)).toEqual([{ at: 10, removed: { start: 10, end: 10.5 } }]);
    // The join itself stayed, half a second shorter.
    expect(removedJoins(cut, refined)).toEqual([]);
  });

  it("ignores moved/reordered clips from the same recording and hidden backup tails in both directions", () => {
    const fps = 30;
    const assets: MediaAsset[] = [{ id: "cam", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 1000, hasAudio: true }];
    // Base timeline: section A (0..100), section B (120..520), sponsor segue (660..668) after an earlier cut,
    // with audio crossfades at joins and a stray hidden muted multicam tail clip sticking past the end.
    const cut = timelineFromKeepRanges("p", "cam", [
      { start: 0, end: 100 },
      { start: 120, end: 520 },
      { start: 660, end: 668 },
    ]);
    const before = crossfadeJoins(cut, assets, [100, 500], 2 / fps).timeline;
    before.tracks.push({
      id: "mc_2", kind: "video", name: "Screen backup", muted: true, hidden: true,
      clips: [
        makeMediaClip("scr", 0, 100, 0, { id: "mc_a", volume: 0 }),
        makeMediaClip("scr", 120, 520, 100, { id: "mc_b", volume: 0 }),
        makeMediaClip("scr", 660, 668, 500, { id: "mc_s", volume: 0 }),
        makeMediaClip("scr", 675, 680, 508, { id: "mc_tail", volume: 0 }),
      ],
    });
    // Move the sponsor segue (500..508) to 100..108, also removing the hidden mc_2 tail (508..513).
    const after = applyOps(before, [
      { op: "rippleDelete", start: 500, end: 513 },
      { op: "rippleInsertGap", at: 100, duration: 8 },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("cam", 660, 668, 100, { id: "sp_v1", volume: 0 }) },
      { op: "addClip", trackId: "v1_dialogue", clip: makeMediaClip("cam", 660, 668, 100, { id: "sp_a1", volume: 1 }) },
    ]);
    // Nothing visible or audible was removed, and nothing was newly put back.
    expect(removedJoins(before, after, fps)).toEqual([]);
    expect(removedJoins(after, before, fps)).toEqual([]);

    // Moving the segue while ALSO genuinely cutting 3 s (200..203) elsewhere reports only the 3 s cut.
    const movedAndCut = applyOps(after, [{ op: "rippleDelete", start: 208, end: 211 }]);
    expect(removedJoins(before, movedAndCut, fps)).toEqual([{ at: 208, removed: { start: 200, end: 203 } }]);
    expect(removedJoins(movedAndCut, before, fps)).toEqual([]);
  });

  it("still reports a removed duplicate clip when another copy of the same footage survives", () => {
    const twice: Timeline = {
      ...emptyTimeline("p"),
      tracks: [{
        id: "v1", kind: "video", name: "V1", muted: false, hidden: false,
        clips: [
          makeMediaClip("m", 0, 10, 0, { id: "first" }),
          makeMediaClip("m", 0, 10, 10, { id: "second" }),
        ],
      }],
    };
    const once: Timeline = {
      ...emptyTimeline("p"),
      tracks: [{
        id: "v1", kind: "video", name: "V1", muted: false, hidden: false,
        clips: [makeMediaClip("m", 0, 10, 0, { id: "second" })],
      }],
    };
    expect(removedJoins(twice, once, 30)).toEqual([{ at: 0, removed: { start: 0, end: 10 } }]);
  });
});

describe("playedAtJoin", () => {
  const whole = timelineFromKeepRanges("p", "m", [{ start: 0, end: 60 }]), footage = { start: 18, end: 28 };
  const cut = (tl: Timeline, start: number, end: number) => applyOps(tl, [{ op: "rippleDelete", start, end }]);
  // 20–26 s cut out, and then 2 s more either side.
  const first = cut(whole, 20, 26), head = cut(first, 18, 22);
  const either = [{ start: 18, end: 20, from: 18 }, { start: 26, end: 28, from: 20 }];

  it("reads what an earlier version still played where a cut is now, and where it played it", () => {
    expect(playedAtJoin(head, 18, first, whole, footage)).toEqual({ stretches: either, other: false });
    expect(playedAtJoin(head, 18, whole, whole, footage)).toEqual({ stretches: [{ ...footage, from: 18 }], other: false });
    expect(playedAtJoin(head, 18, head, whole, footage)).toEqual({ stretches: [], other: false });
    // Cut from the start of the video, and from its end.
    expect(playedAtJoin(cut(whole, 0, 5), 0, cut(whole, 0, 3), whole, { start: 0, end: 5 })).toEqual({ stretches: [{ start: 3, end: 5, from: 0 }], other: false });
    expect(playedAtJoin(cut(whole, 50, 60), 50, cut(whole, 55, 60), whole, { start: 50, end: 60 })).toEqual({ stretches: [{ start: 50, end: 55, from: 50 }], other: false });
    // A cut made shorter since: the earlier version didn't play all of the shot before it.
    expect(playedAtJoin(timelineFromKeepRanges("p", "m", [{ start: 0, end: 22 }, { start: 28, end: 60 }]), 22, first, whole, { start: 22, end: 28 }))
      .toEqual({ stretches: [{ start: 26, end: 28, from: 20 }], other: false });
  });

  it("leaves out the same words elsewhere, a layer over them and a recording that plays straight through", () => {
    const again = (tl: Timeline): Timeline => ({ ...tl, tracks: tl.tracks.map((t, i) => i ? t
      : { ...t, clips: [...t.clips, makeMediaClip("m", 15, 30, timelineDuration(tl), { id: "again" })] }) });
    expect(playedAtJoin(again(head), 18, again(first), again(whole), footage)).toEqual({ stretches: either, other: false });
    const charted = { ...whole, tracks: [...whole.tracks, { ...makeTrack("video", "Charts", "v9"), clips: [makeMediaClip("chart", 0, 2, 18.5, { volume: 0 })] }] };
    expect(playedAtJoin(head, 18, first, charted, footage)).toEqual({ stretches: either, other: false });
    const through = (tl: Timeline): Timeline => ({ ...tl, tracks: [{ ...makeTrack("video", "Screen", "v0"),
      clips: [makeMediaClip("screen", 0, timelineDuration(tl), 0, { volume: 0 })] }, ...tl.tracks] });
    expect(playedAtJoin(through(head), 18, through(first), through(whole), footage)).toEqual({ stretches: either, other: false });
  });

  it("says when something the footage doesn't have was there too", () => {
    for (const card of [makeMediaClip("card", 0, 2, 20, { volume: 0 }), { id: "card", kind: "color" as const, color: "#000000", timelineIn: 20, timelineOut: 22, enabled: true }]) {
      const carded = applyOps(first, [{ op: "rippleInsertGap", at: 20, duration: 2 }, { op: "addClip", trackId: "v1", clip: card }]);
      expect(playedAtJoin(cut(carded, 18, 24), 18, carded, whole, footage), card.kind).toEqual({ stretches: [either[0], { ...either[1], from: 22 }], other: true });
    }
  });
});

describe("replacedStretches", () => {
  it("finds a take put in place of another, with the stretch it replaced, and not footage put back or trimmed", () => {
    const first = timelineFromKeepRanges("p", "m", [{ start: 10, end: 18 }, { start: 30, end: 100 }]);
    const swapped = timelineFromKeepRanges("p", "m", [{ start: 200, end: 207 }, { start: 30, end: 100 }]);
    expect(replacedStretches(first, swapped)).toEqual([{ after: { start: 0, end: 7 }, before: { start: 0, end: 8 } }]);
    // Between two kept passages too.
    const middle = timelineFromKeepRanges("p", "m", [{ start: 10, end: 18 }, { start: 200, end: 203 }, { start: 30, end: 100 }]);
    const tl = timelineFromKeepRanges("p", "m", [{ start: 10, end: 18 }, { start: 20, end: 24 }, { start: 30, end: 100 }]);
    expect(replacedStretches(tl, middle)).toEqual([{ after: { start: 8, end: 11 }, before: { start: 8, end: 12 } }]);
    // Put back where the earlier version joined its neighbours, or a join rolled, replaced nothing.
    const cut = timelineFromKeepRanges("p", "m", [{ start: 0, end: 10 }, { start: 12, end: 100 }]);
    expect(replacedStretches(cut, timelineFromKeepRanges("p", "m", [{ start: 0, end: 10.5 }, { start: 12, end: 100 }]))).toEqual([]);
    expect(replacedStretches(cut, timelineFromKeepRanges("p", "m", [{ start: 0, end: 10.5 }, { start: 11.5, end: 100 }]))).toEqual([]);
    expect(replacedStretches(cut, timelineFromKeepRanges("p", "m", [{ start: 0, end: 100 }]))).toEqual([]);
    expect(replacedStretches(cut, cut)).toEqual([]);
  });
});

describe("makeTimeMap", () => {
  it("preserves stored priority for overlapping occurrences and distinguishes both sides of a cut", () => {
    const before = take();
    const later = makeMediaClip("m1", 4, 8, 6, { id: "later" });
    const earlier = makeMediaClip("m1", 0, 8, 1, { id: "earlier" });
    before.tracks[0]!.clips = [later, earlier];
    const after = { ...before, tracks: [{ ...before.tracks[0]!, clips: [
      { ...earlier, timelineIn: 25 }, { ...later, timelineIn: 12 },
    ] }] };
    const map = makeTimeMap(before, after);
    close(map(7), 13);
    close(map(6, "left"), 30);
    close(map(6, "right"), 12);
    close(map(0), 24); // gap before the first clip
    close(map(12), 18); // gap after the last clip
  });

  it("follows the footage across a cut", () => {
    const before = take();
    const after = applyOps(before, [{ op: "rippleDelete", start: 5, end: 6 }]);
    const map = makeTimeMap(before, after);
    close(map(2), 2); // before the cut: unchanged
    close(map(10), 9); // after the cut: one second earlier
    expect(map(5.5)).toBeNull(); // inside the cut: gone
    const back = makeTimeMap(after, before);
    close(back(9), 10);
  });

  it("doesn't take footage that was cut for another place the same recording plays", () => {
    // One take, with the same whoosh at 10 s and at 40 s.
    const before = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 60 }]);
    before.tracks.push({ ...makeTrack("audio", "Sounds"), clips: [makeMediaClip("whoosh", 0, 2, 10, { id: "one" }), makeMediaClip("whoosh", 0, 2, 40, { id: "two" })] });
    const second = makeTimeMap(before, applyOps(before, [{ op: "rippleDelete", start: 39, end: 43 }]));
    expect(second(41)).toBeNull();
    close(second(11), 11);
    const first = makeTimeMap(before, applyOps(before, [{ op: "rippleDelete", start: 9, end: 13 }]));
    expect(first(11)).toBeNull();
    close(first(41), 37);
  });

  it("finds the end of a shot's footage where the next clip of the same shot begins", () => {
    const shots = (...pieces: Array<[id: string, start: number, end: number]>) => {
      const tl = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 60 }]);
      tl.tracks[0]!.clips = pieces.map(([id, start, end]) => makeMediaClip("m1", start, end, start, { id }));
      return tl;
    };
    // The piece in the middle has a name of its own, and its footage is the last clip's on the other video.
    const map = makeTimeMap(shots(["start", 0, 30], ["back", 30, 34], ["rest", 34, 60]), shots(["start", 0, 30], ["rest", 30, 60]));
    expect([map(30, "right"), map(32), map(34, "left"), map(34, "right"), map(40)]).toEqual([30, 32, 34, 34, 40]);
    // Between frames as well, less than half a frame inside either edge of that piece.
    const pieces = shots(["start", 0, 8], ["back", 8, 10], ["rest", 10, 60]);
    const [before, after] = [makeTimeMap(pieces, shots(["start", 0, 60])), makeTimeMap(pieces, shots(["start", 0, 8], ["rest", 8, 60]))];
    expect([8, 8.005, 8.016, 8.02].map(t => before(t, "left"))).toEqual([8, 8.005, 8.016, 8.02]);
    expect([9.98, 9.984, 9.995, 10].map(t => after(t, "right"))).toEqual([9.98, 9.984, 9.995, 10]);
  });

  it("stays anchored to the dialogue clock after a lip-sync picture shift, including across crossfaded clip edges", () => {
    const fps = 30;
    const frame = 1 / fps;
    // Three camera segments separated by earlier dialogue cuts, with 1-frame audio crossfade overhangs on v1_dialogue.
    const staged: Timeline = {
      ...emptyTimeline(P),
      tracks: [
        {
          id: "v1", kind: "video", name: "V1", muted: false, hidden: false,
          clips: [
            makeMediaClip("cam", 10, 20, 0, { id: "v_a", volume: 0 }),
            makeMediaClip("cam", 28, 29.7, 10, { id: "v_b", volume: 0 }),
            makeMediaClip("cam", 31, 41, 11.7, { id: "v_c", volume: 0 }),
          ],
        },
        {
          id: "v1_dialogue", kind: "audio", name: "V1 dialogue", muted: false, hidden: false,
          clips: [
            makeMediaClip("cam", 10, 20 + frame, 0, { id: "a_a", audioFadeOut: 2 * frame }),
            makeMediaClip("cam", 28 - frame, 29.7 + frame, 10 - frame, { id: "a_b", audioFadeIn: 2 * frame, audioFadeOut: 2 * frame }),
            makeMediaClip("cam", 31 - frame, 41, 11.7 - frame, { id: "a_c", audioFadeIn: 2 * frame }),
          ],
        },
      ],
    };
    const media: MediaAsset[] = [{ id: "cam", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 60, hasAudio: true }];
    // An earlier 1 s cut plus a 6-frame (+0.2 s) lip-sync shift of the camera picture.
    const cutEarlier = applyOps(staged, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const { ops: syncOps } = pictureSyncOps(cutEarlier, media, "cam", 0.2);
    const synced = applyOps(cutEarlier, syncOps);

    // Pure lip-sync must not report phantom cuts at clip joins, and maps every point to itself.
    expect(removedJoins(cutEarlier, synced, fps)).toEqual([]);
    const pureMap = makeTimeMap(cutEarlier, synced, fps);
    close(pureMap(5), 5);
    close(pureMap(10), 10);
    // changedSpots still detects the lip-synced video change without turning clip boundaries into cuts.
    const spots = changedSpots(cutEarlier, synced, { fps });
    expect(spots).toHaveLength(1);
    close(spots[0]!.after.start, 0);
    close(spots[0]!.before.start, 0);

    // Waiting cut spanning the standalone crossfaded clip (start 1 frame into v_a, end 1 frame into v_c)
    // must map cleanly by the unshifted voice track instead of mixing shifted video start with audio end.
    const map = makeTimeMap(staged, synced, fps);
    const standalone = rebaseOp({ op: "rippleDelete", start: 10 - frame, end: 11.7 + frame }, map, synced, 0, fps);
    expect(standalone).toMatchObject({ op: "rippleDelete" });
    if (standalone.op === "rippleDelete") {
      close(standalone.start, 9 - frame);
      close(standalone.end, 10.7 + frame);
    }

    // A waiting cut strictly inside a longer clip must also stay on the voice clock (not 6 frames early).
    const inside = rebaseOp({ op: "rippleDelete", start: 14, end: 16 }, map, synced, 0, fps);
    expect(inside).toMatchObject({ op: "rippleDelete" });
    if (inside.op === "rippleDelete") {
      close(inside.start, 13);
      close(inside.end, 15);
    }

    // Works when pictureSyncOps detaches sound from a video clip that previously played its own audio.
    const fresh = timelineFromKeepRanges(P, "cam", [{ start: 10, end: 30 }]);
    const detachedSynced = applyOps(fresh, pictureSyncOps(fresh, media, "cam", 0.2).ops);
    expect(removedJoins(fresh, detachedSynced, fps)).toEqual([]);
    close(makeTimeMap(fresh, detachedSynced, fps)(8), 8);
    close(makeTimeMap(detachedSynced, fresh, fps)(8), 8);
  });

  it("stays aligned across picture-sync shifts without creating ghost removals at cut edges", () => {
    const assets: MediaAsset[] = [{ id: "m1", kind: "video", name: "Cam", path: "cam.mp4", duration: 100, hasAudio: true }];
    // Start with a pre-existing cut at 30 s (removing 30..35) and an audio crossfade across it.
    const raw = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }, { start: 35, end: 100 }]);
    const faded = crossfadeJoins(raw, assets, [30], 0.067).timeline;
    // Apply a 12 s dialogue cut at 10..22, with its audio crossfade.
    const cut = crossfadeJoins(applyOps(faded, [{ op: "rippleDelete", start: 10, end: 22 }]), assets, [10], 0.067).timeline;
    // Later, lip-sync shifts the silent video clips forward by +0.2 s while keeping dialogue audio fixed.
    const synced = applyOps(cut, pictureSyncOps(cut, assets, "m1", 0.2).ops);

    // Picture sync itself removes nothing and maps identically both ways.
    expect(removedJoins(cut, synced, 30)).toEqual([]);
    const cutToSynced = makeTimeMap(cut, synced, 30);
    const syncedToCut = makeTimeMap(synced, cut, 30);
    close(cutToSynced(5), 5);
    close(syncedToCut(5), 5);
    close(cutToSynced(10, "left"), 10);
    close(cutToSynced(10, "right"), 10);
    close(syncedToCut(18, "left"), 18);
    close(syncedToCut(18, "right"), 18);

    // Comparing before the 12 s cut against the later synced version finds ONLY the 12 s cut (no 0.2 s overhang and no ghost at the pre-existing 30 s join).
    const joins = removedJoins(faded, synced, 30);
    expect(joins).toHaveLength(1);
    close(joins[0]!.at, 10);
    close(joins[0]!.removed.start, 10);
    close(joins[0]!.removed.end, 22);

    // Works when picture sync also detaches audio from an embedded-audio video clip, and for negative shifts (even if shortened at source start).
    const embedded = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 20 }]);
    const syncedPos = applyOps(embedded, pictureSyncOps(embedded, assets, "m1", 0.233).ops);
    expect(removedJoins(embedded, syncedPos, 30)).toEqual([]);
    const syncedNegShort = applyOps(embedded, pictureSyncOps(embedded, assets, "m1", -0.5).ops);
    expect(removedJoins(embedded, syncedNegShort, 30)).toEqual([]);

    // changedSpots still detects the picture shift across the synced clips without fabricating false jump spots.
    const spots = changedSpots(embedded, syncedPos, { fps: 30 });
    expect(spots).toHaveLength(1);
    close(spots[0]!.after.start, 0);
    close(spots[0]!.after.end, 20);
    close(spots[0]!.before.start, 0);
    close(spots[0]!.before.end, 20);

    // A distant silent cutaway from the same file (> 5 s away in source) is not treated as picture-synced to the dialogue.
    const cutawayBase = applyOps(embedded, pictureSyncOps(embedded, assets, "m1", 0).ops);
    const cutaway = structuredClone(cutawayBase);
    cutaway.tracks.push({
      id: "v2", kind: "video", name: "V2", muted: false, hidden: false,
      clips: [makeMediaClip("m1", 60, 65, 5, { id: "broll", volume: 0 })],
    });
    const toBase = makeTimeMap(cutaway, timelineFromKeepRanges(P, "m1", [{ start: 0, end: 80 }]), 30);
    // V1 still anchors at t=7 -> 7 (not 62), and a video-only timeline with the distant cutaway maps from its real source (62).
    close(toBase(7), 7);
    const brollOnly: Timeline = {
      ...cutaway,
      tracks: [cutaway.tracks.find(t => t.id === "v2")!, cutaway.tracks.find(t => t.kind === "audio")!],
    };
    close(makeTimeMap(brollOnly, timelineFromKeepRanges(P, "m1", [{ start: 0, end: 80 }]), 30)(7), 62);
  });
});

describe("changedSpots", () => {
  it("compares a repeated shot at its actual placement on a fixed clock", () => {
    const before = take();
    const after = applyOps(before, [{ op: "addClip", trackId: "v1", clip: makeMediaClip("m1", 4, 6, 20) }]);
    expect(changedSpots(before, after, { fixedClock: true })).toEqual([
      { before: { start: 20, end: 22 }, after: { start: 20, end: 22 } },
    ]);
  });

  it.each([24, 29.97, 30, 59.94, 60])("finds single-frame trims at %s fps", (fps) => {
    const lastFrame = 300;
    const before = timelineFromKeepRanges(P, "m1", [{ start: 0, end: lastFrame / fps }]);
    for (const frame of [0, 5, lastFrame - 1]) {
      const start = frame / fps;
      const end = (frame + 1) / fps;
      const after = applyOps(before, [{ op: "rippleDelete", start, end }]);
      const { spots } = diffTimelines(before, after, fps);
      expect(spots).toHaveLength(1);
      close(spots[0]!.before.start, start);
      close(spots[0]!.before.end, end);
      close(spots[0]!.after.start, start);
      close(spots[0]!.after.end, start);
    }
  });

  it("ignores a leading trim that still rounds to the same project frame", () => {
    const before = take();
    const after = applyOps(before, [{ op: "rippleDelete", start: 0, end: 0.005 }]);
    expect(diffTimelines(before, after, 60).spots).toEqual([]);
  });

  it("reports a cut as one spot at the cut point, with the removed part as 'before'", () => {
    const before = take();
    const after = applyOps(before, [{ op: "rippleDelete", start: 5, end: 6.5 }]);
    const spots = changedSpots(before, after);
    expect(spots).toHaveLength(1);
    expect(spots[0]!.after.start).toBeCloseTo(5, 5);
    expect(spots[0]!.after.end).toBeCloseTo(5, 5);
    expect(spots[0]!.before.start).toBeCloseTo(5, 5);
    expect(spots[0]!.before.end).toBeCloseTo(6.5, 5);
  });

  it.each([
    ["the whole cut", [{ start: 0, end: 20 }], 8],
    ["its start, so the shot before it runs on", [{ start: 0, end: 5.8 }, { start: 8, end: 20 }], 5.8],
    ["its end, so the shot after it starts sooner", [{ start: 0, end: 5 }, { start: 7.2, end: 20 }], 5.8],
    ["the footage as shots of its own", [0, 5, 6, 7, 8].map((start, i, all) => ({ start, end: all[i + 1] ?? 20 })), 8],
  ])("reports footage put back at a cut where it plays, with the join it came back to as 'before': %s", (_what, keep, end) => {
    const spots = changedSpots(timelineFromKeepRanges(P, "m1", [{ start: 0, end: 5 }, { start: 8, end: 20 }]), timelineFromKeepRanges(P, "m1", keep));
    expect(spots).toHaveLength(1);
    close(spots[0]!.after.start, 5);
    close(spots[0]!.after.end, end);
    close(spots[0]!.before.start, 5);
    close(spots[0]!.before.end, 5);
  });

  it("places another recording in the middle of the shot it took the place of, and an outro where the video ended", () => {
    const keep = [{ start: 0, end: 4 }, { start: 20, end: 26 }, { start: 40, end: 48 }];
    const cut = timelineFromKeepRanges(P, "m1", keep);
    for (const [i, middle] of [2, 7, 14].entries()) for (const longer of [0, 5]) {
      const swapped = timelineFromKeepRanges(P, "m1", keep.map((r, j) => j === i ? { ...r, end: r.end + longer } : r));
      Object.assign(swapped.tracks[0]!.clips[i]!, { mediaId: "m2" });
      const spots = changedSpots(cut, swapped);
      expect(spots).toHaveLength(1);
      close(spots[0]!.before.start, middle - 1 / 60);
      close(spots[0]!.before.end, middle + 1 / 60);
    }
    const outro = applyOps(cut, [{ op: "addClip", trackId: cut.tracks[0]!.id, clip: makeMediaClip("m2", 0, 5, 18) }]);
    expect(changedSpots(cut, outro).map(s => s.before)).toEqual([{ start: 18, end: 18 }]);
  });

  it.each([24, 29.97, 30, 59.94, 60])("finds a single frame put back at %s fps", (fps) => {
    const at = (frame: number) => frame / fps;
    const cut = (start: number, end: number) => timelineFromKeepRanges(P, "m1", [{ start: 0, end: at(start) }, { start: at(end), end: at(300) }]);
    for (const nudged of [cut(101, 110), cut(100, 109)]) {
      const { spots } = diffTimelines(cut(100, 110), nudged, fps);
      expect(spots).toHaveLength(1);
      close(spots[0]!.after.start, at(100));
      close(spots[0]!.after.end, at(101));
      close(spots[0]!.before.start, at(100));
      close(spots[0]!.before.end, at(100));
    }
  });

  it.each([["J", -0.4, 25, 26], ["L", 0.4, 5, 6]] as const)("reads a cut in a shot beside a %s cut as only that cut", (_name, shift, start, end) => {
    const media: MediaAsset[] = [{ id: "m1", kind: "video", name: "Cam", path: "cam.mp4", duration: 100, hasAudio: true }];
    const talk = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 20 }, { start: 30, end: 90 }]);
    const before = applyOps(talk, splitJoinOps(talk, media, 30, [{ clipId: talk.tracks[0]!.clips[1]!.id, shift }]).ops);
    expect(changedSpots(before, applyOps(before, [{ op: "rippleDelete", start, end }]))).toEqual([{ before: { start, end }, after: { start, end: start } }]);
  });

  it("limits a fade-in change to the fade itself", () => {
    const before = take();
    const id = before.tracks[0]!.clips[0]!.id;
    const after = applyOps(before, [{ op: "updateClip", clipId: id, patch: { videoFadeIn: 1.5 } }]);
    const spots = changedSpots(before, after);
    expect(spots).toHaveLength(1);
    expect(spots[0]!.after.start).toBe(0);
    expect(spots[0]!.after.end).toBeCloseTo(1.5, 5);
  });

  it("leaves an untouched audio crossfade out of a later cut's spots", () => {
    // The picture cuts at 28.2 while the sound crossfades across it, 28.18 to
    // 28.22 on one track, so the picture cut splits the crossfade in half.
    const before = take();
    const [picture, sound] = before.tracks;
    const join = 28.2 + (383.37333333333333 - 378.006667);
    picture!.clips = [
      makeMediaClip("cam", 369.20666666666665, 376.24, 21.166666666666657, { volume: 0 }),
      makeMediaClip("cam", 378.006667, 383.37333333333333, 28.2, { volume: 0 }),
      makeMediaClip("cam", 400, 420, join, { volume: 0 }),
    ];
    sound!.clips = [
      makeMediaClip("mic", 374.40000000000003, 379.92, 22.7, { audioFadeOut: 0.04 }),
      makeMediaClip("mic", 381.64666700000004, 387.03333333333336, 28.18, { audioFadeIn: 0.04 }),
      makeMediaClip("mic", 400, 420, join),
    ];
    const after = applyOps(before, [{ op: "rippleDelete", start: 40, end: 41.5 }]);
    const { ranges, beforeRanges } = diffTimelines(before, after);
    expect(ranges).toHaveLength(1);
    close(ranges[0]!.start, 40);
    close(ranges[0]!.end, 40);
    close(beforeRanges[0]!.start, 40);
    close(beforeRanges[0]!.end, 41.5);
    // A crossfade that did change still shows, and only where it differs.
    const changed = applyOps(after, [{ op: "updateClip", clipId: sound!.clips[0]!.id, patch: { audioFadeOut: 0.03 } }]);
    const [fade, cut] = diffTimelines(before, changed).ranges;
    close(fade!.start, 28.18);
    close(fade!.end, 28.22);
    close(cut!.start, 40);
  });

  it("feeds diffTimelines ranges so change clips stay short", () => {
    const before = take();
    const after = applyOps(before, [{ op: "rippleDelete", start: 3, end: 3.4 }]);
    const d = diffTimelines(before, after);
    expect(d.ranges).toHaveLength(1);
    expect(d.ranges[0]!.end - d.ranges[0]!.start).toBeLessThan(0.01);
    expect(d.beforeRanges[0]!.end - d.beforeRanges[0]!.start).toBeCloseTo(0.4, 5);
  });

  it("reports the overlap where video tracks or clips trade stacking order", () => {
    const before = take();
    const track = before.tracks[0]!;
    const base = { id: "red", enabled: true, kind: "color" as const, color: "red", opacity: 1, timelineIn: 0, timelineOut: 4 };
    const overlay = { ...base, id: "blue", color: "blue", timelineIn: 1, timelineOut: 3 };
    const expected = [{ start: 1, end: 3 }];
    before.tracks = [{ ...track, clips: [base] }, { ...track, id: "upper", clips: [overlay] }];
    const swappedTracks = diffTimelines(before, { ...before, tracks: [...before.tracks].reverse() });
    expect(swappedTracks.ranges).toEqual(expected);
    expect(swappedTracks.tracks).toContainEqual({ type: "trackModified", trackId: "upper", fields: ["track order"] });
    before.tracks = [{ ...track, clips: [base, overlay] }];
    const swappedClips = diffTimelines(before, { ...before, tracks: [{ ...track, clips: [overlay, base] }] });
    expect(swappedClips.ranges).toEqual(expected);
    expect(swappedClips.tracks).toContainEqual({ type: "trackModified", trackId: track.id, fields: ["clip order"] });
    // Changing the order of disjoint clips cannot change a frame.
    overlay.timelineIn = 4;
    overlay.timelineOut = 5;
    expect(changedSpots(before, { ...before, tracks: [{ ...track, clips: [overlay, base] }] })).toEqual([]);
  });

  it("reports adding, changing, and removing a mask on a colour clip", () => {
    const before = applyOps(take(), [
      { op: "addTrack", track: { id: "v-card", name: "Card", kind: "video", clips: [] } },
      {
        op: "addClip",
        trackId: "v-card",
        clip: { id: "card", enabled: true, kind: "color", color: "#112233", opacity: 1, timelineIn: 2, timelineOut: 5 },
      },
    ]);
    const maskA = { shape: "circle" as const, centerX: 0.5, centerY: 0.5, radius: 0.4, feather: 0, invert: false };
    const maskB = { ...maskA, radius: 0.7, invert: true };

    const added = applyOps(before, [{ op: "updateClip", clipId: "card", patch: { mask: maskA } }]);
    const same = applyOps(added, [{ op: "updateClip", clipId: "card", patch: { mask: { ...maskA } } }]);
    const changed = applyOps(added, [{ op: "updateClip", clipId: "card", patch: { mask: maskB } }]);
    const removed = applyOps(changed, [{ op: "updateClip", clipId: "card", patch: { mask: null } }]);

    const range = { start: 2, end: 5 };
    for (const [a, b] of [[before, added], [added, changed], [changed, removed]] as const) {
      const spots = changedSpots(a, b);
      expect(spots).toHaveLength(1);
      expect(spots[0]!.before).toEqual(range);
      expect(spots[0]!.after).toEqual(range);
      const diff = diffTimelines(a, b);
      expect(diff.ranges).toEqual([range]);
      expect(diff.beforeRanges).toEqual([range]);
    }
    expect(changedSpots(added, same)).toEqual([]);
    const sameDiff = diffTimelines(added, same);
    expect(sameDiff.ranges).toEqual([]);
    expect(sameDiff.beforeRanges).toEqual([]);
  });

  it("reports nothing for identical content", () => {
    expect(changedSpots(take(), take())).toHaveLength(0);
  });
});

describe("parallel changes", () => {
  const footageChanged = (id: string) => ({ kind: "conflict", reason: `the footage under clip ${id} changed since` });

  const A: TimelineOp[] = [{ op: "rippleDelete", start: 2, end: 3 }];
  const B: TimelineOp[] = [{ op: "rippleDelete", start: 10, end: 11 }];

  it("merges two non-overlapping cuts made against the same version, in either order", () => {
    const base = take();
    const afterA = applyOps(base, A);
    const afterB = applyOps(base, B);
    const aThenB = replayOps(base, B, afterA);
    const bThenA = replayOps(base, A, afterB);
    for (const tl of [aThenB, bThenA]) {
      expect(timelineDuration(tl)).toBeCloseTo(18, 5);
      close(sourceAt(tl, 1), 1);
      close(sourceAt(tl, 2.5), 3.5); // A removed 2–3
      close(sourceAt(tl, 9.5), 11.5); // B removed 10–11 (source), now at 9 after A
    }
  });

  it("re-applies onto a moved cut through planApply", () => {
    const base = take();
    const head = applyOps(base, A);
    const to = applyOps(base, B);
    const plan = planApply({ from: base, to, head, ops: B, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    if (plan.kind === "rebased") close(sourceAt(plan.timeline, 9.5), 11.5);
  });

  it("fast-forwards when the cut hasn't moved", () => {
    const base = take();
    const to = applyOps(base, B);
    const plan = planApply({ from: base, to, head: base, ops: B, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("fast-forward");
  });

  it("refuses overlapping edits so the agent can redo them", () => {
    const base = take();
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const overlapping: TimelineOp[] = [{ op: "rippleDelete", start: 2.5, end: 3.5 }];
    const to = applyOps(base, overlapping);
    const plan = planApply({ from: base, to, head, ops: overlapping, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("conflict");
  });

  it("carries an edit beside footage put back since, and sends back one across it or that puts it back too", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 5 }, { start: 8, end: 20 }]);
    let head = take();
    const land = (...ops: TimelineOp[]) => {
      const to = applyOps(base, ops);
      const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
      return plan.kind === "conflict" ? plan.kind : plan.timeline.tracks.flatMap(t => t.clips.map(c => c.kind === "media" && [c.mediaId, c.timelineIn, c.sourceIn, c.sourceOut]));
    };
    const cut = (start: number, end: number): TimelineOp => ({ op: "rippleDelete", start, end });
    const laid = (at: number, seconds: number, id = "broll"): TimelineOp => ({ op: "addTrack", track: { ...makeTrack("video", id, id), clips: [makeMediaClip("m2", 0, seconds, at)] } });
    expect(land(cut(5, 6))).toEqual([["m1", 0, 0, 8], ["m1", 8, 9, 20]]);
    expect(land(cut(4, 5))).toEqual([["m1", 0, 0, 4], ["m1", 4, 5, 20]]);
    expect(land(laid(4, 1))).toEqual([["m1", 0, 0, 20], ["m2", 4, 0, 1]]);
    expect(land(laid(6, 1))).toEqual([["m1", 0, 0, 20], ["m2", 9, 0, 1]]);
    expect(land(cut(4, 6))).toBe("conflict");
    expect(land(laid(4, 2))).toBe("conflict");
    expect(land({ op: "rippleInsertGap", at: 5, duration: 3 }, { op: "addClip", trackId: base.tracks[0]!.id, clip: makeMediaClip("m1", 5, 8, 5) })).toBe("conflict");
    // A graphic laid since just after the join doesn't make what is between them changed.
    head = applyOps(head, [laid(8.3, 1, "graphic")]);
    expect(land(laid(4, 1))).toEqual([["m1", 0, 0, 20], ["m2", 8.3, 0, 1], ["m2", 4, 0, 1]]);
  });

  describe("footage one edit puts in where another changed the video", () => {
    const blur = (clipId: string): TimelineOp => ({ op: "updateClip", clipId, patch: { effects: [{ type: "blur", params: {} }] } });
    const pause = (at = 5, duration = 3): TimelineOp => ({ op: "rippleInsertGap", at, duration });
    const card = (tl: Timeline, at = 5): TimelineOp[] => [pause(at), { op: "addClip", trackId: tl.tracks[0]!.id, clip: makeMediaClip("card", 0, 3, at, { id: "card" }) }];
    const land = (base: Timeline, ops: TimelineOp[], since: TimelineOp[] | Timeline) => {
      const to = applyOps(base, ops), head = Array.isArray(since) ? applyOps(base, since) : since;
      const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
      return plan.kind === "conflict" ? plan.reason : plan.timeline.tracks.flatMap(t => t.clips.map(c =>
        c.kind === "media" ? [c.id, c.timelineIn, c.sourceIn, c.sourceOut, c.effects.length] : [c.id, c.timelineIn, clipEnd(c), c.enabled]));
    };
    const sentBack = expect.stringContaining("overlaps with a change approved since");
    /** One take, with b-roll over 4–8 s of it. */
    const shot = () => {
      const tl = take();
      tl.tracks[0]!.clips[0]!.id = "take";
      tl.tracks.push({ ...makeTrack("video", "B-roll", "broll"), clips: [makeMediaClip("m2", 0, 4, 4, { id: "over" })] });
      return tl;
    };
    /** Two shots of it, with 3 s cut between them at 5 s. */
    const shots = () => {
      const tl = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 5 }, { start: 8, end: 20 }]);
      tl.tracks[0]!.clips.forEach((c, i) => { c.id = ["first", "second"][i]!; });
      return tl;
    };
    const looks = [blur("first"), blur("second")];
    const putBack = (seconds: number): TimelineOp[] => [pause(5, seconds), { op: "updateClip", clipId: "first", patch: { sourceOut: 5 + seconds } }];

    it.each<[string, TimelineOp]>([
      ["a look on the shot", blur("take")],
      ["b-roll turned off", { op: "updateClip", clipId: "over", patch: { enabled: false } }],
      ["b-roll taken out", { op: "removeClip", clipId: "over" }],
      ["b-roll moved", { op: "moveClip", clipId: "over", timelineIn: 12 }],
    ])("sends back an edit to a clip it split, as only the first piece keeps the id: %s", (_what, op) => {
      for (const since of [card(shot()), [pause()]]) expect(land(shot(), [op], since)).toEqual(sentBack);
    });

    it("sends back b-roll moved over it", () => {
      expect(land(shot(), [{ op: "moveClip", clipId: "over", timelineIn: 12 }], card(shot(), 14))).toEqual(sentBack);
    });

    it("takes an edit to the shots either side of it, and to a clip that runs on over it", () => {
      expect(land(shots(), looks, card(shots()))).toEqual([["first", 0, 0, 5, 1], ["card", 5, 0, 3, 0], ["second", 8, 8, 20, 1]]);
      expect(land(shots(), looks, putBack(0.8))).toEqual([["first", 0, 0, 5.8, 1], ["second", 5.8, 8, 20, 1]]);
      const backed = shots();
      backed.tracks.unshift({ ...makeTrack("video", "Background", "back"), clips: [{ id: "back", kind: "color", color: "#000000", timelineIn: 0, timelineOut: 17, opacity: 1, enabled: true }] });
      expect(land(backed, [{ op: "updateClip", clipId: "back", patch: { enabled: false } }], putBackCut(backed, 5, 3, 30)!)).toEqual([["back", 0, 20, false], ["first", 0, 0, 20, 0]]);
    });

    it("goes into a shot that changed since, or where two titles play over each other", () => {
      expect(land(shots(), putBack(3), looks)).toEqual([["first", 0, 0, 8, 1], ["second", 8, 8, 20, 1]]);
      const titled = shots();
      titled.tracks.push({ ...makeTrack("video", "Titles", "titles"), clips: [[9, 13], [11, 15]].map(([timelineIn, timelineOut], i) =>
        ({ id: `title${i}`, kind: "color", color: "#000000", timelineIn: timelineIn!, timelineOut: timelineOut!, opacity: 1, enabled: true })) });
      expect(land(titled, card(titled, 12), [{ op: "rippleDelete", start: 6, end: 7 }])).toEqual(expect.arrayContaining([["card", 11, 0, 3, 0], ["title0", 8, 11, true], ["title1", 10, 11, true]]));
      // The cut leaves the rest of the shot under another id.
      expect(land(shots(), card(shots(), 10), [blur("second"), { op: "rippleDelete", start: 6, end: 7 }])).toEqual([
        ["first", 0, 0, 5, 0], ["second", 5, 8, 9, 1], [expect.any(String), 6, 10, 13, 1], ["card", 9, 0, 3, 0], [expect.any(String), 12, 13, 20, 1]]);
    });

    it("is sent back where it would leave a hole in music added since", () => {
      const music: TimelineOp = { op: "addTrack", track: { ...makeTrack("audio", "Music", "music"), clips: [makeMediaClip("song", 0, 17, 0, { id: "bed" })] } };
      for (const ops of [card(shots()), putBack(3)]) expect(land(shots(), ops, [music])).toEqual(sentBack);
    });

    it("is sent back where something else was put in since, also beside another change or in place of the end of a shot", () => {
      const colour = (tl: Timeline): TimelineOp[] => [pause(5, 2), { op: "addClip", trackId: tl.tracks[0]!.id, clip: { id: "plain", kind: "color", color: "#000000", timelineIn: 5, timelineOut: 7, opacity: 1, enabled: true } }];
      const instead = (start: number, end: number): TimelineOp[] => [{ op: "rippleDelete", start, end }, ...card(shots(), start)];
      const theirs = [pause(5, 2), { op: "addClip" as const, trackId: shots().tracks[0]!.id, clip: makeMediaClip("title", 0, 2, 5, { id: "title" }) }];
      for (const [mine, since] of [
        [[...card(shots()), blur("first")], theirs], [[...card(shots()), blur("second")], theirs], [[...colour(shots()), blur("first")], theirs],
        [card(shots()), [...theirs, blur("first")]], [card(shots()), [...putBack(1), blur("second")]], [[...card(shots()), blur("second")], putBack(1)],
        [instead(4, 5), theirs], [instead(5, 6), theirs], [instead(5, 6), putBack(1)],
      ] as const) expect(land(shots(), [...mine], [...since])).toEqual(sentBack);
      const covered = shots(), moves: TimelineOp[] = [{ op: "moveClip", clipId: "over", trackId: covered.tracks[0]!.id, timelineIn: 5 }, { op: "updateClip", clipId: "over", patch: { timelineIn: 5 } }];
      covered.tracks[0]!.clips.push(makeMediaClip("m2", 0, 2, 17, { id: "over" }));
      for (const move of moves) expect(land(covered, [pause(5, 2), move, blur("first")], theirs)).toEqual(sentBack);
    });

    it("sends back an edit to a shot that plays another recording since, and takes one to the shot beside it", () => {
      const swap: TimelineOp = { op: "updateClip", clipId: "second", patch: { mediaId: "m2" } };
      expect(land(shots(), [blur("second")], [swap])).toEqual(sentBack);
      expect(land(shots(), [blur("first")], [swap])).toEqual([["first", 0, 0, 5, 1], ["second", 5, 8, 20, 0]]);
    });
  });

  it("refuses a clip trim when a cut approved since split that clip", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }]);
    const clipId = base.tracks[0]!.clips[0]!.id;
    const trim: TimelineOp[] = [{ op: "updateClip", clipId, patch: { sourceOut: 8 } }];
    const to = applyOps(base, trim);
    // The cut keeps the clip's id on the left piece, which now ends at source 5.
    const head = applyOps(base, [{ op: "rippleDelete", start: 5, end: 6 }]);
    const plan = planApply({ from: base, to, head, ops: trim, changeRanges: diffTimelines(base, to).ranges });
    expect(plan).toMatchObject(footageChanged(clipId));
  });

  it("still re-applies a clip trim when a cut approved since left the clip's footage alone", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }, { start: 12, end: 20 }]);
    const [first, second] = base.tracks[0]!.clips.map(c => c.id);
    const approve = (trim: TimelineOp, cut: TimelineOp) => {
      const to = applyOps(base, [trim]);
      const plan = planApply({ from: base, to, head: applyOps(base, [cut]), ops: [trim], changeRanges: diffTimelines(base, to).ranges });
      expect(plan.kind).toBe("rebased");
      return plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips : [];
    };
    // A cut in the other clip, after the trim.
    expect(approve({ op: "updateClip", clipId: first!, patch: { sourceOut: 8 } }, { op: "rippleDelete", start: 15, end: 16 })).toMatchObject([
      { id: first, timelineIn: 0, sourceIn: 0, sourceOut: 8 }, { id: second, timelineIn: 10, sourceIn: 12, sourceOut: 17 }, { timelineIn: 15, sourceIn: 18 },
    ]);
    // A cut before the trimmed clip only moves it.
    expect(approve({ op: "updateClip", clipId: second!, patch: { sourceOut: 18 } }, { op: "rippleDelete", start: 2, end: 3 })).toMatchObject([
      { id: first, timelineIn: 0, sourceOut: 2 }, { timelineIn: 2, sourceIn: 3, sourceOut: 10 }, { id: second, timelineIn: 9, sourceIn: 12, sourceOut: 18 },
    ]);
  });

  it("still re-applies a clip trim when a clip approved since moved on another track", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 6, 0, { id: "primary" })];
    const overlay = makeTrack("video", "Overlay", "overlay");
    overlay.clips.push(makeMediaClip("m2", 0, 10, 0, { id: "c" }));
    base.tracks.push(overlay);
    const trim: TimelineOp[] = [{ op: "updateClip", clipId: "c", patch: { sourceOut: 8 } }];
    const to = applyOps(base, trim);
    // Only the clip on V1 moved; `c` sits where it was, holding the same footage.
    const head = applyOps(base, [{ op: "moveClip", clipId: "primary", timelineIn: 1 }]);
    const plan = planApply({ from: base, to, head, ops: trim, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    expect(plan.kind === "rebased" ? plan.timeline.tracks.find(t => t.id === "overlay")!.clips : []).toMatchObject([
      { id: "c", timelineIn: 0, sourceIn: 0, sourceOut: 8 },
    ]);
  });

  it("refuses a trim of a clip the change split off when a cut approved since split the clip it came from", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const clipId = base.tracks[0]!.clips[0]!.id;
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId, at: 10, newClipId: "right" },
      { op: "updateClip", clipId: "right", patch: { sourceOut: 27 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `right` would hold source 10–27 at 10 over the piece after the cut, at 15: the cut second back and 12 s doubled.
    expect(plan).toMatchObject(footageChanged("right"));
  });

  it("still re-applies a trim of a clip the change split when a cut approved since was in the piece it split off", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const clipId = base.tracks[0]!.clips[0]!.id;
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId, at: 10, newClipId: "right" },
      { op: "updateClip", clipId, patch: { sourceOut: 8 } },
    ];
    const to = applyOps(base, ops);
    // The cut changed the clip, but after the change's own split it holds the same 10 s on both versions.
    const head = applyOps(base, [{ op: "rippleDelete", start: 20, end: 21 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    expect(plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips : []).toMatchObject([
      { id: clipId, timelineIn: 0, sourceIn: 0, sourceOut: 8 }, { id: "right", timelineIn: 10, sourceIn: 10, sourceOut: 20 },
      { timelineIn: 20, sourceIn: 21, sourceOut: 30 },
    ]);
  });

  it("still re-applies a trim of a clip the change split off when a cut approved since only moved it", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }, { start: 12, end: 30 }]);
    const [first, second] = base.tracks[0]!.clips.map(c => c.id);
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId: second!, at: 18, newClipId: "right" },
      { op: "updateClip", clipId: "right", patch: { sourceOut: 27 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    expect(plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips : []).toMatchObject([
      { id: first, timelineIn: 0, sourceOut: 2 }, { timelineIn: 2, sourceIn: 3, sourceOut: 10 },
      { id: second, timelineIn: 9, sourceIn: 12, sourceOut: 20 }, { id: "right", timelineIn: 17, sourceIn: 20, sourceOut: 27 },
    ]);
  });

  it("approves either of two trims of a clip the change split off on its own", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }, { start: 12, end: 30 }]);
    const second = base.tracks[0]!.clips[1]!.id;
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId: second, at: 18, newClipId: "right" },
      { op: "updateClip", clipId: "right", patch: { sourceIn: 22 } },
      { op: "updateClip", clipId: "right", patch: { sourceOut: 28 } },
    ];
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    expect(changeRanges).toHaveLength(2);
    expect(assignSpots(base, ops, changeRanges)).toEqual([null, 0, 1]);
    const approve = (head: Timeline, spot: number) => {
      const plan = planApply({ from: base, to, head, ops, spots: [spot], changeRanges });
      expect(plan.kind).toBe("partial");
      return plan.kind === "partial" ? plan.timeline.tracks[0]!.clips.find(c => c.id === "right") : undefined;
    };
    expect(approve(base, 0)).toMatchObject({ timelineIn: 18, sourceIn: 22, sourceOut: 30 });
    expect(approve(base, 1)).toMatchObject({ timelineIn: 18, sourceIn: 20, sourceOut: 28 });
    // A cut approved since in the first clip only moves the piece.
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    expect(approve(head, 0)).toMatchObject({ timelineIn: 17, sourceIn: 22, sourceOut: 30 });
    expect(approve(head, 1)).toMatchObject({ timelineIn: 17, sourceIn: 20, sourceOut: 28 });
  });

  it("refuses a trim of a clip the change added in place of another when a cut approved since was under it", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const clipId = base.tracks[0]!.clips[0]!.id;
    const ops: TimelineOp[] = [
      { op: "removeClip", clipId },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m1", 0, 30, 0, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 27 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `added` would hold source 0–27 at 0 over the piece after the cut, at 15: the cut second back and 12 s doubled.
    expect(plan).toMatchObject(footageChanged("added"));
  });

  it("still re-applies a trim of a clip the change added in place of another when a cut approved since was elsewhere", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 40 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 30, 0, { id: "orig" }), makeMediaClip("m1", 30, 40, 30, { id: "tail" })];
    const ops: TimelineOp[] = [
      { op: "removeClip", clipId: "orig" },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m1", 0, 30, 0, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 27 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 32, end: 33 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    expect(plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips : []).toMatchObject([
      { id: "added", timelineIn: 0, sourceIn: 0, sourceOut: 27 }, { id: "tail", timelineIn: 30, sourceIn: 30, sourceOut: 32 },
      { timelineIn: 32, sourceIn: 33, sourceOut: 40 },
    ]);
  });

  it("still re-applies a trim of footage the change brought in when a cut approved since was before it", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const ops: TimelineOp[] = [
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m2", 0, 20, 30, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 17 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    expect(plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips.at(-1) : undefined).toMatchObject({ id: "added", timelineIn: 29, sourceIn: 0, sourceOut: 17 });
  });

  it("refuses a trim of a clip the change added in place of another when a cut approved since left a gap as long", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const clipId = base.tracks[0]!.clips[0]!.id;
    const ops: TimelineOp[] = [
      { op: "removeClip", clipId },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m1", 0, 30, 0, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 27 } },
    ];
    const to = applyOps(base, ops);
    // The video keeps its length, so the clip's two ends still map 30 s apart, but source 15–16 is gone.
    for (const at of [15, 20]) {
      const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }, { op: "rippleInsertGap", at, duration: 1 }]);
      const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
      expect(plan).toMatchObject(footageChanged("added"));
    }
  });

  it("refuses a trim of a clip the change added in place of another on a hidden track when a cut approved since was on that track alone", () => {
    const base = timelineFromKeepRanges(P, "m0", [{ start: 0, end: 40 }]);
    const hidden = makeTrack("video", "B-roll", "v2");
    hidden.hidden = hidden.muted = true;
    hidden.clips.push(makeMediaClip("m1", 0, 30, 0, { id: "orig" }));
    const captions = makeTrack("caption", "Captions", "cc");
    captions.clips.push({ kind: "caption", id: "a", enabled: true, timelineIn: 0, timelineOut: 1, text: "a" },
      { kind: "caption", id: "z", enabled: true, timelineIn: 35, timelineOut: 36, text: "z" });
    base.tracks.push(hidden, captions);
    const ops: TimelineOp[] = [
      { op: "updateClip", clipId: "a", patch: { text: "changed a" } },
      { op: "removeClip", clipId: "orig" },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("m1", 0, 30, 0, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 27 } },
      { op: "updateClip", clipId: "z", patch: { text: "changed z" } },
    ];
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    expect(assignSpots(base, ops, changeRanges)).toEqual([0, null, null, null, 1]);
    // V1's clip is unchanged, so times on it don't show the second the cut took out of V2.
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16, trackIds: ["v2"] }]);
    expect(planApply({ from: base, to, head, ops, changeRanges })).toMatchObject(footageChanged("added"));
    expect(planApply({ from: base, to, head, ops, spots: [1], changeRanges })).toMatchObject(footageChanged("added"));
  });

  it("still re-applies a trim of footage the change brought in over other footage it brought in", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    base.tracks.push(makeTrack("video", "Bed", "v2"), makeTrack("video", "Inset", "v3"));
    const ops: TimelineOp[] = [
      { op: "addClip", trackId: "v2", clip: makeMediaClip("m2", 0, 20, 30, { id: "bed" }) },
      { op: "addClip", trackId: "v3", clip: makeMediaClip("m3", 0, 10, 35, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 8 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("rebased");
    const tracks = plan.kind === "rebased" ? plan.timeline.tracks : [];
    expect(tracks.find(t => t.id === "v2")?.clips).toMatchObject([{ id: "bed", timelineIn: 29, sourceIn: 0, sourceOut: 20 }]);
    expect(tracks.find(t => t.id === "v3")?.clips).toMatchObject([{ id: "added", timelineIn: 34, sourceIn: 0, sourceOut: 8 }]);
  });

  it("refuses a clip trim when the clip's id now holds footage it didn't hold when the change was made", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }]);
    const track = base.tracks[0]!;
    track.clips = [{ id: "card", kind: "color", enabled: true, timelineIn: 0, timelineOut: 10, color: "black", opacity: 1 }];
    // The source field does nothing on a card; the label makes the change real.
    const ops: TimelineOp[] = [{ op: "updateClip", clipId: "card", patch: { sourceOut: 8, label: "Rename card" } }];
    const to = applyOps(base, ops);
    // Since then the card became footage under the same id, and a cut split it.
    const head = applyOps(base, [
      { op: "removeClip", clipId: "card" },
      { op: "addClip", trackId: track.id, clip: makeMediaClip("m1", 0, 10, 0, { id: "card" }) },
      { op: "rippleDelete", start: 5, end: 6 },
    ]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    expect(plan).toMatchObject(footageChanged("card"));
  });

  it("approves either of two trims of one clip on its own", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }, { start: 12, end: 22 }]);
    const [first, second] = base.tracks[0]!.clips.map(c => c.id);
    const ops: TimelineOp[] = [
      { op: "updateClip", clipId: second!, patch: { sourceIn: 14 } },
      { op: "updateClip", clipId: second!, patch: { sourceOut: 20 } },
    ];
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    expect(changeRanges).toHaveLength(2);
    expect(assignSpots(base, ops, changeRanges)).toEqual([0, 1]);
    expect(canApproveSpots(base, ops, changeRanges)).toBe(true);
    const approve = (head: Timeline, spot: number) => {
      const plan = planApply({ from: base, to, head, ops, spots: [spot], changeRanges });
      expect(plan.kind).toBe("partial");
      return plan.kind === "partial" ? plan.timeline.tracks[0]!.clips.find(c => c.id === second) : undefined;
    };
    expect(approve(base, 0)).toMatchObject({ timelineIn: 10, sourceIn: 14, sourceOut: 22 });
    expect(approve(base, 1)).toMatchObject({ timelineIn: 10, sourceIn: 12, sourceOut: 20 });
    // A cut approved since in the other clip only moves this one.
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    expect(head.tracks[0]!.clips.map(c => c.id)).toEqual([first, expect.any(String), second]);
    expect(approve(head, 0)).toMatchObject({ timelineIn: 9, sourceIn: 14, sourceOut: 22 });
    expect(approve(head, 1)).toMatchObject({ timelineIn: 9, sourceIn: 12, sourceOut: 20 });
  });

  it("refuses one of two trims of a clip on its own when a cut approved since split that clip", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 10 }]);
    const clipId = base.tracks[0]!.clips[0]!.id;
    const ops: TimelineOp[] = [
      { op: "updateClip", clipId, patch: { sourceIn: 2 } },
      { op: "updateClip", clipId, patch: { sourceOut: 8 } },
    ];
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    const head = applyOps(base, [{ op: "rippleDelete", start: 5, end: 6 }]);
    const approve = (spot: number) => planApply({ from: base, to, head, ops, spots: [spot], changeRanges });
    // Either trim alone would stretch the left piece back over the right one.
    for (const spot of [0, 1]) expect(approve(spot)).toMatchObject(footageChanged(clipId));
  });

  it("refuses a trim no spot shows, approved with a later spot, when a cut approved since split its clip", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const hidden = makeTrack("video", "B-roll", "v2");
    hidden.hidden = hidden.muted = true;
    hidden.clips.push(makeMediaClip("m2", 0, 10, 10, { id: "c" }));
    const captions = makeTrack("caption", "Captions", "cc");
    captions.clips.push({ kind: "caption", id: "a", enabled: true, timelineIn: 0, timelineOut: 2, text: "a" },
      { kind: "caption", id: "z", enabled: true, timelineIn: 25, timelineOut: 27, text: "z" });
    base.tracks.push(hidden, captions);
    const ops: TimelineOp[] = [
      { op: "updateClip", clipId: "a", patch: { text: "changed a" } },
      { op: "updateClip", clipId: "c", patch: { sourceOut: 8 } },
      { op: "updateClip", clipId: "z", patch: { text: "changed z" } },
    ];
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    expect(assignSpots(base, ops, changeRanges)).toEqual([0, null, 1]);
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16, trackIds: ["v2"] }]);
    const plan = planApply({ from: base, to, head, ops, spots: [1], changeRanges });
    expect(plan).toMatchObject(footageChanged("c"));
  });

  it("refuses a trim of a clip the change added in place of another when it puts back a cut approved since, whatever else holds that footage", () => {
    const approve = (base: Timeline, added: MediaClip, patch: Record<string, unknown>) => {
      const ops: TimelineOp[] = [
        { op: "removeClip", clipId: base.tracks[0]!.clips[0]!.id },
        { op: "addClip", trackId: "v1", clip: added },
        { op: "updateClip", clipId: "added", patch },
      ];
      const to = applyOps(base, ops);
      const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16, trackIds: ["v1"] }]);
      return planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    };
    const added = (mediaId: string, sourceOut = 30, speed = 1) => makeMediaClip(mediaId, 0, sourceOut, 0, { id: "added", speed });
    // A disabled copy of the recording on another track plays none of it.
    const shadowed = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const shadow = makeTrack("video", "Shadow", "shadow");
    shadow.hidden = shadow.muted = true;
    shadow.clips.push(makeMediaClip("m1", 0, 30, 0, { id: "shadow", enabled: false }));
    shadowed.tracks.push(shadow);
    expect(approve(shadowed, added("m1"), { sourceOut: 27 })).toMatchObject(footageChanged("added"));
    // The clip came from another recording, and the same patch switches it to this one.
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    expect(approve(base, added("m2"), { mediaId: "m1", sourceOut: 27 })).toMatchObject(footageChanged("added"));
    expect(approve(base, added("m2", 27), { mediaId: "m1" })).toMatchObject(footageChanged("added"));
    // At a hundredth of the speed, the hundredth of a source second the cut took out played for a second.
    const slow = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    slow.tracks[0]!.clips = [makeMediaClip("m1", 0, 0.3, 0, { speed: 0.01 })];
    expect(approve(slow, added("m1", 0.3, 0.01), { sourceOut: 0.27 })).toMatchObject(footageChanged("added"));
  });

  it("refuses a trim of a clip the change split off when the piece it left puts back a cut approved since", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const ops: TimelineOp[] = [
      { op: "removeClip", clipId: base.tracks[0]!.clips[0]!.id },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m1", 0, 30, 0, { id: "added" }) },
      { op: "splitClip", clipId: "added", at: 10, newClipId: "right" },
      { op: "updateClip", clipId: "right", patch: { sourceOut: 27 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `right` keeps its footage, but `added` would hold source 0–10 at 0, the cut second back over the piece after it.
    expect(plan).toMatchObject({ ...footageChanged("added"), at: 0 });
  });

  it("refuses a trim of a clip the change added in place of another, then switched to another recording, when a cut approved since was under it", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    const ops: TimelineOp[] = [
      { op: "removeClip", clipId: base.tracks[0]!.clips[0]!.id },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m1", 0, 30, 0, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 27 } },
      { op: "updateClip", clipId: "added", patch: { mediaId: "m2" } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `added` would play other footage at 0–27 over the piece after the cut, at 15: 12 s of V1 doubled.
    expect(plan).toMatchObject({ ...footageChanged("added"), at: 0 });
  });

  it("refuses a trim elsewhere approved with a move of a piece the change split off, when a cut approved since was after the split", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 30, 0, { id: "orig" }), makeMediaClip("m2", 0, 10, 40, { id: "other" })];
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId: "orig", at: 10, newClipId: "right" },
      { op: "moveClip", clipId: "right", timelineIn: 11 },
      { op: "updateClip", clipId: "other", patch: { sourceOut: 8 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `right` would end at 16 over the piece after the cut, which starts at 15.
    expect(plan).toMatchObject({ ...footageChanged("right"), at: 11 });
  });

  it("refuses that move and trim when a crossfade elsewhere on the track went in on both sides, or the change takes it out", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 30, 0, { id: "orig" }),
      makeMediaClip("m3", 0, 10, 40, { id: "fadeA", audioFadeOut: 1 }), makeMediaClip("m4", 0, 10, 49, { id: "fadeB", audioFadeIn: 1 }),
      makeMediaClip("m5", 0, 10, 70, { id: "other" })];
    const splitMove: TimelineOp[] = [
      { op: "splitClip", clipId: "orig", at: 10, newClipId: "right" },
      { op: "moveClip", clipId: "right", timelineIn: 11 },
      { op: "updateClip", clipId: "other", patch: { sourceOut: 8 } },
    ];
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }]);
    const plans = [splitMove, [...splitMove, { op: "removeClip", clipId: "fadeB" } as const]].map(ops => {
      const to = applyOps(base, ops);
      return planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    });
    // `right` would end at 16 over the piece after the cut, which starts at 15. The crossfade is another two clips.
    const refused = { ...footageChanged("right"), at: 11 };
    expect(plans.map(p => p.kind === "rebased" ? { kind: p.kind } : p)).toMatchObject([refused, refused]);
    // The crossfade alone still goes in, a second earlier.
    const trim: TimelineOp[] = [splitMove[2]!];
    const to = applyOps(base, trim);
    const plan = planApply({ from: base, to, head, ops: trim, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips : []).toMatchObject([
      { id: "orig" }, {}, { id: "fadeA", timelineIn: 39 }, { id: "fadeB", timelineIn: 48 }, { id: "other", timelineIn: 69, sourceOut: 8 },
    ]);
  });

  it("still re-applies a trim of a clip the change laid over another on its track, when a cut approved since split that one", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 60 }]);
    const overlay = makeTrack("video", "Overlay", "v2");
    overlay.clips.push(makeMediaClip("m4", 0, 60, 0, { id: "parallel" }));
    base.tracks.push(overlay);
    const ops: TimelineOp[] = [
      { op: "addClip", trackId: "v2", clip: makeMediaClip("m2", 0, 10, 20, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 8 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3 }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `added` plays over the same footage of `parallel` as in the change, now in the piece after the cut.
    expect(plan.kind === "rebased" ? plan.timeline.tracks.find(t => t.id === "v2")!.clips : []).toMatchObject([
      { id: "parallel", timelineIn: 0, sourceIn: 0, sourceOut: 2 }, { mediaId: "m4", timelineIn: 2, sourceIn: 3, sourceOut: 60 },
      { id: "added", timelineIn: 19, sourceIn: 0, sourceOut: 8 },
    ]);
  });

  it("refuses a trim of a clip the change laid over one part of another when a cut approved since put another part under it", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 60 }]);
    const overlay = { ...makeTrack("video", "Overlay", "v2"), hidden: true, muted: true };
    overlay.clips.push(makeMediaClip("m4", 0, 60, 0, { id: "bed" }));
    base.tracks.push(overlay);
    const ops: TimelineOp[] = [
      { op: "addClip", trackId: "v2", clip: makeMediaClip("m2", 0, 5, 20, { id: "added" }) },
      { op: "updateClip", clipId: "added", patch: { sourceOut: 4.5 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "rippleDelete", start: 2, end: 3, trackIds: ["v2"] }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `added` stays at 20 with V1, but the cut moved `bed` a second earlier: it would lie over bed's 21 s, not its 20 s.
    expect(plan).toMatchObject({ ...footageChanged("added"), at: 20 });
  });

  it("refuses a trim of a clip the change laid over another when a change approved since switched that one to another recording", () => {
    const base = emptyTimeline(P);
    base.tracks[0]!.clips = [makeMediaClip("clock", 0, 200, 0, { id: "anchor" })];
    base.tracks.push({ ...makeTrack("video", "Overlay", "mix"), hidden: true, muted: true, clips: [makeMediaClip("oldB", 0, 20, 5, { id: "bed" })] });
    const ops: TimelineOp[] = [
      { op: "addClip", trackId: "mix", clip: makeMediaClip("newA", 0, 10, 5, { id: "layer" }) },
      { op: "updateClip", clipId: "layer", patch: { sourceOut: 8 } },
      { op: "updateClip", clipId: "anchor", patch: { sourceOut: 198 } },
    ];
    const to = applyOps(base, ops);
    const head = applyOps(base, [{ op: "updateClip", clipId: "bed", patch: { mediaId: "newB" } }]);
    const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
    // `layer` was laid over oldB, and `bed` now plays newB, which never played under it.
    expect(plan).toMatchObject({ ...footageChanged("layer"), at: 5 });
  });

  it("still re-applies a trim of a clip the change laid over one of two copies of a recording, when a cut approved since split that copy", () => {
    const copies = [makeMediaClip("bed", 0, 60, 0, { id: "first" }), makeMediaClip("bed", 0, 60, 100, { id: "second" })];
    // Laid over the second copy, then over the first.
    for (const [at, cut, under] of [[120, 102, "second"], [20, 2, "first"]] as const) {
      const base = emptyTimeline(P);
      base.tracks[0]!.clips = [makeMediaClip("clock", 0, 200, 0, { id: "anchor" })];
      base.tracks.push({ ...makeTrack("video", "Overlay", "mix"), clips: structuredClone(copies) });
      const ops: TimelineOp[] = [
        { op: "addClip", trackId: "mix", clip: makeMediaClip("layer", 0, 10, at, { id: "added" }) },
        { op: "updateClip", clipId: "added", patch: { sourceOut: 8 } },
      ];
      const to = applyOps(base, ops);
      const head = applyOps(base, [{ op: "rippleDelete", start: cut, end: cut + 1 }]);
      const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
      // `added` keeps playing over source 20–28 of the copy it was laid over, now in the piece after the cut.
      const clips = plan.kind === "rebased" ? plan.timeline.tracks.find(t => t.id === "mix")!.clips : [];
      expect(clips.find(c => c.id === "added")).toMatchObject({ timelineIn: at - 1, sourceIn: 0, sourceOut: 8 });
      expect(clips.filter(c => c.id !== "added")).toMatchObject(under === "second" ?
        [{ id: "first", timelineIn: 0, sourceOut: 60 }, { id: "second", timelineIn: 100, sourceOut: 2 }, { timelineIn: 102, sourceIn: 3, sourceOut: 60 }] :
        [{ id: "first", timelineIn: 0, sourceOut: 2 }, { timelineIn: 2, sourceIn: 3, sourceOut: 60 }, { id: "second", timelineIn: 99, sourceIn: 0, sourceOut: 60 }]);
    }
  });

  it("refuses an overlap only an edit left out of the approval makes, as allowance for one the edits that go in make", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 30, 0, { id: "orig" }), makeMediaClip("m5", 0, 10, 70, { id: "other" }),
      makeMediaClip("m6", 0, 20, 90, { id: "tail" })];
    const ops: TimelineOp[] = [
      { op: "splitClip", clipId: "orig", at: 10, newClipId: "right" },
      { op: "moveClip", clipId: "right", timelineIn: 11 },
      { op: "updateClip", clipId: "other", patch: { sourceOut: 8 } },
      { op: "addClip", trackId: "v1", clip: makeMediaClip("m7", 0, 2, 95, { id: "layer" }) },
    ];
    const head = applyOps(base, [{ op: "rippleDelete", start: 15, end: 16 }]);
    expect(() => replayOps(base, ops, head, i => i < 3)).toThrow("the footage under clip right changed since");
  });

  it("still re-applies a trim when a later edit of the change takes away the overlap an earlier one made", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 10, 0, { id: "a" }), makeMediaClip("m1", 10, 20, 10, { id: "b" }),
      makeMediaClip("m1", 20, 30, 20, { id: "c" }), makeMediaClip("m1", 30, 40, 30, { id: "d" })];
    const head = applyOps(base, [{ op: "rippleDelete", start: 35, end: 36 }]);
    const changes: TimelineOp[][] = [
      // `b` moves over the end of `a`, and the trim then takes that end off.
      [{ op: "moveClip", clipId: "b", timelineIn: 5 }, { op: "updateClip", clipId: "a", patch: { sourceOut: 5 } }],
      // A clip laid over `a` goes again after the trim.
      [{ op: "addClip", trackId: "v1", clip: makeMediaClip("m2", 0, 4, 2, { id: "over" }) },
        { op: "updateClip", clipId: "a", patch: { sourceOut: 8 } }, { op: "removeClip", clipId: "over" }],
    ];
    for (const ops of changes) {
      const to = applyOps(base, ops);
      const plan = planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges });
      expect(plan.kind).toBe("rebased");
    }
  });

  it("still re-applies a trim onto a moved cut when the change or the cut has a crossfade of its own", () => {
    const base = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 30 }]);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 10, 0, { id: "a" }), makeMediaClip("m1", 10, 20, 10, { id: "b" }),
      makeMediaClip("m1", 20, 30, 20, { id: "c" }), makeMediaClip("m1", 30, 40, 30, { id: "d" })];
    // A centered one-second crossfade at 10: each side reaches half a second into the other.
    const crossfade: TimelineOp[] = [
      { op: "updateClip", clipId: "a", patch: { sourceOut: 10.5, audioFadeOut: 1 } },
      { op: "updateClip", clipId: "b", patch: { sourceIn: 9.5, timelineIn: 9.5, audioFadeIn: 1 } },
    ];
    const trim: TimelineOp = { op: "updateClip", clipId: "c", patch: { sourceOut: 28 } };
    const cut: TimelineOp = { op: "rippleDelete", start: 34, end: 35 };
    const crossfaded = applyOps(base, crossfade);
    // In the change, in the cut approved since, and in the version both were made on.
    const cases: Array<[Timeline, TimelineOp[], TimelineOp[]]> = [
      [base, [...crossfade, trim], [cut]], [base, [trim], [...crossfade, cut]], [crossfaded, [trim], [cut]],
    ];
    for (const [from, ops, headOps] of cases) {
      const to = applyOps(from, ops);
      const head = applyOps(from, headOps);
      const plan = planApply({ from, to, head, ops, changeRanges: diffTimelines(from, to).ranges });
      expect(plan.kind).toBe("rebased");
      expect(plan.kind === "rebased" ? plan.timeline.tracks[0]!.clips : []).toMatchObject([
        { id: "a", timelineIn: 0, sourceOut: 10.5 }, { id: "b", timelineIn: 9.5, sourceIn: 9.5 }, { id: "c", timelineIn: 20, sourceOut: 28 },
        { id: "d", timelineIn: 30, sourceIn: 30, sourceOut: 34 }, { timelineIn: 34, sourceIn: 35, sourceOut: 40 },
      ]);
    }
  });

  it("refuses to merge a whole-timeline replacement onto a moved cut", () => {
    const base = take();
    const head = applyOps(base, A);
    const to = timelineFromKeepRanges(P, "m1", [{ start: 0, end: 8 }]);
    const plan = planApply({ from: base, to, head, changeRanges: diffTimelines(base, to).ranges });
    expect(plan.kind).toBe("conflict");
  });
});

describe("parallel clip properties", () => {
  it("reanchors all clips and timed words of a new track after an earlier ripple", () => {
    const base = take();
    const track = makeTrack("caption", "Captions");
    track.clips.push({ id: "line", kind: "caption", enabled: true, text: "hello", timelineIn: 7, timelineOut: 8,
      words: [{ text: "hello", start: 7, end: 8 }] });
    const ops: TimelineOp[] = [{ op: "addTrack", track }];
    const to = applyOps(base, ops);
    const approveAfterCut = (start: number, end: number) => planApply({ from: base, to, ops,
      head: applyOps(base, [{ op: "rippleDelete", start, end }]), changeRanges: diffTimelines(base, to).ranges });
    const plan = approveAfterCut(1, 3);
    expect(plan.kind).toBe("rebased");
    if (plan.kind === "rebased") expect(plan.timeline.tracks.at(-1)?.clips).toMatchObject([
      { timelineIn: 5, timelineOut: 6, words: [{ start: 5, end: 6 }] },
    ]);
    expect(approveAfterCut(7.1, 7.9).kind).toBe("conflict");
  });

  function scene() {
    const base = take();
    const captions = makeTrack("caption", "Captions", "subs");
    captions.clips.push({ kind: "caption", id: "line", enabled: true, timelineIn: 5, timelineOut: 8, text: "helo" });
    base.tracks.push(captions);
    base.tracks[1]!.clips.push(makeMediaClip("song", 0, 20, 0, { id: "music" }));
    return base;
  }

  const update = (clipId: string, patch: Record<string, unknown>): TimelineOp => ({ op: "updateClip", clipId, patch });
  const correct = update("line", { text: "hello" });
  const lower = update("music", { volume: 0.4 });

  function approve(base: Timeline, head: Timeline, ops: TimelineOp[], spots?: number[]) {
    const to = applyOps(base, ops);
    return planApply({ from: base, to, head, ops, changeRanges: diffTimelines(base, to).ranges, spots });
  }

  it("preserves a caption correction and a music level change in either order", () => {
    const base = scene();
    for (const [first, second] of [[correct, lower], [lower, correct]] as const) {
      expect(approve(base, applyOps(base, [first]), [second])).toEqual({ kind: "rebased", timeline: applyOps(base, [first, second]) });
    }
  });

  it("merges different properties on one clip and rejects competing writes", () => {
    const base = scene();
    const clip = base.tracks[0]!.clips[0]!.id;
    const gain = update(clip, { volume: 0.6 });
    const head = applyOps(base, [gain]);
    const dim = update(clip, { opacity: 0.8 });
    expect(approve(base, head, [dim])).toEqual({ kind: "rebased", timeline: applyOps(head, [dim]) });
    expect(approve(base, head, [update(clip, { volume: 0.2 })]).kind).toBe("conflict");
    const wordChange = update("line", { words: [{ text: "hi", start: 5, end: 6 }] });
    expect(approve(base, applyOps(base, [wordChange]), [correct]).kind).toBe("conflict");
  });

  it("requires review if the underlying dialogue changed even when the caption and music survive", () => {
    const base = scene();
    const cut: TimelineOp = { op: "rippleDelete", start: 6, end: 7, trackIds: ["v1"] };
    expect(approve(base, applyOps(base, [cut]), [correct]).kind).toBe("conflict");
    expect(approve(base, applyOps(base, [correct]), [cut]).kind).toBe("conflict");
    const replace = update(base.tracks[0]!.clips[0]!.id, { mediaId: "other-speaker" });
    expect(approve(base, applyOps(base, [replace]), [correct]).kind).toBe("conflict");
  });

  it("carries corrected word timings along with a caption after an earlier cut", () => {
    const base = scene();
    const head = applyOps(base, [{ op: "rippleDelete", start: 1, end: 2 }]);
    const plan = approve(base, head, [update("line", { text: "hello", words: [{ text: "hello", start: 5, end: 6 }] })]);
    expect(plan.kind).toBe("rebased");
    if (plan.kind === "rebased") expect(plan.timeline.tracks[2]!.clips[0]).toMatchObject({
      timelineIn: 4, text: "hello", words: [{ text: "hello", start: 4, end: 5 }],
    });
  });

  it("carries a word retimed to before its caption's start no earlier than the start of the video", () => {
    const words = [{ text: "hello", start: 5.5, end: 5.6 }, { text: "there", start: 5.6, end: 6 }];
    const base = applyOps(scene(), [update("line", { timelineIn: 5.5, text: "hello there", words })]);
    // The opening goes up to a moment before the caption, while the correction to its first word waits.
    const head = applyOps(base, [{ op: "rippleDelete", start: 0, end: 5.25 }]);
    const plan = approve(base, head, [update("line", { words: [{ ...words[0], start: 5.1 }, words[1]] })]);
    expect(plan.kind === "conflict" ? plan.reason : plan.kind).toBe("rebased");
    if (plan.kind === "rebased") expect(plan.timeline.tracks[2]!.clips[0]).toMatchObject({
      timelineIn: 0.25, words: [{ text: "hello", start: 0, end: expect.closeTo(0.35, 9) }, { text: "there", start: expect.closeTo(0.35, 9), end: 0.75 }],
    });
  });

  it("carries word timings with a caption that is retimed too, after an earlier cut", () => {
    const base = scene();
    const head = applyOps(base, [{ op: "rippleDelete", start: 0, end: 1 }]);
    const plan = approve(base, head, [update("line", { timelineIn: 5, timelineOut: 6.5, words: [{ text: "hi", start: 5, end: 6.5 }] })]);
    expect(plan.kind).toBe("rebased");
    if (plan.kind === "rebased") expect(plan.timeline.tracks[2]!.clips[0]).toMatchObject({
      timelineIn: 4, timelineOut: 5.5, words: [{ text: "hi", start: 4, end: 5.5 }],
    });
  });

  it("keeps word timings where the caption is when only the caption part of a cut and a retiming is approved", () => {
    const base = scene();
    const ops: TimelineOp[] = [{ op: "rippleDelete", start: 1, end: 2 }, update("line", { text: "hi", words: [{ text: "hi", start: 4, end: 5 }] })];
    const to = applyOps(base, ops);
    const ranges = diffTimelines(base, to).ranges;
    const captionSpot = ranges.findIndex((r) => r.start >= 3);
    expect(captionSpot).toBeGreaterThanOrEqual(0);
    const plan = planApply({ from: base, to, head: base, ops, changeRanges: ranges, spots: [captionSpot] });
    expect(plan.kind).toBe("partial");
    if (plan.kind === "partial") expect(plan.timeline.tracks[2]!.clips[0]).toMatchObject({
      timelineIn: 5, timelineOut: 8, text: "hi", words: [{ text: "hi", start: 5, end: 6 }],
    });
  });

  it("preserves ten independent corrections submitted against one cut, in reverse approval order", () => {
    const base = scene();
    const track = base.tracks[2]!;
    track.clips = Array.from({ length: 10 }, (_, i) => ({
      kind: "caption", id: `line-${i}`, timelineIn: i, timelineOut: i + 1, enabled: true, text: "draft",
    }));
    const ops = track.clips.map((c, i) => update(c.id, { text: `final ${i}` }));
    let head = base;
    for (const edit of [...ops].reverse()) {
      const plan = approve(base, head, [edit]);
      expect(plan.kind).toBe(head === base ? "fast-forward" : "rebased");
      if (plan.kind === "conflict") throw Error(plan.reason);
      head = plan.timeline;
    }
    expect(head).toEqual(applyOps(base, ops));
  });

  it("checks only the selected caption when partially approving a batch", () => {
    const base = scene();
    base.tracks[2]!.clips.push({ kind: "caption", id: "later", enabled: true, timelineIn: 12, timelineOut: 15, text: "later" });
    const head = applyOps(base, [lower, update("later", { text: "approved" })]);
    const edits = [correct, update("later", { text: "competing" })];
    expect(approve(base, head, edits, [0])).toEqual({ kind: "partial", timeline: applyOps(head, [correct]) });
    expect(approve(base, head, edits, [1]).kind).toBe("conflict");
  });
});

describe("approving some spots of a batch", () => {
  it("recognizes descending dialogue cuts only when the saved diff matches each original removal and join", () => {
    const base = take();
    const ops: TimelineOp[] = [{ op: "rippleDelete", start: 12.11, end: 13.24 }, { op: "rippleDelete", start: 3.13, end: 4.41 }];
    const to = applyOps(base, ops);
    const diff = diffTimelines(base, to, 29.97);
    const owners = independentCutSpots(base, ops, diff.spots, 29.97);
    expect(owners).toEqual([1, 0]);
    for (const i of [0, 1]) {
      const plan = planApply({ from: base, to, head: base, ops, spots: [i], changeRanges: diff.ranges, fps: 29.97 }, owners);
      expect(plan.kind).toBe("partial");
      if (plan.kind === "partial") expect(changedSpots(base, plan.timeline)[0]!.before.start).toBeCloseTo(diff.spots[i]!.before.start, 8);
    }
    expect(independentCutSpots(base, [...ops].reverse(), diff.spots, 29.97)).toBeUndefined();
    expect(independentCutSpots(base, ops, [diff.spots[1]!, diff.spots[0]!], 29.97)).toBeUndefined();
    expect(independentCutSpots(base, [{ op: "rippleDelete", start: 12.11, end: 13.24, trackIds: ["v1"] }, ops[1]!], diff.spots, 29.97)).toBeUndefined();
    const edited = applyOps(base, [{ op: "updateClip", clipId: base.tracks[0]!.clips[0]!.id, patch: { audioFadeIn: 0.3 } }]);
    expect(independentCutSpots(edited, ops, diff.spots, 29.97)).toBeUndefined();
  });

  it("uses the replay verifier for sub-frame cuts whose skipped removal can round away", () => {
    const base = take();
    const ops: TimelineOp[] = [{ op: "rippleDelete", start: 2.004, end: 2.021 }, { op: "rippleDelete", start: .5, end: .54 }];
    const to = applyOps(base, ops);
    const diff = diffTimelines(base, to);
    expect(diff.spots.length).toBe(2);
    expect(independentCutSpots(base, ops, diff.spots, 30)).toBeUndefined();
    expect(canApproveSpots(base, ops, diff.ranges)).toBe(false);
  });

  it.each([[166, 171, 40, 42, 0], [166, 169, 42, 45.5, 0], [166, 171, 42, 50, 1 - 1e-7 / 30]])(
    "keeps a retained half-frame midpoint identical while approving separate cuts (%i–%i, %i–%i, offset %f)",
    (a, b, c, d, offset) => {
      const base = timelineFromKeepRanges(P, "take", [{ start: offset, end: offset + 10 }]);
      const fps = 30;
      const ops: TimelineOp[] = [
        { op: "rippleDelete", start: a / fps, end: b / fps },
        { op: "rippleDelete", start: c / fps, end: d / fps },
      ];
      const to = applyOps(base, ops);
      const diff = diffTimelines(base, to, fps);
      const owners = independentCutSpots(base, ops, diff.spots, fps);
      expect(owners).toEqual([1, 0]);
      expect(assignSpots(base, ops, diff.ranges, fps)).toEqual(owners);
      for (const spot of [0, 1]) {
        const plan = planApply({ from: base, to, head: base, ops, spots: [spot], changeRanges: diff.ranges, fps }, owners);
        expect(plan.kind).toBe("partial");
        if (plan.kind === "partial") {
          const skipped = changedSpots(plan.timeline, to, { fps });
          expect(skipped).toHaveLength(1);
          expect(skipped[0]!.after.end).toBe(skipped[0]!.after.start);
        }
      }
    },
  );

  it("requires a single decision for a track operation that changes two spots", () => {
    const base = take();
    const clips = [0, 5].map((start) => ({
      kind: "caption" as const, id: `c${start}`, enabled: true, timelineIn: start, timelineOut: start + 1, text: "caption",
    }));
    base.tracks.push({ id: "cap", kind: "caption", name: "Captions", muted: false, hidden: false, clips });
    const ops: TimelineOp[] = [{ op: "updateTrack", trackId: "cap", patch: { hidden: true } }];
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    expect(changeRanges).toEqual([{ start: 0, end: 1 }, { start: 5, end: 6 }]);
    expect(canApproveSpots(base, ops, changeRanges)).toBe(false);
    for (const head of [base, applyOps(base, [{ op: "rippleDelete", start: 12, end: 13 }])]) {
      for (const spots of [[0], [1]]) {
        expect(planApply({ from: base, to, head, ops, changeRanges, spots })).toMatchObject({ kind: "conflict", spotsUnsupported: true });
      }
    }
    expect(planApply({ from: base, to, head: base, ops, changeRanges, spots: [0, 1] })).toEqual({ kind: "fast-forward", timeline: to });
    const masked: TimelineOp[] = [{ op: "removeClip", clipId: "c0" }, ...ops];
    const maskedTarget = applyOps(base, masked);
    expect(canApproveSpots(base, masked, changeRanges)).toBe(false);
    expect(planApply({ from: base, to: maskedTarget, head: base, ops: masked, changeRanges, spots: [1] })).toMatchObject({ kind: "conflict", spotsUnsupported: true });
  });

  it("assigns separated caption corrections in operation order and verifies a partial approval", () => {
    const base = take();
    const clip = (id: string, start: number) => ({ kind: "caption" as const, id, enabled: true,
      timelineIn: start, timelineOut: start + 1, text: "Draft" });
    const track = makeTrack("caption", "Subtitles");
    track.clips = [clip("first", 0.1), { ...clip("last", 6.1), timelineOut: 7.2 }];
    base.tracks.push(track);
    const edits: TimelineOp[] = [
      { op: "updateClip", clipId: "last", patch: { text: "Last correction" } },
      { op: "updateClip", clipId: "first", patch: { text: "First correction" } },
    ];
    const to = applyOps(base, edits);
    const diff = diffTimelines(base, to);
    const owners = independentClipSpots(base, edits, diff.ranges, 0.3, 30, diff.spots);
    expect(owners).toEqual([1, 0]);
    const plan = planApply({ from: base, to, head: base, ops: edits, changeRanges: diff.ranges, spots: [0] }, owners);
    expect(plan).toEqual({ kind: "partial", timeline: applyOps(base, [edits[1]!]) });
    expect(independentClipSpots(base, [edits[0]!, edits[0]!], diff.ranges, 0.3, 30, diff.spots)).toBeUndefined();
    track.clips.reverse();
    expect(independentClipSpots(base, edits, diff.ranges, 0.3, 30, diff.spots)).toBeUndefined();
  });

  it("applies only the chosen cuts, even when later cuts were written after earlier ones", () => {
    const base = take();
    // Three filler-word cuts written front to back, each in the coordinates
    // left by the previous one (source 2.0–2.3, 8.0–8.4, 12.0–12.5).
    const ops: TimelineOp[] = [
      { op: "rippleDelete", start: 2, end: 2.3 },
      { op: "rippleDelete", start: 7.7, end: 8.1 },
      { op: "rippleDelete", start: 11.3, end: 11.8 },
    ];
    const to = applyOps(base, ops);
    const ranges = diffTimelines(base, to).ranges;
    expect(ranges).toHaveLength(3);
    expect(canApproveSpots(base, ops, ranges)).toBe(true);
    const plan = planApply({ from: base, to, head: base, ops, spots: [0, 2], changeRanges: ranges });
    expect(plan.kind).toBe("partial");
    if (plan.kind !== "partial") return;
    const tl = plan.timeline;
    expect(timelineDuration(tl)).toBeCloseTo(20 - 0.3 - 0.5, 5);
    close(sourceAt(tl, 1), 1);
    close(sourceAt(tl, 7.9), 8.2); // the middle cut (8.0–8.4) was kept out, so its words remain
    close(sourceAt(tl, 11.8), 12.6); // the last cut (12.0–12.5) applied

    // The current head already contains the skipped middle cut.
    const head = applyOps(base, [{ op: "rippleDelete", start: 8, end: 8.4 }]);
    const moved = planApply({ from: base, to, head, ops, spots: [0, 2], changeRanges: ranges });
    expect(moved.kind).toBe("partial");
    if (moved.kind === "partial") expect(changedSpots(moved.timeline, to)).toEqual([]);
  });
});

describe("footage cut since an edit was made", () => {
  it("refuses an edit that brings cut footage back as a new clip, as it refuses a trim that does", () => {
    const base = take();
    base.tracks.push(makeTrack("video", "Overlay", "v2"));
    const head = applyOps(base, [{ op: "rippleDelete", start: 6, end: 9 }]);
    // Laid over the start: the part of the take the current version cut, as its own clip.
    const ops: TimelineOp[] = [{ op: "addClip", trackId: "v2", clip: makeMediaClip("m1", 6, 9, 1, { id: "back" }) }];
    expect(() => replayOps(base, ops, head)).toThrow("the footage under clip back changed since");
    // Footage the current version kept is fine.
    expect(replayOps(base, [{ op: "addClip", trackId: "v2", clip: makeMediaClip("m1", 12, 14, 1, { id: "kept" }) }], head)
      .tracks.find(t => t.id === "v2")!.clips).toMatchObject([{ id: "kept", sourceIn: 12 }]);
  });

  it("refuses a picture trim into footage cut from the picture alone, while the sound still plays it", () => {
    const base = emptyTimeline(P);
    base.tracks[0]!.clips = [makeMediaClip("m1", 0, 10, 0, { id: "v1a", volume: 0 }), makeMediaClip("m1", 10, 20, 15, { id: "v1b", volume: 0 })];
    base.tracks[1]!.clips = [makeMediaClip("m1", 0, 20, 0, { id: "sound" })];
    const head = applyOps(base, [{ op: "removeClip", clipId: "v1b" }]);
    const ops: TimelineOp[] = [{ op: "updateClip", clipId: "v1a", patch: { sourceOut: 15 } }];
    expect(() => replayOps(base, ops, head)).toThrow("the footage under clip v1a changed since");
  });

  it("refuses turning back on a clip whose footage was cut since", () => {
    const base = take();
    base.tracks.push({ ...makeTrack("video", "Overlay", "v2"), clips: [{ ...makeMediaClip("m1", 6, 9, 1, { id: "spare" }), enabled: false }] });
    const head = applyOps(base, [{ op: "rippleDelete", start: 6, end: 9 }]);
    expect(() => replayOps(base, [{ op: "updateClip", clipId: "spare", patch: { enabled: true } }], head)).toThrow("the footage under clip spare changed since");
  });
});

it("sees a transition from a colour card change the card's side of the join too", () => {
  const base = emptyTimeline(P);
  const card = { id: "card", kind: "color" as const, color: "#ff0000", timelineIn: 0, timelineOut: 4, enabled: true, opacity: 1 };
  base.tracks[0]!.clips = [card, makeMediaClip("m1", 0, 4, 4, { id: "shot" })];
  // A join a hair apart, as ripples leave them, is still the join the transition plays at.
  base.tracks[0]!.clips[1]!.timelineIn = 4.0004;
  const to = applyOps(base, [{ op: "updateClip", clipId: "shot", patch: { transitionIn: { type: "dissolve", duration: 1, direction: "left" } } }]);
  const spots = changedSpots(base, to);
  expect(spots).toHaveLength(1);
  expect(spots[0]!.after.start).toBeCloseTo(3.5, 3);
  expect(spots[0]!.after.end).toBeCloseTo(4.5, 3);
});

describe("mapping edits across holds and reversed shots", () => {
  it("keeps a marker's offset inside a moved freeze and respects the sides of its joins", () => {
    const base = emptyTimeline(P);
    base.tracks[0]!.clips = [
      makeMediaClip("cam", 0, 3, 0),
      makeMediaClip("cam", 20, 30, 3, { id: "held", freezeFrame: true }),
      makeMediaClip("cam", 30, 34, 13),
    ];
    const current = applyOps(base, [{ op: "rippleDelete", start: 1, end: 2 }]);
    const map = makeTimeMap(base, current);
    expect(map(3, "right")).toBe(2);
    expect(map(13, "left")).toBe(12);
    expect(map(13, "right")).toBe(12);
    expect(rebaseOp({ op: "addMarker", marker: { id: "m", time: 7, end: 9, kind: "note", text: "", resolved: false } }, map, current))
      .toMatchObject({ marker: { time: 6, end: 8 } });
    const shortened = applyOps(current, [{ op: "updateClip", clipId: "held", patch: { sourceOut: 22 } }]);
    expect(makeTimeMap(base, shortened)(7, "right")).toBeNull();
  });

  it("finds the right side of a reversed split after an earlier cut and an inserted gap", () => {
    const base = emptyTimeline(P);
    base.tracks[0]!.clips = [makeMediaClip("cam", 10, 20, 0, { reverse: true })];
    const current = applyOps(base, [
      { op: "rippleInsertGap", at: 6, duration: 3 },
      { op: "rippleDelete", start: 1, end: 2 },
    ]);
    const map = makeTimeMap(base, current);
    expect(map(0, "right")).toBe(0);
    expect(map(6, "left")).toBe(5);
    expect(map(6, "right")).toBe(8);
    expect(map(10, "left")).toBe(12);
    expect(map(1.5)).toBeNull();
  });
});

it("reviews word timing changes for highlighted captions and ignores a ripple that only slides the cue", () => {
  const base = take();
  const track = makeTrack("caption", "Subtitles");
  base.tracks.push(track);
  const words = [{ text: "one", start: 5, end: 6 }, { text: "two", start: 6, end: 7 }];
  track.clips.push({ id: "cue", kind: "caption", enabled: true, text: "one two", timelineIn: 5, timelineOut: 7, words });
  const retime = () => applyOps(base, [{ op: "updateClip", clipId: "cue", patch: {
    words: [{ ...words[0], end: 6.5 }, { ...words[1], start: 6.5 }],
  } }]);
  expect(diffTimelines(base, retime()).ranges).toEqual([]);
  base.captionStyle = { highlightColor: "#ffff00" };
  expect(diffTimelines(base, retime()).ranges).toEqual([{ start: 5, end: 7 }]);
  // Sliding the cue alone changes the highlight even where the text stays visible.
  const moved = applyOps(base, [{ op: "moveClip", clipId: "cue", timelineIn: 5.25 }]);
  expect(diffTimelines(base, moved).ranges).toEqual([{ start: 5, end: 7.25 }]);
  const shifted = applyOps(base, [{ op: "rippleDelete", start: 1, end: 2 }]);
  expect(diffTimelines(base, shifted).ranges).toEqual([{ start: 1, end: 1 }]);
});

it("keeps independently selectable cuts through generated splits, also where the same footage plays again later", () => {
  const ops: TimelineOp[] = [
    { op: "rippleDelete", start: 2, end: 3 },
    { op: "rippleDelete", start: 11, end: 12 },
  ];
  for (const base of [take(), timelineFromKeepRanges(P, "m1", [{ start: 0, end: 20 }, { start: 0, end: 20 }])]) {
    const to = applyOps(base, ops);
    const changeRanges = diffTimelines(base, to).ranges;
    const owners = assignSpots(base, ops, changeRanges);
    expect(owners).toEqual([0, 1]);
    for (const [i, start] of [2, 12].entries()) {
      const plan = planApply({ from: base, to, head: base, ops, changeRanges, spots: [i] }, owners);
      expect(plan).toMatchObject({ kind: "partial", timeline: { tracks: [{ clips: [
        { sourceIn: 0, sourceOut: start }, { sourceIn: start + 1, sourceOut: 20 }, ...base.tracks[0]!.clips.slice(1).map(() => ({ sourceIn: 0, sourceOut: 20 })),
      ] }, { clips: [] }] } });
    }
  }
});
