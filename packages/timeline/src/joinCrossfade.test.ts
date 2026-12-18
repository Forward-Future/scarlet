import { describe, expect, it } from "vitest";
import { applyOps } from "./ops.js";
import { emptyTimeline, makeMediaClip } from "./builders.js";
import { clipEnd, sourceAt, timelineDuration } from "./time.js";
import type { MediaAsset } from "./mediaSchema.js";
import type { Clip, Timeline } from "./timelineSchema.js";
import { audioCrossfadeOps, crossfadeJoins, followJoinFades, replayJoinFades, rippleJoins } from "./joinCrossfade.js";
import { planApply } from "./rebase.js";
import { changedSpots } from "./changedSpots.js";

const EPS = 1e-6;

/**
 * Every clip edge on the tracks that play, as the cut is heard: a centered crossfade's two overlapping edges are the one
 * join at its centre, where its cut was.
 */
function playedEdges(timeline: Timeline): number[] {
  const edges: number[] = [];
  for (const track of timeline.tracks) {
    if (track.kind === "caption") continue;
    const clips = track.clips;
    const inside = new Set<number>();
    for (let i = 0; i < clips.length; i++) {
      const left = clips[i]!;
      const leftEnd = clipEnd(left);
      for (let j = i + 1; left.kind === "media" && left.audioFadeOut && j < clips.length && clips[j]!.timelineIn < leftEnd - EPS; j++) {
        const right = clips[j]!;
        const overlap = leftEnd - right.timelineIn;
        if (right.kind !== "media" || right.timelineIn <= left.timelineIn + EPS || Math.abs(left.audioFadeOut - overlap) > EPS ||
            Math.abs(right.audioFadeIn - overlap) > EPS) continue;
        inside.add(i * 2 + 1).add(j * 2);
        edges.push(right.timelineIn + overlap / 2);
        break;
      }
    }
    clips.forEach((clip, i) => {
      if (!inside.has(i * 2)) edges.push(clip.timelineIn);
      if (!inside.has(i * 2 + 1)) edges.push(clipEnd(clip));
    });
  }
  return edges;
}

const media: MediaAsset[] = [{ id: "m", kind: "video", name: "Interview", path: "interview", duration: 12, hasAudio: true }];
const joins = [{ leftClipId: "a", rightClipId: "b" }, { leftClipId: "b", rightClipId: "c" }];
const dialogue = (id: string, muted: boolean, clips: Clip[] = []) => ({
  id, kind: "audio" as const, name: "V1 dialogue", muted, hidden: false, clips,
});
const expectedCutFades = [
  { timelineIn: 0, sourceIn: 0, sourceOut: 1.04, audioFadeIn: 0, audioFadeOut: 0.08 },
  { timelineIn: 0.96, sourceIn: 3.92, sourceOut: 6.08, audioFadeIn: 0.08, audioFadeOut: 0.08, speed: 2, volume: 0.7, effects: [{ type: "expander" }] },
  { timelineIn: 1.96, sourceIn: 8.96, sourceOut: 10, audioFadeIn: 0.08, audioFadeOut: 0.2 },
];
const expectedRippledFades = [
  { timelineIn: 0, sourceIn: 0, sourceOut: 2.04, audioFadeIn: 0, audioFadeOut: 0.08 },
  { timelineIn: 1.96, sourceIn: 3.96, sourceOut: 7.04, audioFadeIn: 0.08, audioFadeOut: 0.08 },
  { timelineIn: 4.96, sourceIn: 7.96, sourceOut: 12, audioFadeIn: 0.08, audioFadeOut: 0 },
];

function cut(kind: "video" | "audio") {
  const timeline = emptyTimeline("project");
  const track = timeline.tracks.find(t => t.kind === kind)!;
  track.clips = [
    makeMediaClip("m", 0, 1, 0, { id: "a" }),
    makeMediaClip("m", 4, 6, 1, { id: "b", speed: 2, volume: 0.7, effects: [{ type: "expander", params: {}, enabled: true }] }),
    makeMediaClip("m", 9, 10, 2, { id: "c", audioFadeOut: 0.2 }),
  ];
  return { timeline, track };
}

describe("centered dialogue crossfades", () => {
  it.each(["audio", "video"] as const)("uses real handles and preserves sync and outer fades on %s", kind => {
    const { timeline, track } = cut(kind);
    const result = applyOps(timeline, audioCrossfadeOps(timeline, media, joins, 0.08));
    const sound = kind === "audio" ? result.tracks[1]! : result.tracks.at(-1)!;
    expect(sound.clips).toMatchObject(expectedCutFades);
    expect(timelineDuration(result)).toBeCloseTo(timelineDuration(timeline));
    if (kind === "video") expect(result.tracks[0]!.clips).toEqual(track.clips.map(c => ({ ...c, volume: 0 })));
  });

  it("rejects missing source handles, manual fades and duplicate joins before proposing edits", () => {
    const { timeline, track } = cut("audio");
    expect(() => audioCrossfadeOps(timeline, [{ ...media[0]!, duration: 6 }], joins, 0.08)).toThrow(/handles/);
    expect(() => audioCrossfadeOps(timeline, media, [joins[0]!, joins[0]!], 0.08)).toThrow(/twice/);
    const left = track.clips[0]!;
    if (left.kind === "media") left.audioFadeOut = 0.1;
    expect(() => audioCrossfadeOps(timeline, media, joins, 0.08)).toThrow(/already has a fade/);
  });

  it("skips a muted dialogue track and keeps it muted and untouched", () => {
    const { timeline } = cut("video");
    const earlier = makeMediaClip("m", 0, 2, 0, { id: "old_dialogue" });
    timeline.tracks.push(dialogue("v1_dialogue", true, [earlier]));
    const result = applyOps(timeline, audioCrossfadeOps(timeline, media, joins, 0.08));
    const mutedTrack = result.tracks.find(t => t.id === "v1_dialogue")!;
    const sound = result.tracks.find(t => t.id === "v1_dialogue_")!;
    expect(mutedTrack).toMatchObject({ muted: true, clips: [earlier] });
    expect(sound).toMatchObject({ kind: "audio", muted: false });
    expect(sound.clips).toMatchObject(expectedCutFades);
  });

  it("refuses when the selected unmuted dialogue track is already occupied", () => {
    const occupiedDirect = cut("video").timeline;
    occupiedDirect.tracks.push(dialogue("v1_dialogue", false, [makeMediaClip("m", 0, 1, 0.5, { id: "busy" })]));
    expect(() => audioCrossfadeOps(occupiedDirect, media, joins, 0.08)).toThrow(/already has sound/);

    const occupiedAfterMuted = cut("video").timeline;
    occupiedAfterMuted.tracks.push(
      dialogue("v1_dialogue", true),
      dialogue("v1_dialogue_", false, [makeMediaClip("m", 0, 1, 0.5, { id: "busy" })]),
    );
    expect(() => audioCrossfadeOps(occupiedAfterMuted, media, joins, 0.08)).toThrow(/already has sound/);
  });

  it("crossfades clips a millisecond or two apart or overlapping, centred on the seam, and says how far apart others are", () => {
    // Picture sync on Matt's talking head left its sound pieces this far apart (2026-11-23).
    const timeline = emptyTimeline("project");
    timeline.tracks[1]!.clips = [
      makeMediaClip("m", 0, 1, 0, { id: "a" }),
      makeMediaClip("m", 4, 5, 1.002, { id: "b" }),
      makeMediaClip("m", 8, 9, 2.0007, { id: "c" }),
    ];
    const result = applyOps(timeline, audioCrossfadeOps(timeline, media, joins, 0.08));
    const [a, b, c] = result.tracks[1]!.clips as Array<Clip & { kind: "media" }>;
    // The two sounds overlap by the duration asked for, and each stays in sync with its own source.
    expect(clipEnd(a!) - b!.timelineIn).toBeCloseTo(0.08, 9);
    expect(clipEnd(b!) - c!.timelineIn).toBeCloseTo(0.08, 9);
    expect(b!.sourceIn - b!.timelineIn).toBeCloseTo(4 - 1.002, 9);
    expect(c!.sourceIn - c!.timelineIn).toBeCloseTo(8 - 2.0007, 9);
    expect(timelineDuration(result)).toBeCloseTo(timelineDuration(timeline), 9);

    timeline.tracks[1]!.clips[1] = makeMediaClip("m", 4, 5, 1.01, { id: "b" });
    expect(() => audioCrossfadeOps(timeline, media, joins, 0.08)).toThrow("Choose touching audible clips on the same track: a, b (10.0 ms apart)");
  });
});

describe("the editor's crossfade on dialogue joins", () => {
  /** A 12 s recording on A1 with 2–4 s and 7–8 s rippled out: joins at 2 s and 6 s. */
  function rippled(kind: "video" | "audio" = "audio") {
    const timeline = emptyTimeline("project");
    timeline.tracks.find(t => t.kind === kind)!.clips = [makeMediaClip("m", 0, 12, 0, { id: "raw" })];
    const ops = [{ op: "rippleDelete" as const, start: 7, end: 8 }, { op: "rippleDelete" as const, start: 2, end: 4 }];
    return { timeline: applyOps(timeline, ops), joins: rippleJoins(ops) };
  }

  it("finds where ripple removals leave joins", () => {
    expect(rippleJoins([{ op: "rippleDelete", start: 7, end: 8 }, { op: "rippleDelete", start: 2, end: 4 }])).toEqual([2, 5]);
    // A removal that takes out the footage between two joins leaves one join.
    expect(rippleJoins([{ op: "rippleDelete", start: 5, end: 6 }, { op: "rippleDelete", start: 4, end: 5 }])).toEqual([4]);
  });

  it.each(["audio", "video"] as const)("fades every join on %s from real handles, keeping sync and runtime", kind => {
    const { timeline, joins } = rippled(kind);
    const { timeline: faded, fades, report } = crossfadeJoins(timeline, media, joins, 0.08);
    expect(report).toEqual({ faded: [2, 5], plain: [] });
    expect(fades.map(f => f.at)).toEqual([2, 5]);
    expect(timelineDuration(faded)).toBeCloseTo(timelineDuration(timeline));
    const sound = kind === "audio" ? faded.tracks.find(t => t.kind === "audio")! : faded.tracks.at(-1)!;
    expect(sound.clips).toMatchObject(expectedRippledFades);
    // The same fades replay onto the same cut exactly, as undoing an earlier edit does.
    expect(replayJoinFades(timeline, fades, 0.08)).toEqual(faded);
  });

  it.each(["audio", "video"] as const)("replays different recorded overlaps on both sides of one %s clip", kind => {
    const { timeline, track } = cut(kind);
    const { timeline: faded, fades } = crossfadeJoins(timeline, media, [1, 2], 0.04, { durations: new Map([[2, 0.12]]) });
    expect(fades).toEqual([{ trackId: track.id, at: 1 }, { trackId: track.id, at: 2, duration: 0.12 }]);
    const joined = faded.tracks.at(-1)!;
    expect(joined.clips[1]).toMatchObject({ audioFadeIn: 0.04, audioFadeOut: 0.12 });
    expect(replayJoinFades(timeline, fades, 0.04)).toEqual(faded);
  });

  it("leaves a join plain, and says why, when a clip lacks handles or already has a fade", () => {
    const timeline = emptyTimeline("project");
    timeline.tracks[1]!.clips = [
      makeMediaClip("m", 0, 2, 0, { id: "a" }),
      // Starts at the very start of its recording: nothing before it to fade in from.
      makeMediaClip("n", 0, 3, 2, { id: "b" }),
      makeMediaClip("m", 6, 8, 5, { id: "c", audioFadeIn: 0.1 }),
      makeMediaClip("m", 9, 12, 7, { id: "d" }),
    ];
    const both = [...media, { id: "n", kind: "audio" as const, name: "Mic", path: "mic", duration: 10, hasAudio: true }];
    const { timeline: faded, report } = crossfadeJoins(timeline, both, [2, 5, 7, 9.5], 0.08);
    expect(report.faded).toEqual([7]);
    expect(report.plain).toEqual([
      { at: 2, reason: "not enough recorded sound past the cut for the crossfade" },
      { at: 5, reason: "already has a fade" },
    ]);
    // 9.5 s is inside a clip: no join, nothing to report. The plain joins keep their clips as they were.
    expect(faded.tracks[1]!.clips.slice(0, 2)).toEqual(timeline.tracks[1]!.clips.slice(0, 2));
    expect(faded.tracks[1]!.clips[2]).toMatchObject({ sourceOut: 8.04, audioFadeIn: 0.1, audioFadeOut: 0.08 });
  });

  it("straightens a crossfade a later removal reaches, so that removal's join can take its own", () => {
    const { timeline, joins } = rippled();
    const faded = crossfadeJoins(timeline, media, joins, 0.08).timeline;
    expect(playedEdges(faded)).toEqual(expect.arrayContaining([2, 5]));
    expect(playedEdges(faded)).not.toContain(1.96);
    // A word right after the join at 2 s comes out too.
    const cut = applyOps(faded, [{ op: "rippleDelete", start: 2, end: 2.5 }]);
    const sound = cut.tracks.find(t => t.kind === "audio")!.clips;
    expect(sound.slice(0, 2)).toMatchObject([
      { timelineIn: 0, sourceIn: 0, sourceOut: 2, audioFadeOut: 0 },
      { timelineIn: 2, sourceIn: 4.5, audioFadeIn: 0 },
    ]);
    expect(sound).toHaveLength(3);
    const again = crossfadeJoins(cut, media, [2], 0.08);
    expect(again.report).toEqual({ faded: [2], plain: [] });
  });

  it("does nothing when the editor turned it off", () => {
    const { timeline, joins } = rippled();
    expect(crossfadeJoins(timeline, media, joins, 0).timeline).toBe(timeline);
  });

  it("skips a muted dialogue track across multiple joins and replays deterministically", () => {
    const { timeline, joins } = rippled("video");
    const earlier = makeMediaClip("m", 0, 3, 0, { id: "old_dialogue" });
    timeline.tracks.push(dialogue("v1_dialogue", true, [earlier]));
    const { timeline: faded, fades, report } = crossfadeJoins(timeline, media, joins, 0.08);
    expect(report).toEqual({ faded: [2, 5], plain: [] });
    expect(faded.tracks.filter(t => t.id.startsWith("v1_dialogue")).map(t => t.id)).toEqual(["v1_dialogue", "v1_dialogue_"]);
    expect(faded.tracks.find(t => t.id === "v1_dialogue")).toMatchObject({ muted: true, clips: [earlier] });
    const sound = faded.tracks.find(t => t.id === "v1_dialogue_")!;
    expect(sound.muted).toBe(false);
    expect(sound.clips).toMatchObject(expectedRippledFades);
    expect(replayJoinFades(timeline, fades, 0.08)).toEqual(faded);
  });

  it("reuses an existing unmuted fallback dialogue track and skips consecutive muted tracks", () => {
    const { timeline: withUnmutedFallback, joins: joins1 } = rippled("video");
    const kept = makeMediaClip("m", 0, 1, 10, { id: "later_sound" });
    withUnmutedFallback.tracks.push(
      dialogue("v1_dialogue", true),
      dialogue("v1_dialogue_", false, [kept]),
    );
    const reused = crossfadeJoins(withUnmutedFallback, media, joins1, 0.08);
    expect(reused.report).toEqual({ faded: [2, 5], plain: [] });
    expect(reused.timeline.tracks.filter(t => t.id.startsWith("v1_dialogue")).map(t => t.id)).toEqual(["v1_dialogue", "v1_dialogue_"]);
    const reusedTrack = reused.timeline.tracks.find(t => t.id === "v1_dialogue_")!;
    expect(reusedTrack.clips).toMatchObject([...expectedRippledFades, kept]);
    expect(replayJoinFades(withUnmutedFallback, reused.fades, 0.08)).toEqual(reused.timeline);

    const { timeline: twoMuted, joins: joins2 } = rippled("video");
    twoMuted.tracks.push(dialogue("v1_dialogue", true), dialogue("v1_dialogue_", true));
    const skippedTwo = crossfadeJoins(twoMuted, media, joins2, 0.08);
    expect(skippedTwo.report).toEqual({ faded: [2, 5], plain: [] });
    expect(skippedTwo.timeline.tracks.filter(t => t.id.startsWith("v1_dialogue")).map(t => t.id)).toEqual([
      "v1_dialogue",
      "v1_dialogue_",
      "v1_dialogue__",
    ]);
    const fallback = skippedTwo.timeline.tracks.find(t => t.id === "v1_dialogue__")!;
    expect(fallback.muted).toBe(false);
    expect(fallback.clips).toMatchObject(expectedRippledFades);
    expect(replayJoinFades(twoMuted, skippedTwo.fades, 0.08)).toEqual(skippedTwo.timeline);
  });

  it("leaves joins plain when the selected unmuted dialogue track is already occupied", () => {
    const { timeline: occupiedDirect, joins: joins1 } = rippled("video");
    occupiedDirect.tracks.push(dialogue("v1_dialogue", false, [makeMediaClip("m", 0, 1, 0.5, { id: "busy" })]));
    const direct = crossfadeJoins(occupiedDirect, media, joins1, 0.08);
    expect(direct.report).toEqual({
      faded: [5],
      plain: [{ at: 2, reason: "the dialogue track already has sound there" }],
    });

    const { timeline: occupiedAfterMuted, joins: joins2 } = rippled("video");
    occupiedAfterMuted.tracks.push(
      dialogue("v1_dialogue", true),
      dialogue("v1_dialogue_", false, [makeMediaClip("m", 0, 1, 0.5, { id: "busy" })]),
    );
    const afterMuted = crossfadeJoins(occupiedAfterMuted, media, joins2, 0.08);
    expect(afterMuted.report).toEqual({
      faded: [5],
      plain: [{ at: 2, reason: "the dialogue track already has sound there" }],
    });
  });
});

describe("crossfaded sound keeps its levels and stream", () => {
  it("keeps the level changes on the same footage and the audio stream on the sound a picture hands to its dialogue track", () => {
    const { timeline, track } = cut("video");
    const b = track.clips[1]!;
    if (b.kind === "media") {
      b.audioTrack = 1;
      // At 0.5 s into the clip, timeline 1.5 s: footage the crossfade doesn't move.
      b.volumeKeyframes = [{ time: 0.5, db: -6, ease: "linear" }];
    }
    const result = applyOps(timeline, audioCrossfadeOps(timeline, media, joins, 0.08));
    const sound = result.tracks.at(-1)!.clips[1]!;
    expect(sound).toMatchObject({ timelineIn: 0.96, audioTrack: 1 });
    expect(sound.kind === "media" && sound.volumeKeyframes?.[0]?.time).toBeCloseTo(0.54, 9);
  });
});

it("keeps level changes on the same moment when both ends of separate sound are crossfaded", () => {
  const { timeline, track } = cut("audio");
  const b = track.clips[1]!;
  if (b.kind !== "media") throw new Error("Expected sound");
  b.volumeKeyframes = [{ time: 0.5, db: -6, ease: "linear" }];
  const { timeline: after, fades } = crossfadeJoins(timeline, media, [1, 2], 0.08);
  const sound = after.tracks[1]!.clips[1]!;
  if (sound.kind !== "media") throw new Error("Expected sound");
  expect(sound.timelineIn + sound.volumeKeyframes![0]!.time).toBeCloseTo(1.5, 10);
  expect(replayJoinFades(timeline, fades, 0.08)).toEqual(after);
});

it.each(["video", "audio"] as const)("preserves source sync through reversed and ramped crossfades on %s", kind => {
  const { timeline, track } = cut(kind);
  const b = track.clips[1]!;
  if (b.kind !== "media") throw new Error("Expected media");
  b.reverse = true;
  b.speedKeyframes = [{ time: 0, speed: 1, ease: "linear" }, { time: 1, speed: 3, ease: "linear" }];
  const { timeline: after, report } = crossfadeJoins(timeline, media, [1, 2], 0.08);
  expect(report.faded).toEqual([1, 2]);
  const sound = after.tracks.at(-1)!.clips[1]!;
  if (sound.kind !== "media") throw new Error("Expected sound");
  expect(sound.timelineIn).toBeCloseTo(0.96, 9);
  expect(clipEnd(sound)).toBeCloseTo(2.04, 9);
  for (const at of [1, 1.25, 1.7, 2]) expect(sourceAt(sound, at)).toBeCloseTo(sourceAt(b, at), 9);
});

it.each([[[0], [10]], [[1], [40]], [[0, 1], [10, 38]]])("moves the crossfades of the cuts that went in, %j, with them", (spots, onItsOwn) => {
  const from = emptyTimeline("project");
  from.tracks[0]!.clips = [makeMediaClip("camera", 0, 60, 0)];
  const ops = [{ op: "rippleDelete" as const, start: 40, end: 41 }, { op: "rippleDelete" as const, start: 10, end: 12 }];
  const to = applyOps(from, ops), changeRanges = changedSpots(from, to, { fps: 30 }).map(s => s.before);
  expect(changeRanges).toHaveLength(2);
  const fades = [{ at: 10, trackId: "v1" }, { at: 38, trackId: "v1", duration: 0.1 }];
  // On the video they were made on, and on one that was cut by 5 s between them since.
  for (const [head, moved] of [[from, 0], [applyOps(from, [{ op: "rippleDelete", start: 20, end: 25 }]), 5]] as const) {
    const placed: Parameters<typeof planApply>[2] = [];
    const plan = planApply({ from, to, head, ops, spots, changeRanges, fps: 30 }, [1, 0], placed);
    if (moved || spots.length === 1) expect(plan.kind).toBe(spots.length === 1 ? "partial" : "rebased");
    else { expect(plan.kind).toBe("fast-forward"); continue; }
    expect(followJoinFades(fades, ops, placed, i => spots.includes(1 - i))).toEqual(
      fades.filter((_, i) => spots.includes(i)).map((f, i) => ({ ...f, at: onItsOwn[i]! - (onItsOwn[i]! > 20 ? moved : 0) })));
  }
});
