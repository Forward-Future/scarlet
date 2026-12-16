import { describe, expect, it } from "vitest";
import { cutSliverLimit, cutStopName, cutStops, snapRangeToCutJoins, timelineCutJoins } from "./cutJoins.js";
import { emptyTimeline, makeMediaClip, makeTrack } from "./builders.js";
import { timelineDuration } from "./time.js";
import type { Timeline } from "./timelineSchema.js";

const NTSC = 29.9700461927599;

function timelineWithTracks(tracks: Timeline["tracks"]): Timeline {
  return { ...emptyTimeline("prj_test"), tracks };
}

describe("cutSliverLimit", () => {
  it("covers 1–3 frames across 24, 29.97, 30, and 60 fps while preserving 4-frame beats", () => {
    expect(3 / NTSC).toBeLessThanOrEqual(cutSliverLimit(NTSC));
    expect(4 / NTSC).toBeGreaterThan(cutSliverLimit(NTSC));

    expect(3 / 30).toBeLessThanOrEqual(cutSliverLimit(30));
    expect(4 / 30).toBeGreaterThan(cutSliverLimit(30));

    expect(3 / 24).toBeLessThanOrEqual(cutSliverLimit(24));
    expect(4 / 24).toBeGreaterThan(cutSliverLimit(24));

    expect(cutSliverLimit(60)).toBeCloseTo(0.1, 6);
  });
});

describe("cutStops", () => {
  it("counts the video's own start and end, wherever it ends between two frames", () => {
    const tl = timelineWithTracks([{ ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("med", 1, 6, 0), makeMediaClip("med", 8, 3 + 300.241 / NTSC, 5)] }]), end = timelineDuration(tl);
    expect(cutStops(tl)).toEqual([0, 5, end]);
    expect(cutStops(tl).map(at => cutStopName(at, end))).toEqual(["the start of the video", "the join at 5 s", "the end of the video"]);
    // A frame short of the start, and a quarter of one short of the end.
    const met = snapRangeToCutJoins({ start: 1 / NTSC, end: 300 / NTSC }, cutStops(tl), cutSliverLimit(NTSC), { min: 0, max: end });
    expect(met).toMatchObject({ range: { start: 0, end }, snapped: [{ side: "start", gapMs: 33 }, { side: "end", gapMs: 8 }] });
  });

  it("counts where the main footage starts and ends under a graphic on another track", () => {
    const tl = timelineWithTracks([
      { ...makeTrack("video", "V1", "v1"), clips: [makeMediaClip("med", 0, 5, 1), makeMediaClip("med", 8, 11, 8)] },
      { ...makeTrack("video", "V2", "v2"), clips: [makeMediaClip("card", 0, 2, 6), makeMediaClip("outro", 0, 3, 11)] },
    ]);
    expect(cutStops(tl)).toEqual([0, 1, 6, 8, 11, 14]);
    // Two pieces with nothing cut between them aren't a stop.
    tl.tracks[0]!.clips = [makeMediaClip("med", 0, 5, 0), makeMediaClip("med", 5, 14, 5)];
    expect(cutStops(tl)).toEqual([0, 14]);
  });
});

describe("timelineCutJoins", () => {
  it("keeps exact frame precision on muted video + crossfaded dialogue audio tracks without round3 drift", () => {
    const join = 11404 / NTSC; // 380.5132606954391 — real 29.97 fps join from production bug
    const halfFade = 1 / NTSC;
    const tl = timelineWithTracks([
      {
        ...makeTrack("video", "V1", "v1"),
        clips: [
          makeMediaClip("med_screen", 973.065577, 981.774272, join - 8.708695, { volume: 0 }),
          makeMediaClip("med_screen", 985.644803, 989.915734, join, { volume: 0 }),
        ],
      },
      {
        ...makeTrack("audio", "A1", "v2_dialogue"),
        clips: [
          makeMediaClip("med_cam", 978.39221, 987.167638, join - 8.708695 - halfFade, { volume: 1, audioFadeOut: 2 * halfFade }),
          makeMediaClip("med_cam", 990.971436, 995.309101, join - halfFade, { volume: 1, audioFadeIn: 2 * halfFade }),
        ],
      },
    ]);

    const joins = timelineCutJoins(tl);
    expect(joins).toHaveLength(1);
    expect(joins[0]).toBeCloseTo(join, 10);
  });

  it("detects crossfaded audio-only joins wider than 100 ms and cuts whose removed source matches the fade overlap", () => {
    const fade = 4 / 24; // 0.1667 s crossfade (> 0.1 s)
    const tl = timelineWithTracks([
      {
        ...makeTrack("audio", "A1", "a1"),
        clips: [
          // Cut removed exactly `fade` seconds at t = 10, so after +-fade/2 overhang sourceOut === sourceIn!
          makeMediaClip("med_mic", 0, 10 + fade / 2, 0, { volume: 1, audioFadeOut: fade }),
          makeMediaClip("med_mic", 10 + fade / 2, 20, 10 - fade / 2, { volume: 1, audioFadeIn: fade }),
        ],
      },
    ]);

    const joins = timelineCutJoins(tl);
    expect(joins).toHaveLength(1);
    expect(joins[0]).toBeCloseTo(10, 6);
  });

  it("ignores seamless splits and silent overlay B-roll switches", () => {
    const tl = timelineWithTracks([
      {
        ...makeTrack("video", "V1", "v1"),
        clips: [
          // Seamless punch-in split at t = 5 (no source removed)
          makeMediaClip("med_cam", 0, 5, 0, { volume: 1 }),
          makeMediaClip("med_cam", 5, 10, 5, { volume: 1 }),
        ],
      },
      {
        ...makeTrack("video", "V2", "v2"),
        clips: [
          // Two different silent B-roll assets touching on an overlay track at t = 3
          makeMediaClip("med_broll_1", 0, 3, 0, { volume: 0 }),
          makeMediaClip("med_broll_2", 0, 3, 3, { volume: 0 }),
        ],
      },
    ]);

    expect(timelineCutJoins(tl)).toEqual([]);
  });
});

describe("snapRangeToCutJoins", () => {
  it("snaps a 2-frame sliver onto an existing 29.97 fps join and leaves 5-frame gaps alone", () => {
    const join = 11404 / NTSC; // 380.51326...
    const limit = cutSliverLimit(NTSC);

    const snapped = snapRangeToCutJoins({ start: 376.15, end: 380.46 }, [join], limit, { min: 0, max: 500 });
    expect(snapped.range.start).toBe(376.15);
    expect(snapped.range.end).toBe(join);
    expect(snapped.snapped).toEqual([{ side: "end", from: 380.46, to: join, gapMs: 53 }]);

    const keptGap = snapRangeToCutJoins({ start: join + 5 / NTSC, end: 383 }, [join], limit, { min: 0, max: 500 });
    expect(keptGap.snapped).toEqual([]);
    expect(keptGap.range.start).toBeCloseTo(join + 5 / NTSC, 6);
  });

  it("respects scope bounds, blocked stretches, and picks the closest join on each side", () => {
    const limit = cutSliverLimit(30);
    // Closest join before 10.08 is 10.05 (not 10.01)
    const closest = snapRangeToCutJoins({ start: 10.08, end: 12 }, [10.01, 10.05], limit, { min: 0, max: 20 });
    expect(closest.range.start).toBe(10.05);

    // Scope bound prevents snapping outside [10.06, 20]
    const bounded = snapRangeToCutJoins({ start: 10.08, end: 12 }, [10.05], limit, { min: 10.06, max: 20 });
    expect(bounded.snapped).toEqual([]);
    expect(bounded.range.start).toBe(10.08);

    // Blocked predicate prevents snapping across kept footage
    const blocked = snapRangeToCutJoins(
      { start: 10.08, end: 12 },
      [10.05],
      limit,
      { min: 0, max: 20 },
      reach => reach.start < 10.07 && reach.end > 10.06,
    );
    expect(blocked.snapped).toEqual([]);
  });
});
