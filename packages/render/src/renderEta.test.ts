import { describe, expect, it } from "vitest";
import type { MediaAsset, MediaClip, Timeline, TransitionPlan } from "@scarlet/timeline";
import { RenderEtaEstimator, segmentComplexity } from "./renderEta.js";

const emptyTransitions: Pick<TransitionPlan, "motions"> = { motions: new Map() };

function videoAsset(id: string, overrides: Partial<MediaAsset> = {}): MediaAsset {
  return {
    id,
    name: `${id}.mp4`,
    path: `${id}.mp4`,
    kind: "video",
    duration: 120,
    width: 3840,
    height: 2160,
    fps: 30,
    hasAudio: true,
    hasAlpha: false,
    ...overrides,
  } as MediaAsset;
}

function mediaClip(id: string, mediaId: string, timelineIn: number, duration: number, overrides: Partial<MediaClip> = {}): MediaClip {
  return {
    id,
    kind: "media",
    mediaId,
    timelineIn,
    sourceIn: 0,
    sourceOut: duration,
    speed: 1,
    volume: 1,
    opacity: 1,
    videoFadeIn: 0,
    videoFadeOut: 0,
    audioFadeIn: 0,
    audioFadeOut: 0,
    effects: [],
    ...overrides,
  } as MediaClip;
}

function makeTimeline(tracks: Timeline["tracks"]): Timeline {
  return {
    version: "v1",
    background: "#000000",
    tracks,
  } as Timeline;
}

describe("segmentComplexity", () => {
  it("scores plain single-clip video as 1.0 and increases weight for overlays, effects, transitions, motion, and captions", () => {
    const cam = videoAsset("cam");
    const overlay = videoAsset("gfx", { hasAlpha: true });
    const hdrCam = videoAsset("hdr", { color: { hdr: "pq" } as MediaAsset["color"] });
    const media = new Map<string, MediaAsset>([
      [cam.id, cam],
      [overlay.id, overlay],
      [hdrCam.id, hdrCam],
    ]);

    const plain = makeTimeline([{ id: "v1", kind: "video", clips: [mediaClip("c1", "cam", 0, 10)] }]);
    expect(segmentComplexity(plain, { start: 0, end: 10 }, media, emptyTransitions, { fps: 30, encoder: "h264_videotoolbox" })).toBe(1);

    const withChromeCaptions = makeTimeline([
      { id: "v1", kind: "video", clips: [mediaClip("c1", "cam", 0, 10)] },
      {
        id: "cap",
        kind: "caption",
        clips: [{ id: "cap1", kind: "caption", timelineIn: 1, timelineOut: 5, text: "Hello world" } as never],
      },
    ]);
    const chromeScore = segmentComplexity(withChromeCaptions, { start: 0, end: 10 }, media, emptyTransitions, {
      fps: 30,
      encoder: "h264_videotoolbox",
      captionRenderer: "chrome",
    });
    const drawtextScore = segmentComplexity(withChromeCaptions, { start: 0, end: 10 }, media, emptyTransitions, {
      fps: 30,
      encoder: "h264_videotoolbox",
      captionRenderer: "drawtext",
    });
    expect(chromeScore).toBeGreaterThan(drawtextScore);
    expect(drawtextScore).toBeGreaterThan(1);

    const heavy = makeTimeline([
      {
        id: "v1",
        kind: "video",
        clips: [
          mediaClip("c1", "hdr", 0, 10, {
            effects: [{ id: "e1", type: "blur", enabled: true, params: { sigma: 12 } } as never],
            keyframes: [
              { time: 0, transform: { scale: 1 } },
              { time: 5, transform: { scale: 1.25 } },
            ] as never,
          }),
        ],
      },
      { id: "v2", kind: "video", clips: [mediaClip("c2", "gfx", 0, 10)] },
    ]);
    const hwHeavy = segmentComplexity(heavy, { start: 0, end: 10 }, media, emptyTransitions, {
      fps: 30,
      encoder: "h264_videotoolbox",
    });
    const bestHeavy = segmentComplexity(heavy, { start: 0, end: 10 }, media, emptyTransitions, {
      fps: 30,
      encoder: "libx264",
      best: true,
    });
    // Hardware encoders amplify filter-graph overhead more than slow software x264.
    expect(hwHeavy).toBeGreaterThan(bestHeavy);
    expect(bestHeavy).toBeGreaterThan(1.4);
    expect(hwHeavy).toBeLessThanOrEqual(5);
  });
});

describe("RenderEtaEstimator", () => {
  it("waits for warmup, ignores reused segments completely, and tracks steady renders with zero lag", () => {
    let nowMs = 0;
    // Suppose 4 earlier segments were reused (indices 0..3) and only 6 uncached 10s segments remain (indices 4..9).
    const items = Array.from({ length: 6 }, (_, k) => ({ index: k + 4, duration: 10, complexity: 1 }));
    const eta = new RenderEtaEstimator(items, 1, () => nowMs);

    eta.markStarted(4);
    // Too early (< 4s elapsed): no noisy guess yet.
    nowMs = 2000;
    expect(eta.update(4, 0.2)).toBeUndefined();

    // 5s elapsed, half of a 10s segment done -> 0.5x realtime (1s wall per 1s video), 55s of uncached video left -> 55s.
    nowMs = 5000;
    expect(eta.update(4, 0.5)).toBe(55);

    // 10s elapsed, segment 4 finishes -> 50s left.
    nowMs = 10_000;
    expect(eta.complete(4)).toBe(50);

    // 20s elapsed, segment 5 finishes -> 40s left (predict-then-update decay keeps zero lag).
    eta.markStarted(5);
    nowMs = 20_000;
    expect(eta.complete(5)).toBe(40);

    // Finish all remaining segments: once picture encoding is done, ETA clears to undefined.
    for (let idx = 6; idx <= 9; idx++) {
      eta.markStarted(idx);
      nowMs += 10_000;
      const left = eta.complete(idx);
      if (idx < 9) expect(left).toBe((9 - idx) * 10);
      else expect(left).toBeUndefined();
    }
  });

  it("excludes mid-run cache hits instead of treating them as infinite encoding speed", () => {
    let nowMs = 0;
    const items = Array.from({ length: 4 }, (_, i) => ({ index: i, duration: 10, complexity: 1 }));
    const eta = new RenderEtaEstimator(items, 1, () => nowMs);

    // Segment 0 takes 20s (2s wall per 1s video).
    eta.markStarted(0);
    nowMs = 20_000;
    expect(eta.complete(0)).toBe(60);

    // Segment 1 was filled concurrently by playback and finishes instantaneously as cached.
    eta.markStarted(1);
    nowMs = 20_010;
    // Remaining uncached video drops from 30s to 20s at 2s/s -> 40s, NOT falsely sped up to ~20s.
    expect(eta.markCachedMidRun(1)).toBe(40);

    // After another 10s of encoding half of segment 2 (15s remaining @ 2s/s = 30s), estimate stays right on 30s.
    eta.markStarted(2);
    nowMs = 30_010;
    expect(eta.update(2, 0.5)).toBe(30);
  });

  it("weights heavier segments ahead and calibrates online as both plain and complex segments complete", () => {
    let nowMs = 0;
    // 2 plain segments (c=1.0), 2 complex segments (c=2.0), followed by 6 more complex segments (c=2.0).
    // Suppose on this machine complex segments actually take 3x as long as plain segments (30s vs 10s).
    const items = [
      { index: 0, duration: 10, complexity: 1.0 },
      { index: 1, duration: 10, complexity: 2.0 },
      { index: 2, duration: 10, complexity: 1.0 },
      { index: 3, duration: 10, complexity: 2.0 },
      ...Array.from({ length: 6 }, (_, k) => ({ index: k + 4, duration: 10, complexity: 2.0 })),
    ];
    const eta = new RenderEtaEstimator(items, 1, () => nowMs);

    // Plain segment 0 takes 10s. Remaining has 1 plain (10) + 8 complex (8 * 10 * 2 = 160) = 170 work units -> 170s.
    eta.markStarted(0);
    nowMs += 10_000;
    const afterFirstPlain = eta.complete(0)!;
    // A naive duration-only estimator would say 90s here; complexity weighting predicts 170s (much closer to true 250s).
    expect(afterFirstPlain).toBe(170);

    // Complex segment 1 takes 30s (3x plain, empirical kappa = 2.0). Calibration lifts kappa above 1.0!
    eta.markStarted(1);
    nowMs += 30_000;
    eta.complete(1);
    expect(eta.complexityScale).toBeGreaterThan(1.2);

    // Plain segment 2 (10s) and complex segment 3 (30s) complete -> kappa climbs further toward 2.0.
    eta.markStarted(2);
    nowMs += 10_000;
    eta.complete(2);
    eta.markStarted(3);
    nowMs += 30_000;
    const afterCalibration = eta.complete(3)!;
    // True remaining time is 6 complex * 30s = 180s. Calibrated estimate should be close to 180s (far above naive 120s).
    expect(eta.complexityScale).toBeGreaterThan(1.4);
    expect(afterCalibration).toBeGreaterThan(145);
    expect(afterCalibration).toBeLessThan(205);
  });

  it("adapts smoothly when thermal throttling or background load slows encoding mid-export", () => {
    let nowMs = 0;
    const items = Array.from({ length: 20 }, (_, i) => ({ index: i, duration: 10, complexity: 1 }));
    const eta = new RenderEtaEstimator(items, 1, () => nowMs);

    // First 6 segments run fast: 5s each (30s elapsed, 14 segments remaining -> 70s left).
    for (let i = 0; i < 6; i++) {
      eta.markStarted(i);
      for (let step = 1; step <= 5; step++) {
        nowMs += 1000;
        eta.update(i, step / 5);
      }
      eta.complete(i);
    }
    expect(eta.estimate(nowMs)).toBe(70);

    // Now the machine slows down 2x (10s per segment) for the next 5 segments (50s elapsed, 9 segments remaining -> true 90s).
    for (let i = 6; i < 11; i++) {
      eta.markStarted(i);
      for (let step = 1; step <= 10; step++) {
        nowMs += 1000;
        eta.update(i, step / 10);
      }
      eta.complete(i);
    }
    const adapted = eta.estimate(nowMs)!;
    // Overall average alone would predict ~65s; blending with the 45s sliding window pulls it close to the true 90s.
    expect(adapted).toBeGreaterThan(75);
    expect(adapted).toBeLessThan(98);
  });

  it("measures the first batch using all sections encoded in that pass", () => {
    let nowMs = 0;
    const items = Array.from({ length: 16 }, (_, index) => ({ index, duration: 5, complexity: 1 }));
    const eta = new RenderEtaEstimator(items, 1, () => nowMs);
    const batch = items.slice(0, 8).map(item => item.index);
    for (const index of batch) eta.markStarted(index);
    nowMs = 40_000;
    expect(eta.completeBatch(batch)).toBe(40);
  });

  it("keeps the same countdown when parallel workers report repeatedly in the same instant", () => {
    let nowMs = 0;
    const items = [0, 1].map(index => ({ index, duration: 1000, complexity: 1 }));
    const eta = new RenderEtaEstimator(items, 2, () => nowMs);
    eta.markStarted(0);
    eta.markStarted(1);
    nowMs = 30_000;
    eta.update(0, 0.05);
    eta.update(1, 0.05);
    nowMs += 1000;
    const left = eta.update(0, 0.06);
    expect(left).toBeDefined();
    for (let i = 0; i < 20; i++) expect(eta.update(1, 0.06)).toBe(left);
  });

  it("keeps the projected finish within a minute through alternating fast and slow sections of a long export", () => {
    let nowMs = 0;
    const eta = new RenderEtaEstimator([
      { index: 0, duration: 2500, complexity: 1 },
      { index: 1, duration: 500, complexity: 1 },
    ], 1, () => nowMs);
    eta.markStarted(0);

    // Reach the last quarter at a steady pace, then alternate slow and fast sections every 30 seconds.
    let done = 2100;
    nowMs = done * 1000;
    eta.update(0, done / 2500);
    const finishTimes: number[] = [];
    for (const rate of [1, 1, 0.24, 1.76, 0.24, 1.76]) {
      for (let tick = 0; tick < 120; tick++) {
        nowMs += 250;
        done += rate * 0.25;
        const left = eta.update(0, done / 2500)!;
        finishTimes.push(nowMs / 1000 + left);
      }
    }
    expect(Math.max(...finishTimes) - Math.min(...finishTimes)).toBeLessThan(60);
  });

  it("guards tail parallelism when only one slow segment remains on a multi-worker export", () => {
    let nowMs = 0;
    // 2 concurrent workers: segments 0 and 1 run in parallel (10s wall for 20s video -> aggregate rate 2.0 video-s/s).
    const items = [
      { index: 0, duration: 10, complexity: 1 },
      { index: 1, duration: 10, complexity: 1 },
      { index: 2, duration: 10, complexity: 1 },
    ];
    const eta = new RenderEtaEstimator(items, 2, () => nowMs);
    eta.markStarted(0);
    eta.markStarted(1);
    nowMs = 10_000;
    eta.complete(0);
    eta.complete(1);

    // Segment 2 runs alone and is 25% done after 5s -> its own pace says 15s left (not 7.5s / 2).
    eta.markStarted(2);
    nowMs = 15_000;
    const est = eta.update(2, 0.25)!;
    expect(est).toBeGreaterThanOrEqual(8);
  });
});
