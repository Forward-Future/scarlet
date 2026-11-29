import { describe, expect, it } from "vitest";
import {
  applyOp,
  changedSpots,
  clipDuration,
  createProject,
  detachedAudioClip,
  emptyTimeline,
  handoffLosses,
  makeMediaClip,
  makeTrack,
  mediaClipDuration,
  mediaSourceWindow,
  sourceAt,
  sourceOffsetAt,
  sourceToTimeline,
  speedAt,
  speedRampSlices,
  timelineOffsetForSource,
  type SpeedKeyframe,
  type Timeline,
} from "./index.js";

describe("speedRamp math", () => {
  it("evaluates speedAt and exact sourceOffsetAt/timelineOffsetForSource round-trips for every easing", () => {
    const eases: SpeedKeyframe["ease"][] = ["linear", "easeIn", "easeOut", "easeInOut", "hold"];
    for (const ease of eases) {
      const clip = {
        speed: 1,
        speedKeyframes: [
          { time: 0, speed: 1, ease },
          { time: 2, speed: 4, ease: "linear" as const },
        ],
      };
      expect(speedAt(clip, -0.5)).toBeCloseTo(1, 6);
      expect(speedAt(clip, 0)).toBeCloseTo(1, 6);
      expect(speedAt(clip, 2)).toBeCloseTo(4, 6);
      expect(speedAt(clip, 3)).toBeCloseTo(4, 6);

      // Exact analytic integrals over [0, 2]:
      const total = sourceOffsetAt(clip, 2);
      if (ease === "linear") expect(total).toBeCloseTo(5, 6); // avg 2.5 * 2s
      if (ease === "easeIn") expect(total).toBeCloseTo(2 + 3 * 2 * (1 / 3), 6); // 4
      if (ease === "easeOut") expect(total).toBeCloseTo(2 + 3 * 2 * (2 / 3), 6); // 6
      if (ease === "easeInOut") expect(total).toBeCloseTo(5, 6); // symmetric around 0.5
      if (ease === "hold") expect(total).toBeCloseTo(2, 6); // stays 1x until t=2

      // Inverse matches forward to < 1e-6 across the ramp and flat tail.
      for (const t of [0, 0.25, 0.75, 1.0, 1.5, 2.0, 2.8]) {
        const src = sourceOffsetAt(clip, t);
        expect(timelineOffsetForSource(clip, src)).toBeCloseTo(t, 5);
      }
    }
  });

  it("maps timeline and source times for speedKeyframes, reverse, and freezeFrame", () => {
    const ramped = makeMediaClip("m1", 10, 15, 2, {
      id: "r1",
      speedKeyframes: [
        { time: 0, speed: 1, ease: "linear" },
        { time: 2, speed: 4, ease: "linear" },
      ],
    });
    // Linear ramp 1x -> 4x over 2 s consumes exactly 5 s of source, so duration is 2 s.
    expect(clipDuration(ramped)).toBeCloseTo(2, 5);
    expect(sourceAt(ramped, 2)).toBeCloseTo(10, 5);
    expect(sourceAt(ramped, 3)).toBeCloseTo(11.75, 5); // 1*1 + 0.5*(1.5)*1 = 1.75
    expect(sourceAt(ramped, 4)).toBeCloseTo(15, 5);
    expect(sourceToTimeline(ramped, 11.75)).toBeCloseTo(3, 5);

    const rev = makeMediaClip("m1", 10, 16, 5, { id: "rev1", reverse: true, speed: 2 });
    expect(clipDuration(rev)).toBeCloseTo(3, 5);
    expect(sourceAt(rev, 5)).toBeCloseTo(16, 5);
    expect(sourceAt(rev, 6)).toBeCloseTo(14, 5);
    expect(sourceAt(rev, 8)).toBeCloseTo(10, 5);
    expect(sourceToTimeline(rev, 14)).toBeCloseTo(6, 5);
    // Window for second half of reversed clip [1.5, 3.0] reads source [10, 13]
    const win = mediaSourceWindow(rev, 1.5, 1.5);
    expect(win.start).toBeCloseTo(10, 5);
    expect(win.end).toBeCloseTo(13, 5);

    const frozen = makeMediaClip("m1", 4.5, 7.5, 1, { id: "fr1", freezeFrame: true });
    expect(clipDuration(frozen)).toBeCloseTo(3, 5);
    expect(sourceAt(frozen, 1)).toBeCloseTo(4.5, 5);
    expect(sourceAt(frozen, 3.9)).toBeCloseTo(4.5, 5);
    expect(mediaSourceWindow(frozen, 0, 3)).toEqual({ start: 4.5, end: 4.5, duration: 0 });
  });

  it("partitions speedRampSlices cleanly into flat regions and fine ramp subdivisions", () => {
    const clip = makeMediaClip("m1", 0, 15, 0, {
      speedKeyframes: [
        { time: 1, speed: 1, ease: "easeInOut" },
        { time: 2, speed: 4, ease: "linear" },
      ],
    });
    const slices = speedRampSlices(clip, 0, 3, 0.25);
    expect(slices.length).toBe(1 + 4 + 1); // 1 flat [0..1], 4 ramp [1..2], 1 flat [2..3]
    expect(slices[0]!.speed).toBeCloseTo(1, 5);
    expect(slices.at(-1)!.speed).toBeCloseTo(4, 5);
    expect(slices.at(-1)!.outEnd).toBeCloseTo(3, 5);
    expect(slices.at(-1)!.srcEnd).toBeCloseTo(1 + 2.5 + 4, 5);
  });
});

describe("timeline ops with speedKeyframes, reverse, freezeFrame, track effects, and master audioEffects", () => {
  const baseWithClip = (clip: ReturnType<typeof makeMediaClip>): Timeline => ({
    ...emptyTimeline("p1"),
    tracks: [{ ...makeTrack("video", "V1", "v1"), clips: [clip] }],
  });

  it("splits a speed-ramped clip preserving exact frame continuity and total duration", () => {
    const clip = makeMediaClip("m1", 10, 15, 0, {
      id: "c1",
      speedKeyframes: [
        { time: 0, speed: 1, ease: "linear" },
        { time: 2, speed: 4, ease: "linear" },
      ],
    });
    const next = applyOp(baseWithClip(clip), { op: "splitClip", clipId: "c1", at: 1, newClipId: "c2" });
    const [left, right] = next.tracks[0]!.clips as [typeof clip, typeof clip];
    expect(clipDuration(left)).toBeCloseTo(1, 4);
    expect(clipDuration(right)).toBeCloseTo(1, 4);
    expect(left.sourceOut).toBeCloseTo(11.75, 4);
    expect(right.sourceIn).toBeCloseTo(11.75, 4);
    expect(right.sourceOut).toBeCloseTo(15, 4);
    // Speed at the seam is identical on both halves (2.5x).
    expect(speedAt(left, 1)).toBeCloseTo(2.5, 4);
    expect(speedAt(right, 0)).toBeCloseTo(2.5, 4);
    expect(speedAt(right, 1)).toBeCloseTo(4, 4);
  });

  it("splits and trims reversed clips on the right end of sourceIn/sourceOut", () => {
    const clip = makeMediaClip("m1", 10, 20, 0, { id: "c1", reverse: true });
    // Plays 20 -> 10 over 10 s. Split at t=4: left plays 20 -> 16, right plays 16 -> 10.
    const split = applyOp(baseWithClip(clip), { op: "splitClip", clipId: "c1", at: 4, newClipId: "c2" });
    const [left, right] = split.tracks[0]!.clips as [typeof clip, typeof clip];
    expect(left.sourceIn).toBeCloseTo(16, 5);
    expect(left.sourceOut).toBeCloseTo(20, 5);
    expect(right.sourceIn).toBeCloseTo(10, 5);
    expect(right.sourceOut).toBeCloseTo(16, 5);
    expect(sourceAt(left, 0)).toBeCloseTo(20, 5);
    expect(sourceAt(left, 4)).toBeCloseTo(16, 5);
    expect(sourceAt(right, 4)).toBeCloseTo(16, 5);
    expect(sourceAt(right, 10)).toBeCloseTo(10, 5);

    // rippleDelete across head [0, 2] moves sourceOut down from 20 to 18 and keeps timelineIn at 0.
    const trimmedHead = applyOp(baseWithClip(clip), { op: "rippleDelete", start: 0, end: 2 });
    const h = trimmedHead.tracks[0]!.clips[0] as typeof clip;
    expect(h.timelineIn).toBeCloseTo(0, 5);
    expect(h.sourceOut).toBeCloseTo(18, 5);
    expect(h.sourceIn).toBeCloseTo(10, 5);
    expect(clipDuration(h)).toBeCloseTo(8, 5);

    // rippleDelete across tail [7, 10] moves sourceIn up from 10 to 13 (shortening clip to 7 s).
    const trimmedTail = applyOp(baseWithClip(clip), { op: "rippleDelete", start: 7, end: 10 });
    const t = trimmedTail.tracks[0]!.clips[0] as typeof clip;
    expect(t.sourceIn).toBeCloseTo(13, 5);
    expect(t.sourceOut).toBeCloseTo(20, 5);
    expect(clipDuration(t)).toBeCloseTo(7, 5);
  });

  it("splits freezeFrame clips keeping sourceIn fixed on both halves", () => {
    const clip = makeMediaClip("m1", 5, 9, 0, { id: "c1", freezeFrame: true });
    const split = applyOp(baseWithClip(clip), { op: "splitClip", clipId: "c1", at: 1.5, newClipId: "c2" });
    const [left, right] = split.tracks[0]!.clips as [typeof clip, typeof clip];
    expect(left.sourceIn).toBe(5);
    expect(clipDuration(left)).toBeCloseTo(1.5, 5);
    expect(right.sourceIn).toBe(5);
    expect(clipDuration(right)).toBeCloseTo(2.5, 5);
  });

  it("supports null-clearing speedKeyframes, blendMode, reverse, and freezeFrame in updateClip", () => {
    const clip = makeMediaClip("m1", 0, 4, 0, {
      id: "c1",
      speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 2, ease: "linear" }],
      blendMode: "screen",
      reverse: true,
      freezeFrame: true,
    });
    const cleared = applyOp(baseWithClip(clip), {
      op: "updateClip",
      clipId: "c1",
      patch: { speedKeyframes: null, blendMode: null, reverse: null, freezeFrame: null },
    });
    const next = cleared.tracks[0]!.clips[0] as typeof clip;
    expect(next.speedKeyframes).toBeUndefined();
    expect(next.blendMode).toBeUndefined();
    expect(next.reverse).toBeUndefined();
    expect(next.freezeFrame).toBeUndefined();
  });

  it("detects Timeline.audioEffects and Track.effects in changedSpots and reports new features in handoffLosses", () => {
    const base = baseWithClip(makeMediaClip("m1", 0, 10, 0, { id: "c1" }));
    const withMaster = applyOp(base, {
      op: "setTimeline",
      patch: { audioEffects: [{ type: "limiter", params: { limitDb: -1 }, enabled: true }] },
    });
    expect(changedSpots(base, withMaster)).toEqual([{ before: { start: 0, end: 10 }, after: { start: 0, end: 10 } }]);

    const withTrackFx = applyOp(base, {
      op: "updateTrack",
      trackId: "v1",
      patch: { effects: [{ type: "deesser", params: { intensity: 0.5 }, enabled: true }] },
    });
    expect(changedSpots(base, withTrackFx)).toEqual([{ before: { start: 0, end: 10 }, after: { start: 0, end: 10 } }]);

    const project = createProject("Test");
    project.media = [{ id: "m1", kind: "video", name: "a.mp4", path: "a.mp4", duration: 10, width: 1920, height: 1080, hasAudio: true }];
    const rich: Timeline = {
      ...emptyTimeline(project.id),
      audioEffects: [{ type: "limiter", params: { limitDb: -1 }, enabled: true }],
      tracks: [
        {
          ...makeTrack("video", "V1", "v1"),
          effects: [{ type: "deesser", params: { intensity: 0.4 }, enabled: true }],
          clips: [
            makeMediaClip("m1", 0, 4, 0, {
              id: "c1",
              reverse: true,
              blendMode: "screen",
              speedKeyframes: [{ time: 0, speed: 1, ease: "linear" }, { time: 2, speed: 2, ease: "linear" }],
              transform: { x: 0, y: 0, scale: 0.5, rotation: 0, flipX: true, borderWidth: 4, borderColor: "#ffffff", shadow: true },
              effects: [{ type: "spotBlur", params: { left: 0.2, top: 0.2, right: 0.5, bottom: 0.5 }, enabled: true }],
            }),
          ],
        },
      ],
    };
    const losses = handoffLosses(project, rich);
    const joined = losses.map(l => l.what).join(" | ");
    expect(joined).toContain("Spot blur");
    expect(joined).toContain("Flipped framing");
    expect(joined).toContain("Layer border");
    expect(joined).toContain("Drop shadow");
    expect(joined).toContain("screen blend mode");
    expect(joined).toContain("Reverse playback");
    expect(joined).toContain("Speed ramp");
    expect(joined).toContain("De-esser on track");
    expect(joined).toContain("Master Limiter");
  });
});

describe("detachedAudioClip preserves speedKeyframes, reverse, and freezeFrame", () => {
  it("preserves and re-times speedKeyframes without mutating the source clip, keeping duration and sourceAt aligned", () => {
    const ramped = makeMediaClip("m1", 10, 15, 2, {
      id: "r1",
      speed: 1,
      speedKeyframes: [
        { time: 0, speed: 1, ease: "linear" },
        { time: 2, speed: 4, ease: "linear" },
      ],
      volumeKeyframes: [{ time: 0.5, db: -6, ease: "linear" }],
    });

    const copy = detachedAudioClip(ramped, "r1_audio");
    expect(copy.speedKeyframes).toEqual(ramped.speedKeyframes);
    expect(copy.speedKeyframes).not.toBe(ramped.speedKeyframes);
    expect(copy.speedKeyframes![0]).not.toBe(ramped.speedKeyframes![0]);
    expect(mediaClipDuration(copy)).toBeCloseTo(mediaClipDuration(ramped), 6);
    expect(sourceAt(copy, 3)).toBeCloseTo(sourceAt(ramped, 3), 6);

    const earlier = detachedAudioClip(ramped, "r1_early", { timelineIn: 1.5, sourceIn: 9.5 });
    expect(earlier.speedKeyframes).toEqual([
      { time: 0.5, speed: 1, ease: "linear" },
      { time: 2.5, speed: 4, ease: "linear" },
    ]);
    expect(earlier.volumeKeyframes).toEqual([{ time: 1, db: -6, ease: "linear" }]);
    expect(sourceAt(earlier, 3)).toBeCloseTo(sourceAt(ramped, 3), 6);

    const later = detachedAudioClip(ramped, "r1_late", { timelineIn: 3, sourceIn: 11.75 });
    expect(later.speedKeyframes).toEqual([
      { time: -1, speed: 1, ease: "linear" },
      { time: 1, speed: 4, ease: "linear" },
    ]);
    expect(mediaClipDuration(later)).toBeCloseTo(1, 5);
    expect(sourceAt(later, 3.5)).toBeCloseTo(sourceAt(ramped, 3.5), 5);

    expect(ramped.speedKeyframes).toEqual([
      { time: 0, speed: 1, ease: "linear" },
      { time: 2, speed: 4, ease: "linear" },
    ]);
  });

  it("preserves reverse and freezeFrame and leaves unset optional fields absent", () => {
    const rev = makeMediaClip("m1", 10, 16, 5, { id: "rev1", reverse: true, speed: 2 });
    const revCopy = detachedAudioClip(rev, "rev1_audio");
    expect(revCopy.reverse).toBe(true);
    expect("freezeFrame" in revCopy).toBe(false);
    expect("speedKeyframes" in revCopy).toBe(false);
    expect(sourceAt(revCopy, 6)).toBeCloseTo(sourceAt(rev, 6), 6);

    const frozen = makeMediaClip("m1", 4.5, 7.5, 1, { id: "fr1", freezeFrame: true });
    const frozenCopy = detachedAudioClip(frozen, "fr1_audio");
    expect(frozenCopy.freezeFrame).toBe(true);
    expect("reverse" in frozenCopy).toBe(false);
    expect("speedKeyframes" in frozenCopy).toBe(false);
    expect(mediaClipDuration(frozenCopy)).toBeCloseTo(mediaClipDuration(frozen), 6);

    const plain = makeMediaClip("m1", 0, 5, 0, { id: "p1", speedKeyframes: [] });
    const plainCopy = detachedAudioClip(plain, "p1_audio");
    expect("speedKeyframes" in plainCopy).toBe(false);
    expect("reverse" in plainCopy).toBe(false);
    expect("freezeFrame" in plainCopy).toBe(false);
  });
});
