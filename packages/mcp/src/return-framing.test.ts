import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, Transform, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { briefPictures } from "./brief-pictures.js";
import { newReturnFramings, returnFramings } from "./return-framing.js";

const canvas = { width: 3840, height: 2160 };
const media: MediaAsset[] = [
  { id: "camera", kind: "video", name: "cam", path: "cam.mp4", width: 3840, height: 2160, hasAlpha: false },
  { id: "broll", kind: "video", name: "broll", path: "broll.mp4", width: 3840, height: 2160, hasAlpha: false },
  { id: "full_gfx", kind: "graphic", name: "full", path: "full.mp4", width: 3840, height: 2160, hasAlpha: false, duration: 10,
    graphic: { source: "graphics/full/index.html", fullFrame: true } },
  { id: "full_gfx2", kind: "graphic", name: "full2", path: "full2.mp4", width: 3840, height: 2160, hasAlpha: false, duration: 5,
    graphic: { source: "graphics/full2/index.html", fullFrame: true } },
  { id: "pip_gfx", kind: "graphic", name: "pip", path: "pip.mov", width: 3840, height: 2160, hasAlpha: true, duration: 6,
    graphic: { source: "graphics/pip/index.html" } },
];

const wide = Transform.parse({ scale: 1.003 });
const punched = Transform.parse({ scale: 1.003, cropLeft: 0.06, cropRight: 0.06, cropTop: 0, cropBottom: 0.12 });

function baseTimeline(ops: object[]): Timeline {
  return applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v2", kind: "video", name: "B-roll", clips: [] } },
    ...ops,
  ] as never);
}

describe("returnFramings", () => {
  it("flags returning from full-screen B-roll to wide camera followed by a punch-in within 3 s, and ignores holds past 3 s", () => {
    const quick = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 12.6, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 14, sourceOut: 24, timelineIn: 12.6, transform: punched } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(quick, media, canvas)).toEqual([{
      from: 10, to: 12.6, seconds: 2.6, change: "framingCut",
      overlay: "g1", shows: "c1", mediaId: "camera", afterClip: "c2",
      fromZoom: 1, toZoom: 1.14,
    }]);

    // Holding 4.4 s before punching in is clean under the 3 s default.
    const steady = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 14.4, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 16, sourceOut: 26, timelineIn: 14.4, transform: punched } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(steady, media, canvas)).toEqual([]);

    // Custom windowSeconds: 2 ignores 2.6 s, and 0 disables the check.
    expect(returnFramings(quick, media, canvas, { windowSeconds: 2 })).toEqual([]);
    expect(returnFramings(quick, media, canvas, { windowSeconds: 0 })).toEqual([]);
  });

  it("flags zooming out shortly after returning, and allows landing already in the target framing", () => {
    const zoomOut = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 12.8, timelineIn: 0, transform: punched } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 14, sourceOut: 24, timelineIn: 12.8, transform: wide } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(zoomOut, media, canvas)).toEqual([{
      from: 10, to: 12.8, seconds: 2.8, change: "framingCut",
      overlay: "g1", shows: "c1", mediaId: "camera", afterClip: "c2",
      fromZoom: 1.14, toZoom: 1,
    }]);

    // Landing already punched in on the return frame (or within sub-half-frame rounding) and holding steady is clean.
    const landed = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.01, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 10.01, sourceOut: 24, timelineIn: 10.01, transform: punched } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(landed, media, canvas)).toEqual([]);
  });

  it("catches an immediate smooth zoom/split move right after returning from full-screen B-roll, and ignores moves already finished before exit", () => {
    const smoothReturn = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.01, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 10.01, sourceOut: 20, timelineIn: 10.01,
        transform: wide,
        mask: { shape: "rect", x: 0.3335, y: 0.5, width: 0.667, height: 1, feather: 0, invert: false },
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { x: -0.155, y: 0.068, scale: 1.14 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "split", kind: "media", mediaId: "pip_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 10.01, volume: 0 } },
    ]);
    expect(returnFramings(smoothReturn, media, canvas)).toEqual([{
      from: 10, to: 10.01, seconds: 0.01, change: "zoomMove",
      overlay: "g1", shows: "c2", mediaId: "camera",
      fromZoom: 1, toZoom: 1.14, moveTo: 10.76,
    }]);

    // A smooth move that settled at 9.8 s (while hidden under full-screen B-roll ending at 10 s) is NOT flagged.
    const alreadySettled = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0,
        transform: wide,
        keyframes: [
          { time: 9.0, transform: { x: 0, y: 0, scale: 1.003 }, ease: "easeInOut" },
          { time: 9.8, transform: { x: 0, y: 0, scale: 1.14 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(alreadySettled, media, canvas)).toEqual([]);
  });

  it("catches an instantaneous hold-keyframe punch-in inside a single clip shortly after B-roll ends", () => {
    const holdStep = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0,
        transform: wide,
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: "hold" },
          { time: 11.5, transform: { x: 0, y: 0.06, scale: 1.15 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(holdStep, media, canvas)).toEqual([{
      from: 10, to: 11.5, seconds: 1.5, change: "framingCut",
      overlay: "g1", shows: "c1", mediaId: "camera",
      fromZoom: 1, toZoom: 1.15,
    }]);
  });

  it("catches a brief same-framing source-jump cut right after full-screen B-roll, but not a seamless split or a steady cut > 1 s later", () => {
    const jumpFlash = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.08, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 12, sourceOut: 20, timelineIn: 10.08, transform: wide } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(jumpFlash, media, canvas)).toEqual([{
      from: 10, to: 10.08, seconds: 0.08, change: "jumpCut",
      overlay: "g1", shows: "c1", mediaId: "camera", afterClip: "c2",
    }]);

    // Seamless splitClip (sourceIn === prev.sourceOut) is not a jump cut.
    const seamlessSplit = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.08, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 10.08, sourceOut: 20, timelineIn: 10.08, transform: wide } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(seamlessSplit, media, canvas)).toEqual([]);

    // Same-framing dialogue cut 2.4 s after returning (no zoom change) is fine.
    const laterSteadyCut = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 12.4, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 15, sourceOut: 25, timelineIn: 12.4, transform: wide } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    expect(returnFramings(laterSteadyCut, media, canvas)).toEqual([]);
  });

  it("ignores back-to-back full-screen B-roll, hidden punch-ins under a next B-roll, and non-full-screen PiP overlays, while still catching punch-ins behind a PiP", () => {
    const tl = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 11, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 12, sourceOut: 18.2, timelineIn: 11, transform: punched } },
      { op: "addClip", trackId: "v1", clip: { id: "c3", kind: "media", mediaId: "camera", sourceIn: 18, sourceOut: 32, timelineIn: 17.2, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c4", kind: "media", mediaId: "camera", sourceIn: 33, sourceOut: 40, timelineIn: 32, transform: punched } },
      // Back-to-back full-screen graphics: g1 (4..10) -> g2 (10..15). The cut at 11 is hidden under g2; exit at 15 -> cut at 17.2 (+2.2 s) IS visible behind pip!
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "g2", kind: "media", mediaId: "full_gfx2", sourceIn: 0, sourceOut: 5, timelineIn: 10, volume: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "pip1", kind: "media", mediaId: "pip_gfx", sourceIn: 0, sourceOut: 5, timelineIn: 15.3, volume: 0 } },
      // Transparent PiP ending at 31 (1 s before c4 punch-in at 32) is NOT a full-screen cutaway.
      { op: "addClip", trackId: "v2", clip: { id: "pip2", kind: "media", mediaId: "pip_gfx", sourceIn: 0, sourceOut: 5, timelineIn: 26, volume: 0 } },
    ]);
    expect(returnFramings(tl, media, canvas)).toEqual([{
      from: 15, to: 17.2, seconds: 2.2, change: "framingCut",
      overlay: "g2", shows: "c2", mediaId: "camera", afterClip: "c3",
      fromZoom: 1.14, toZoom: 1,
    }]);
  });

  it("avoids duplicating sub-second framing cuts already reported in briefPictures, while catching faded exits briefPictures skips", () => {
    const hardFlash = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.2, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 12, sourceOut: 20, timelineIn: 10.2, transform: punched } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
    ]);
    const brief = briefPictures(hardFlash, media, canvas);
    expect(brief).toHaveLength(1);
    expect(returnFramings(hardFlash, media, canvas, { existingBrief: brief })).toEqual([]);

    // With videoFadeOut, briefPictures skips it, so returnFramings catches it cleanly.
    const fadedFlash = applyOps(hardFlash, [{ op: "updateClip", clipId: "g1", patch: { videoFadeOut: 0.3 } }] as never);
    const fadedBrief = briefPictures(fadedFlash, media, canvas);
    expect(fadedBrief).toEqual([]);
    expect(returnFramings(fadedFlash, media, canvas, { existingBrief: fadedBrief })).toEqual([{
      from: 10, to: 10.2, seconds: 0.2, change: "framingCut",
      overlay: "g1", shows: "c1", mediaId: "camera", afterClip: "c2",
      fromZoom: 1, toZoom: 1.14,
    }]);
  });

  it("newReturnFramings catches both edit orders (B-roll after punch-ins and punch-ins after B-roll) and stays silent on unrelated ripple shifts", () => {
    const punchedOnly = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 22.5, timelineIn: 10, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 24, sourceOut: 34, timelineIn: 22.5, transform: punched } },
    ]);
    // Order 1: adding full-screen B-roll over an already-punched-in timeline.
    const brollAdded = applyOps(punchedOnly, [
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 6, timelineIn: 14, volume: 0 } },
    ] as never);
    expect(newReturnFramings(punchedOnly, brollAdded, media, canvas)).toHaveLength(1);

    // Order 2: adding a punch-in after full-screen B-roll is already on the timeline.
    const brollOnly = applyOps(brollAdded, [
      { op: "updateClip", clipId: "c2", patch: { transform: wide } },
    ] as never);
    expect(newReturnFramings(brollOnly, brollAdded, media, canvas)).toHaveLength(1);

    // Unrelated earlier ripple delete shifts timestamps by -2 s: pre-existing returnFraming is NOT re-reported.
    const shifted = applyOps(brollAdded, [{ op: "rippleDelete", start: 1, end: 3 }] as never);
    expect(newReturnFramings(brollAdded, shifted, media, canvas)).toEqual([]);
  });

  it("flags opening framing shifts (smooth zoom or framing cut) right at the start of the video, and ignores steady or pre-framed openings", () => {
    // 0.0..0.4 s wide camera followed by a 0.75 s zoom-in at 0.4 s (as in an opening graphic shift).
    const openingZoom = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 44.6, sourceOut: 45, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 45, sourceOut: 53, timelineIn: 0.4, transform: wide,
        keyframes: [
          { time: 0, transform: { scale: 1.003, x: 0, y: 0 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { scale: 1.32, x: -0.16, y: 0.16 }, ease: "linear" },
        ] } },
    ]);
    expect(returnFramings(openingZoom, media, canvas)).toEqual([{
      from: 0, to: 0.4, seconds: 0.4, change: "zoomMove",
      opening: true, shows: "c1", mediaId: "camera",
      fromZoom: 1, toZoom: 1.32, moveTo: 1.15,
    }]);

    // Immediate zoom right from t = 0 is also caught.
    const immediateZoom = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 44.6, sourceOut: 53, timelineIn: 0, transform: wide,
        keyframes: [
          { time: 0, transform: { scale: 1.003, x: 0, y: 0 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { scale: 1.32, x: -0.16, y: 0.16 }, ease: "linear" },
        ] } },
    ]);
    expect(returnFramings(immediateZoom, media, canvas)).toEqual([{
      from: 0, to: 0, seconds: 0, change: "zoomMove",
      opening: true, shows: "c0", mediaId: "camera",
      fromZoom: 1, toZoom: 1.32, moveTo: 0.75,
    }]);

    // Hard framing cut 1.5 s into the video is caught; a < 1 s hard opening cut is deduplicated against briefPictures.
    const openingCut = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 1.5, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 1.5, sourceOut: 10, timelineIn: 1.5, transform: punched } },
    ]);
    expect(returnFramings(openingCut, media, canvas, { existingBrief: briefPictures(openingCut, media, canvas) })).toEqual([{
      from: 0, to: 1.5, seconds: 1.5, change: "framingCut",
      opening: true, shows: "c0", mediaId: "camera", afterClip: "c1",
      fromZoom: 1, toZoom: 1.14,
    }]);

    const subSecondCut = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 0.4, timelineIn: 0, transform: wide } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0.4, sourceOut: 10, timelineIn: 0.4, transform: punched } },
    ]);
    const brief = briefPictures(subSecondCut, media, canvas);
    expect(brief).toHaveLength(1);
    expect(returnFramings(subSecondCut, media, canvas, { existingBrief: brief })).toEqual([]);

    // Opening already framed statically from t = 0 (even across a same-framing dialogue jump cut at 0.6 s) is clean.
    const preFramed = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 0.6, timelineIn: 0, transform: punched } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 2.0, sourceOut: 10, timelineIn: 0.6, transform: punched } },
    ]);
    expect(returnFramings(preFramed, media, canvas)).toEqual([]);

    // Holding wide past 3 s before zooming is clean.
    const laterZoom = baseTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0, transform: wide,
        keyframes: [
          { time: 4, transform: { scale: 1.003, x: 0, y: 0 }, ease: [0.3, 0, 0.2, 1] },
          { time: 4.75, transform: { scale: 1.32, x: -0.16, y: 0.16 }, ease: "linear" },
        ] } },
    ]);
    expect(returnFramings(laterZoom, media, canvas)).toEqual([]);

    // newReturnFramings catches newly added opening zooms and stays silent when already present.
    expect(newReturnFramings(preFramed, openingZoom, media, canvas)).toHaveLength(1);
    expect(newReturnFramings(openingZoom, openingZoom, media, canvas)).toEqual([]);
  });
});
