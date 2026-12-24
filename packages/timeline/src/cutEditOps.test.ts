import { describe, expect, it } from "vitest";
import { applyOps, type TimelineOp } from "./ops.js";
import { expandCutEdits } from "./cutEditOps.js";
import { crossfadeJoins } from "./joinCrossfade.js";
import { adjustCut, putBackCut } from "./putBack.js";
import { expandSplitJoins, splitJoinOps } from "./splitJoin.js";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { MediaClip, Timeline } from "./timelineSchema.js";
import { clipEnd, sourceAt, timelineDuration } from "./time.js";

const FPS = 30;

function multiTrackFixture() {
  const tl = emptyTimeline("prj_cut_ops");
  // Video + synced audio with two cuts: [10..12] removed at t=10, and [18..20] removed at t=16.
  tl.tracks[0]!.clips = [
    makeMediaClip("cam", 0, 10, 0),
    makeMediaClip("cam", 12, 18, 10),
    makeMediaClip("cam", 20, 30, 16),
  ];
  tl.tracks[1]!.clips = [
    makeMediaClip("mic", 0, 10, 0),
    makeMediaClip("mic", 12, 18, 10),
    makeMediaClip("mic", 20, 30, 16),
  ];
  tl.markers.push({ id: "mk1", time: 18, kind: "note", text: "after both cuts", resolved: false });
  return crossfadeJoins(tl, undefined, [], 2 / FPS).timeline;
}

const media = ["cam", "music"].map(id => ({ id, name: id, kind: "video", path: id, duration: 100 })) as MediaAsset[];

/** 20–50 s of a take, played as `extra` says, over music from its start. */
function overMusic(extra: Partial<MediaClip>) {
  const tl = emptyTimeline("prj_cut_ops");
  tl.tracks[0]!.clips = [makeMediaClip("cam", 20, 50, 0, extra)];
  tl.tracks[1]!.clips = [makeMediaClip("music", 0, timelineDuration(tl), 0)];
  return tl;
}

/** Which moment of its recording each track plays, ten times a second. */
const playing = (tl: Timeline) => Array.from({ length: Math.round(timelineDuration(tl) * 10) }, (_, i) => tl.tracks.map(track => {
  const t = (i + 0.5) / 10, clip = track.clips.find((c): c is MediaClip => c.kind === "media" && c.timelineIn <= t && clipEnd(c) > t);
  return clip && Math.round(sourceAt(clip, t) * 1e3) / 1e3;
}));

/** Every clip and marker, whatever id a clip has. */
const plays = ({ tracks, markers }: Timeline) => ({ tracks: tracks.map(t => t.clips.map(({ id: _id, ...clip }) => clip)), markers });

describe("expandCutEdits", () => {
  it("restores a cut across synced tracks with crossfades and markers matching putBackCut", () => {
    const before = multiTrackFixture();
    const { ops, edits } = expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 10 }]);
    const applied = applyOps(before, ops as Parameters<typeof applyOps>[1]);
    const direct = putBackCut(before, 10, 2, FPS)!;

    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ op: "restoreCut", at: 10, shift: 2, restored: true, range: { start: 10, end: 12 } });
    expect(applied.tracks).toEqual(direct.tracks);
    expect(applied.markers).toEqual(direct.markers);
    expect(timelineDuration(applied)).toBeCloseTo(timelineDuration(before) + 2, 5);
  });

  it("handles multiple restoreCut ops in one call using base-version times in either order", () => {
    const before = multiTrackFixture();
    const asc = expandCutEdits(before, undefined, FPS, [
      { op: "restoreCut", at: 10 },
      { op: "restoreCut", at: 16 },
    ]);
    const desc = expandCutEdits(before, undefined, FPS, [
      { op: "restoreCut", at: 16 },
      { op: "restoreCut", at: 10 },
    ]);
    const tlAsc = applyOps(before, asc.ops as Parameters<typeof applyOps>[1]);
    const tlDesc = applyOps(before, desc.ops as Parameters<typeof applyOps>[1]);

    // Both cuts restored -> single unbroken clip [0..30] on each track.
    for (const tl of [tlAsc, tlDesc]) {
      expect(tl.tracks[0]!.clips).toHaveLength(1);
      expect(tl.tracks[1]!.clips).toHaveLength(1);
      expect(timelineDuration(tl)).toBeCloseTo(30, 5);
      expect(tl.markers[0]!.time).toBeCloseTo(22, 5);
    }
  });

  it("finds a join by its base time after a ripple earlier in the same save moved it", () => {
    const before = multiTrackFixture();
    const { ops, edits } = expandCutEdits(before, undefined, FPS, [
      { op: "rippleDelete", start: 2, end: 3 },
      { op: "restoreCut", at: 16 },
    ]);
    const applied = applyOps(before, ops as Parameters<typeof applyOps>[1]);
    const direct = putBackCut(applyOps(before, [{ op: "rippleDelete", start: 2, end: 3 }]), 15, 2, FPS)!;
    const noIds = (tl: typeof before) => tl.tracks.map(t => t.clips.map(({ id: _id, ...clip }) => clip));
    expect(noIds(applied)).toEqual(noIds(direct));
    expect(edits[0]).toMatchObject({ op: "restoreCut", at: 15, range: { start: 15, end: 17 } });
    // A gap opened before it moves it the other way, and a ripple after it moves where it's reported.
    const gap = expandCutEdits(before, undefined, FPS, [{ op: "rippleInsertGap", at: 2, duration: 1 }, { op: "restoreCut", at: 10 }]);
    expect(gap.edits[0]).toMatchObject({ at: 11, range: { start: 11, end: 13 } });
    const after = expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 16 }, { op: "rippleDelete", start: 2, end: 3 }]);
    expect(after.edits[0]).toMatchObject({ range: { start: 15, end: 17 } });
  });

  it.each<[string, TimelineOp[], number]>([
    ["a removal in the shot before it", [{ op: "rippleDelete", start: 4, end: 5 }], 9],
    ["a removal in the shot after it", [{ op: "rippleDelete", start: 12, end: 13 }], 10],
    ["a gap in the shot before it", [{ op: "rippleInsertGap", at: 4, duration: 1 }], 11],
    ["a gap in the shot after it", [{ op: "rippleInsertGap", at: 12, duration: 1 }], 10],
    ["a split that gives its new clip no id", [{ op: "splitClip", clipId: "shot", at: 4 }], 10],
    ["a removal in what another left of the shot before it", [{ op: "rippleDelete", start: 3, end: 4 }, { op: "rippleDelete", start: 5, end: 6 }], 8],
  ])("puts back and moves a cut in the same save as %s", (_, steps, at) => {
    const before = multiTrackFixture();
    before.tracks[0]!.clips[0]!.id = "shot";
    // Up before its first word is said: a removal that starts there takes all it leaves with it.
    before.tracks.push({ ...makeTrack("caption", "Captions"), clips: [{ id: "line", kind: "caption", enabled: true, timelineIn: 11.5, timelineOut: 15,
      text: "so there", words: [{ text: "so", start: 12.4, end: 13.4 }, { text: "there", start: 13.5, end: 14 }] }] });
    const alone = applyOps(before, steps);
    const restored = expandCutEdits(before, undefined, FPS, [...steps, { op: "restoreCut", at: 10 }]);
    expect(plays(applyOps(before, restored.ops as TimelineOp[]))).toEqual(plays(putBackCut(alone, at, 2, FPS)!));
    const moved = expandCutEdits(before, undefined, FPS, [...steps, { op: "adjustCut", at: 10, deltaStart: 0.5 }]);
    expect(plays(applyOps(before, moved.ops as TimelineOp[]))).toEqual(plays(adjustCut(alone, at, 2, 0.5, 0, FPS)!));
  });

  it.each<[string, TimelineOp[]]>([
    ["", []],
    [", and a removal in the shot it leads out of", [{ op: "rippleDelete", start: 6, end: 7 }]],
  ])("moves the sound a J cut before it in the same save lays%s", (_, steps) => {
    const before = emptyTimeline("prj_cut_ops");
    before.tracks[0]!.clips = [makeMediaClip("cam", 0, 4, 0, { id: "a" }), makeMediaClip("cam", 6, 10, 4, { id: "b" }), makeMediaClip("cam", 40, 50, 8, { id: "c" })];
    const heard = media.map(m => ({ ...m, hasAudio: true }));
    const { ops } = expandCutEdits(before, heard, FPS, [...steps, { op: "splitJoin", leftClipId: "b", rightClipId: "c", leads: 0.2 }, { op: "restoreCut", at: 4 }]);
    const cut = applyOps(before, steps);
    const split = applyOps(cut, splitJoinOps(cut, heard, FPS, [{ clipId: "c", shift: -0.2 }]).ops);
    expect(plays(applyOps(before, expandSplitJoins(before, heard, FPS, ops).ops))).toEqual(plays(putBackCut(split, 4, 2, FPS)!));
  });

  it("moves an edge that only the sound an L cut lays in the same save reaches, also after a removal in the shot it runs on from", () => {
    const before = emptyTimeline("prj_cut_ops");
    before.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0, { id: "a" }), makeMediaClip("cam", 12, 13, 10, { id: "b" }), makeMediaClip("cam", 15, 25, 11, { id: "c" })];
    const heard = media.map(m => ({ ...m, hasAudio: true }));
    /** From where to where the first shot's own sound plays, and what of the take. */
    const sound = (removed: TimelineOp[]) => {
      const { ops } = expandCutEdits(before, heard, FPS, [...removed, { op: "splitJoin", leftClipId: "a", rightClipId: "b", trails: 0.5 }, { op: "adjustCut", at: 11, deltaStart: -0.7 }]);
      const saved = applyOps(before, expandSplitJoins(before, heard, FPS, ops).ops);
      return saved.tracks.find(t => t.id.endsWith("_dialogue"))!.clips.map(c => c.kind === "media" && [c.timelineIn, clipEnd(c), c.sourceIn, c.sourceOut].map(n => Math.round(n * 1000) / 1000));
    };
    expect(sound([])).toEqual([[0, 10.3, 0, 10.3]]);
    expect(sound([{ op: "rippleDelete", start: 4, end: 5 }])).toEqual([[4, 9.3, 5, 10.3]]);
  });

  it("leaves the steps before a put-back as they were written where it names none of the pieces they made", () => {
    const before = multiTrackFixture();
    const steps: TimelineOp[] = [{ op: "rippleDelete", start: 2, end: 3 }, { op: "splitClip", clipId: before.tracks[0]!.clips[0]!.id, at: 1 }, { op: "rippleInsertGap", at: 4, duration: 1 }];
    const { ops } = expandCutEdits(before, undefined, FPS, [...steps, { op: "restoreCut", at: 16 }]);
    expect(ops.slice(0, 3)).toEqual(steps);
    expect(ops.slice(3).map(op => op.op)).not.toContain("splitClip");
  });

  it("adjusts cut edges by deltaStart/deltaEnd and sourceOut/sourceIn, matching adjustCut", () => {
    const before = multiTrackFixture();
    const byDelta = expandCutEdits(before, undefined, FPS, [{ op: "adjustCut", at: 10, deltaStart: 0.5, deltaEnd: -0.5 }]);
    const bySource = expandCutEdits(before, undefined, FPS, [{ op: "adjustCut", at: 10, sourceOut: 10.5, sourceIn: 11.5 }]);
    const tlDelta = applyOps(before, byDelta.ops as Parameters<typeof applyOps>[1]);
    const tlSource = applyOps(before, bySource.ops as Parameters<typeof applyOps>[1]);
    const direct = adjustCut(before, 10, 2, 0.5, -0.5, FPS)!;

    expect(tlDelta.tracks).toEqual(direct.tracks);
    expect(tlSource.tracks).toEqual(direct.tracks);
    expect(timelineDuration(tlDelta)).toBeCloseTo(timelineDuration(before) + 1, 5);
    expect(byDelta.edits[0]).toMatchObject({ op: "adjustCut", at: 10.5, shift: 1 });
  });

  it("says an adjustment under half a frame makes no change, rather than list a cut that didn't move", () => {
    const before = multiTrackFixture();
    for (const by of [{ deltaStart: 0.01 }, { deltaEnd: -0.012 }, { deltaStart: 0.01, deltaEnd: 0.01 }, { sourceOut: 10.01 }]) {
      expect(() => expandCutEdits(before, undefined, FPS, [{ op: "adjustCut", at: 10, ...by }, { op: "adjustCut", at: 16, deltaStart: 0.5 }]), JSON.stringify(by))
        .toThrow(/adjustCut at 10\.00 s makes no change/);
    }
    // One edge that moves is a change, however little is asked of the other.
    expect(expandCutEdits(before, undefined, FPS, [{ op: "adjustCut", at: 10, deltaStart: 0.01, deltaEnd: -0.5 }]).edits[0]!.shift).toBeCloseTo(0.5, 5);
  });

  it("reports a retry time on the saved version even when a previous instruction moved the next join", () => {
    const before = multiTrackFixture();
    const first = { op: "restoreCut" as const, at: 10 };
    expect(() => expandCutEdits(before, undefined, FPS, [first, { op: "restoreCut", at: 18 }]))
      .toThrow(/moved 18\.000 s to 20\.000 s.*nearest cut join on the saved version is at 16\.000 s/);
    expect(expandCutEdits(before, undefined, FPS, [first, { op: "restoreCut", at: 16 }]).edits[1]!.at).toBeCloseTo(18);
  });

  it("snaps slight rounding on `at` and reports the nearest join when no cut is at `at`", () => {
    const before = multiTrackFixture();
    // 10.01 is within tolerance of the join at 10.0.
    const { ops } = expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 10.01 }]);
    const restored = applyOps(before, ops as Parameters<typeof applyOps>[1]);
    expect(clipEnd(restored.tracks[0]!.clips[0]!)).toBeCloseTo(18, 5);

    // A check gives a join by where its incoming sound starts, half the crossfade early and rounded: a frame of
    // tolerance missed that by a hair, and two tries went on reading the right time back out of the refusal.
    for (const frames of [2, 6]) {
      const tl = crossfadeJoins(before, undefined, [10, 16], frames / FPS).timeline;
      const heard = 10 - frames / 2 / FPS;
      expect(tl.tracks.flatMap(t => t.clips).some(c => Math.abs(c.timelineIn - heard) < 1e-6)).toBe(true);
      const { edits } = expandCutEdits(tl, undefined, FPS, [{ op: "restoreCut", at: Math.floor(heard * 1000) / 1000 }]);
      expect(edits[0]).toMatchObject({ at: 10, restored: true });
    }

    expect(() => expandCutEdits(before, undefined, FPS, [{ op: "restoreCut", at: 13 }]))
      .toThrow(/No cut join at 13\.00 s\. The nearest cut join is at 10\.000 s\./);
  });

  it.each<[string, Partial<MediaClip>]>([
    ["is held", { freezeFrame: true }],
    ["plays backwards", { reverse: true }],
    ["changes speed", { speedKeyframes: [{ time: 0, speed: 1 }, { time: 4, speed: 2 }] }],
  ])("says how to give a cut's footage back where the clip before it %s", (_, extra) => {
    const before = emptyTimeline("prj_cut_ops"), shot = makeMediaClip("cam", 10, 20, 0, extra), at = clipEnd(shot);
    before.tracks[0]!.clips = [shot, makeMediaClip("cam", 25, 35, at)];
    expect(() => expandCutEdits(before, media, FPS, [{ op: "restoreCut", at }]))
      .toThrow(`Could not restore the cut at ${at.toFixed(2)} s: the clip before it is held, plays backwards or changes speed. Use adjustCut there with sourceIn 20.000 to give the footage back.`);
    const { edits } = expandCutEdits(before, media, FPS, [{ op: "adjustCut", at, sourceIn: 20 }]);
    expect(edits[0]).toMatchObject({ restored: true, shift: 5 });
  });

  it("gives back or takes as much as asked where a shot speeds up or slows down, from the footage it plays there", () => {
    const key = (time: number, speed: number) => ({ time, speed, ease: "linear" as const });
    const slows = overMusic({ speedKeyframes: [key(0, 3), key(6, 1)] }), speeds = overMusic({ speedKeyframes: [key(0, 1), key(10, 1), key(14, 3)] });
    const end = timelineDuration(speeds), at12 = sourceAt(speeds.tracks[0]!.clips[0] as MediaClip, 12);
    const cases = [
      ["2 s back at the start", slows, [0, 4], { op: "adjustCut", at: 0, deltaEnd: -2 }, [0, 2]],
      ["1 s more cut at the start", slows, [0, 4], { op: "adjustCut", at: 0, deltaEnd: 1 }, [0, 5]],
      ["2 s back at the end", speeds, [end - 4, end], { op: "adjustCut", at: end - 4, deltaStart: 2 }, [end - 2, end]],
      ["1 s more cut at the end", speeds, [end - 4, end], { op: "adjustCut", at: end - 4, deltaStart: -1 }, [end - 5, end]],
      ["1 s of a cut inside it back", speeds, [11, 13], { op: "adjustCut", at: 11, deltaStart: 1 }, [12, 13]],
      ["that cut up to a moment of the take", speeds, [11, 13], { op: "adjustCut", at: 11, sourceOut: at12 }, [12, 13]],
      ["the whole of it back", speeds, [11, 13], { op: "restoreCut", at: 11 }, undefined],
    ] as const;
    for (const [what, tl, [start, stop], op, left] of cases) {
      const head = applyOps(tl, [{ op: "rippleDelete", start, end: stop }]);
      const got = applyOps(head, expandCutEdits(head, media, FPS, [op]).ops as Parameters<typeof applyOps>[1]);
      expect(playing(got), what).toEqual(playing(left ? applyOps(tl, [{ op: "rippleDelete", start: left[0], end: left[1] }]) : tl));
    }
  });

  it("says a cut beside a shot on a ramp is restored only once all of its footage plays, and gives back no more than that", () => {
    const paced = (...keys: [time: number, speed: number][]) => ({ speedKeyframes: keys.map(([time, speed]) => ({ time, speed, ease: "linear" as const })) });
    // 20–26 s cut out of a take, whose last 4 s before the join, or first 4 s after it, slow to half speed or speed up to double.
    const cut = (left: ReturnType<typeof paced>, right: ReturnType<typeof paced>) => {
      const tl = emptyTimeline("prj_cut_ops"), clips = tl.tracks[0]!.clips;
      for (const [from, to, pace] of [[0, 16], [16, 20, left], [26, 30, right], [30, 60]] as const)
        clips.push(makeMediaClip("cam", from, to, clips.length ? clipEnd(clips.at(-1)!) : 0, pace));
      return tl;
    };
    const slows = cut(paced([0, 1], [2, 0.5]), paced([0, 1])), opensSlow = cut(paced([0, 1]), paced([0, 0.5], [2, 1]));
    const speedsUp = cut(paced([0, 1], [2, 2]), paced([0, 1])), opensFast = cut(paced([0, 1]), paced([0, 2], [2, 1]));
    // How much of it stays out, and how much longer the video gets.
    const cases = [
      [slows, { deltaStart: 6 }, 3, 6], [slows, { deltaStart: 3, deltaEnd: -3 }, 1.5, 6], [slows, { sourceOut: 23.71 }, 2.2833, 7.4333],
      [slows, { sourceOut: 26 }, 0, 12], [slows, { sourceOut: 23, sourceIn: 23 }, 0, 9], [slows, { deltaEnd: -6 }, 0, 6],
      [speedsUp, { deltaStart: 6 }, 0, 3], [speedsUp, { deltaStart: 3, deltaEnd: -3 }, 0, 4.5], [speedsUp, { sourceOut: 23 }, 3, 1.5],
      // An edge moved as far as the cut is long has the shot before the join run on over all of it.
      [opensSlow, { deltaEnd: -6 }, 0, 6], [opensSlow, { deltaStart: 3, deltaEnd: -3 }, 0, 6], [opensSlow, { deltaEnd: -3 }, 4.5, 3],
      [opensFast, { deltaEnd: -6 }, 0, 6], [opensFast, { sourceIn: 20 }, 0, 3], [opensFast, { sourceIn: 23 }, 3, 1.5],
    ] as const;
    for (const [head, edges, out, longer] of cases) {
      const at = clipEnd(head.tracks[0]!.clips[1]!), what = `${["slows", "opensSlow", "speedsUp", "opensFast"][[slows, opensSlow, speedsUp, opensFast].indexOf(head)]} ${JSON.stringify(edges)}`;
      const { ops, edits: [placed] } = expandCutEdits(head, media, FPS, [{ op: "adjustCut", at, ...edges }]);
      const clips = applyOps(head, ops as Parameters<typeof applyOps>[1]).tracks[0]!.clips as MediaClip[];
      const back = clips.reduce((sum, c) => sum + Math.max(0, Math.min(26, c.sourceOut) - Math.max(20, c.sourceIn)), 0);
      expect(6 - back, what).toBeCloseTo(out, 3);
      expect(clips.reduce((sum, c) => sum + c.sourceOut - c.sourceIn, 0), what).toBeCloseTo(60 - out, 3);
      expect(!!placed!.restored, what).toBe(out === 0);
      expect(placed!.shift, what).toBeCloseTo(longer, 3);
      expect(clipEnd(clips.at(-1)!) - clipEnd(head.tracks[0]!.clips.at(-1)!), what).toBeCloseTo(longer, 3);
      if (!out) expect(placed!.range.end - placed!.range.start, what).toBeCloseTo(longer, 3);
    }
  });

  it("refuses to move an edge of a shot that plays backwards or is held, where the footage beside it isn't what it plays", () => {
    const alone = (extra: Partial<MediaClip>, start: number, end: number) => {
      const tl = overMusic(extra);
      tl.tracks[1]!.clips = [];
      return applyOps(tl, [{ op: "rippleDelete", start, end }]);
    };
    const backwards = alone({ reverse: true }, 0, 4), held = alone({ freezeFrame: true }, 0, 4), backwardsEnd = alone({ reverse: true }, 26, 30);
    expect(() => expandCutEdits(backwards, media, FPS, [{ op: "adjustCut", at: 0, deltaEnd: -2 }])).toThrow(/^No cut join at 0\.00 s\./);
    expect(() => expandCutEdits(held, media, FPS, [{ op: "adjustCut", at: 0, deltaEnd: -2 }])).toThrow(/^No cut join at 0\.00 s\./);
    expect(() => expandCutEdits(backwardsEnd, media, FPS, [{ op: "adjustCut", at: 26, deltaStart: 2 }])).toThrow(/^No cut join at 26\.00 s\./);
    // Music under the shot has an edge there too. It can't give its own back alone.
    const head = applyOps(overMusic({ reverse: true }), [{ op: "rippleDelete", start: 0, end: 4 }]);
    expect(() => expandCutEdits(head, media, FPS, [{ op: "adjustCut", at: 0, deltaEnd: -2 }])).toThrow(/^adjustCut at 0\.00 s/);
    // A video that ends on a held shot holds it for longer.
    const still = alone({ freezeFrame: true }, 26, 30);
    const longer = applyOps(still, expandCutEdits(still, media, FPS, [{ op: "adjustCut", at: 26, deltaStart: 2 }]).ops as Parameters<typeof applyOps>[1]);
    expect(timelineDuration(longer)).toBeCloseTo(28, 5);
    expect(playing(longer).every(([frame]) => frame === 20)).toBe(true);
  });

  it("emits only changed marker fields when a cut edit ripples a downstream to-do marker", () => {
    const before = emptyTimeline("prj_cut_ops");
    before.tracks[0]!.clips = [makeMediaClip("cam", 0, 10, 0), makeMediaClip("cam", 12, 30, 10)];
    before.markers = [{ id: "mk_todo", time: 20, end: 24, kind: "todo", text: "Insert clip here", resolved: false }];
    const { ops } = expandCutEdits(before, media, FPS, [{ op: "adjustCut", at: 10, deltaEnd: 1 }]);
    const markerOps = ops.filter(op => op.op === "updateMarker");
    expect(markerOps).toEqual([{ op: "updateMarker", markerId: "mk_todo", patch: { time: 19, end: 23 } }]);
  });
});
