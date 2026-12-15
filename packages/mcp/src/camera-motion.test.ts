import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, Transform, type MediaAsset, type Timeline } from "@scarlet/timeline";
import { cameraMotions, newCameraMotions } from "./camera-motion.js";

const canvas = { width: 3840, height: 2160 };
const media: MediaAsset[] = [
  { id: "camera", kind: "video", name: "cam", path: "cam.mp4", width: 3840, height: 2160, hasAlpha: false },
  { id: "full_gfx", kind: "graphic", name: "full", path: "full.mp4", width: 3840, height: 2160, hasAlpha: false, duration: 10,
    graphic: { source: "graphics/full/index.html", fullFrame: true } },
  { id: "rail_gfx", kind: "graphic", name: "rail", path: "rail.mov", width: 3840, height: 2160, hasAlpha: true, duration: 10,
    graphic: { source: "graphics/rail/index.html" } },
];

const wide = Transform.parse({ scale: 1.003 });
const zoomedSide = Transform.parse({ x: -0.1584, y: 0.1584, scale: 1.3197 });
const zoomedSideCrop = Transform.parse({ scale: 1.003, cropLeft: 0.24, cropBottom: 0.24 });
const punched = Transform.parse({ x: 0, y: 0.1101, scale: 1.2232 });
const punchedCrop = Transform.parse({ scale: 1.003, cropLeft: 0.09, cropRight: 0.09, cropBottom: 0.18 });

function makeTimeline(ops: object[]): Timeline {
  return applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
    ...ops,
  ] as never);
}

describe("cameraMotions", () => {
  it("lists a framing held for less than the skill allows only when asked, glide or straight cut", () => {
    // 20 s of camera: pushed in from 5 s to 6 s, straight back out 1.3 s later, and cut closer 1.2 s after that.
    const clip = (id: string, at: number, to: number, look: object) => ({ op: "addClip", trackId: "v1", clip: { id, kind: "media", mediaId: "camera", sourceIn: at, sourceOut: to, timelineIn: at, ...look } });
    const tl = makeTimeline([
      clip("pushed", 0, 7.3, { transform: wide, keyframes: [
        { time: 5, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] }, { time: 6, transform: { x: 0, y: 0, scale: 1.12 }, ease: "linear" }] }),
      clip("back", 7.3, 8.5, { transform: wide }),
      clip("closer", 8.5, 20, { transform: punched }),
    ]);
    const holds = (holdUnder?: number) => cameraMotions(tl, media, canvas, { holdUnder }).filter(m => m.issue === "shortHold").map(m => [m.from, m.to, m.gap, m.clip, m.nextClip]);
    expect(holds()).toEqual([]);
    expect(holds(1.25)).toEqual([[7.3, 8.5, 1.2, "back", "closer"]]);
    expect(holds(1.5)).toEqual([[6, 7.3, 1.3, "pushed", "back"], [7.3, 8.5, 1.2, "back", "closer"]]);
  });

  it("catches a snapped double zoom-out left behind when a graphic shifts earlier (0:26 bug)", () => {
    const tl = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c_hold", kind: "media", mediaId: "camera", sourceIn: 79, sourceOut: 80.84, timelineIn: 21.55, transform: zoomedSideCrop } },
      { op: "addClip", trackId: "v1", clip: { id: "c_first", kind: "media", mediaId: "camera", sourceIn: 83.75, sourceOut: 86.386, timelineIn: 23.39,
        transform: zoomedSide,
        keyframes: [
          { time: 1.86, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
          { time: 2.61, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c_orphan", kind: "media", mediaId: "camera", sourceIn: 90.223, sourceOut: 90.947, timelineIn: 26.026,
        transform: zoomedSide,
        keyframes: [
          { time: 0, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.724, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c_after", kind: "media", mediaId: "camera", sourceIn: 90.947, sourceOut: 95, timelineIn: 26.75 } },
      // Transparent alpha graphic over the first zoom-out does NOT hide the camera beneath.
      { op: "addClip", trackId: "v2", clip: { id: "g_musk", kind: "media", mediaId: "rail_gfx", sourceIn: 0, sourceOut: 5.2, timelineIn: 20.8, volume: 0 } },
    ]);

    expect(cameraMotions(tl, media, canvas)).toEqual([{
      issue: "doubleMove",
      from: 25.25,
      to: 26.75,
      mediaId: "camera",
      clip: "c_first",
      nextClip: "c_orphan",
      snapAt: 26.026,
      fromZoom: 1.32,
      toZoom: 1,
      nextFromZoom: 1.32,
      nextToZoom: 1,
    }]);
  });

  it("catches zooming out and quickly zooming back in (0:36 bug), while ignoring steady holds >= 2 s", () => {
    const quick = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c_mid", kind: "media", mediaId: "camera", sourceIn: 97, sourceOut: 99.7, timelineIn: 30, transform: punchedCrop } },
      { op: "addClip", trackId: "v1", clip: { id: "c_out", kind: "media", mediaId: "camera", sourceIn: 106.07, sourceOut: 109.67, timelineIn: 32.7,
        transform: punched,
        keyframes: [
          { time: 2.85, transform: { x: 0, y: 0.1101, scale: 1.2232 }, ease: [0.3, 0, 0.2, 1] },
          { time: 3.6, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c_gap", kind: "media", mediaId: "camera", sourceIn: 109.67, sourceOut: 110.32, timelineIn: 36.3 } },
      { op: "addClip", trackId: "v1", clip: { id: "c_in", kind: "media", mediaId: "camera", sourceIn: 110.32, sourceOut: 114.28, timelineIn: 36.95,
        transform: wide,
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { x: 0.2253, y: 0.2253, scale: 1.4536 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "g_next", kind: "media", mediaId: "rail_gfx", sourceIn: 0, sourceOut: 10, timelineIn: 36.95, volume: 0 } },
    ]);

    expect(cameraMotions(quick, media, canvas)).toEqual([{
      issue: "quickReversal",
      from: 35.55,
      to: 37.7,
      mediaId: "camera",
      clip: "c_out",
      nextClip: "c_in",
      gap: 0.65,
      fromZoom: 1.22,
      toZoom: 1,
      nextFromZoom: 1,
      nextToZoom: 1.45,
    }]);

    // A 2.75 s wide hold between two graphics' moves is comfortable and NOT flagged.
    const steady = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c_out", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 6, timelineIn: 0,
        transform: zoomedSide,
        keyframes: [
          { time: 5.25, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
          { time: 6, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c_gap", kind: "media", mediaId: "camera", sourceIn: 6, sourceOut: 8.75, timelineIn: 6 } },
      { op: "addClip", trackId: "v1", clip: { id: "c_in", kind: "media", mediaId: "camera", sourceIn: 8.75, sourceOut: 14, timelineIn: 8.75,
        transform: wide,
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { x: 0.2253, y: 0.2253, scale: 1.4536 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(steady, media, canvas)).toEqual([]);
  });

  it("catches an orphaned zoom-out (snap into move) and an orphaned zoom-in (snap after move)", () => {
    const orphanOut = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 8, sourceOut: 8.75, timelineIn: 5,
        transform: zoomedSide,
        keyframes: [
          { time: 0, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(orphanOut, media, canvas)).toEqual([{
      issue: "snapMove",
      from: 5,
      to: 5.75,
      mediaId: "camera",
      clip: "c1",
      nextClip: "c2",
      snapAt: 5,
      fromZoom: 1,
      toZoom: 1.32,
      nextFromZoom: 1.32,
      nextToZoom: 1,
    }]);

    const orphanIn = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0,
        transform: wide,
        keyframes: [
          { time: 4.25, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 5, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 7, sourceOut: 12, timelineIn: 5 } },
    ]);
    expect(cameraMotions(orphanIn, media, canvas)).toEqual([{
      issue: "snapMove",
      from: 4.25,
      to: 5,
      mediaId: "camera",
      clip: "c1",
      nextClip: "c2",
      snapAt: 5,
      fromZoom: 1,
      toZoom: 1.32,
      nextFromZoom: 1.32,
      nextToZoom: 1,
    }]);
  });

  it("catches a hard cut punch-out right before a smooth zoom-in, and a stuttered double zoom without a snap", () => {
    const hardThenSmooth = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0, transform: punchedCrop } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 12, sourceOut: 12.6, timelineIn: 10 } },
      { op: "addClip", trackId: "v1", clip: { id: "c3", kind: "media", mediaId: "camera", sourceIn: 12.6, sourceOut: 18, timelineIn: 10.6,
        transform: wide,
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(hardThenSmooth, media, canvas)).toEqual([{
      issue: "quickReversal",
      from: 10,
      to: 11.35,
      mediaId: "camera",
      clip: "c2",
      nextClip: "c3",
      gap: 0.6,
      fromZoom: 1.22,
      toZoom: 1,
      nextFromZoom: 1,
      nextToZoom: 1.32,
    }]);

    const stutter = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0,
        transform: Transform.parse({ scale: 1.4 }),
        keyframes: [
          { time: 2, transform: { x: 0, y: 0, scale: 1.4 }, ease: "easeInOut" },
          { time: 2.5, transform: { x: 0, y: 0, scale: 1.2 }, ease: "linear" },
          { time: 2.9, transform: { x: 0, y: 0, scale: 1.2 }, ease: "easeInOut" },
          { time: 3.4, transform: { x: 0, y: 0, scale: 1 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(stutter, media, canvas)).toEqual([{
      issue: "doubleMove",
      from: 2,
      to: 3.4,
      mediaId: "camera",
      clip: "c1",
      gap: 0.4,
      fromZoom: 1.4,
      toZoom: 1.2,
      nextFromZoom: 1.2,
      nextToZoom: 1,
    }]);
  });

  it("ignores continuous moves across dialogue cuts, hidden moves under opaque full-frame graphics, 3 s graphic holds, and jump-cut punch-ins", () => {
    // 1. Single smooth move split across a dialogue jump cut (shared timeline keyframe window).
    const acrossCut = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 4.4, timelineIn: 0,
        transform: wide,
        keyframes: [
          { time: 4.0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 4.75, transform: { x: 0, y: 0.1101, scale: 1.2232 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 8, sourceOut: 15, timelineIn: 4.4,
        transform: wide,
        keyframes: [
          { time: -0.4, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.35, transform: { x: 0, y: 0.1101, scale: 1.2232 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(acrossCut, media, canvas)).toEqual([]);

    // 2. Moves completely hidden behind an opaque full-frame graphic (like 18.35..21.55).
    const hidden = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0,
        transform: zoomedSide,
        keyframes: [
          { time: 2.1, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
          { time: 2.85, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
          { time: 3.5, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 4.25, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "g_full", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 3.2, timelineIn: 2.0, volume: 0 } },
    ]);
    expect(cameraMotions(hidden, media, canvas)).toEqual([]);

    // 3. Normal 3-second side-rail graphic: 0.75 s zoom-in + 1.5 s hold + 0.75 s zoom-out.
    const shortGraphic = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0,
        transform: wide,
        keyframes: [
          { time: 2, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 2.75, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: "linear" },
          { time: 4.25, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
          { time: 5, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(shortGraphic, media, canvas)).toEqual([]);

    // 4. Jump cut into a tighter framing followed by a slow push-in (same direction, real source jump).
    const cutAndPush = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 9, sourceOut: 15, timelineIn: 5,
        transform: Transform.parse({ scale: 1.15 }),
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.15 }, ease: "linear" },
          { time: 5, transform: { x: 0, y: 0, scale: 1.25 }, ease: "linear" },
        ] } },
    ]);
    expect(cameraMotions(cutAndPush, media, canvas)).toEqual([]);
  });

  it("skips both picture scans when a caption edit copies the video tracks unchanged", () => {
    const before = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
    ]);
    const after = applyOps(before, [{ op: "addTrack", index: 0, track: {
      id: "cc", kind: "caption", name: "Captions", muted: false, hidden: false,
      clips: [{ id: "cue", kind: "caption", timelineIn: 0, timelineOut: 1, text: "Welcome", enabled: true }],
    } }]);
    const camera = { ...media[0]!, get width(): number { throw new Error("Unexpected picture scan"); } };
    expect(newCameraMotions(before, after, [camera], canvas)).toEqual([]);
  });

  it("checks layer order and visibility even when the underlying clips are unchanged", () => {
    const covered = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "hold", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "move", kind: "media", mediaId: "camera", sourceIn: 8, sourceOut: 9, timelineIn: 5,
        transform: zoomedSide, keyframes: [{ time: 0, transform: zoomedSide }, { time: 0.75, transform: wide }] } },
      { op: "addClip", trackId: "v2", clip: { id: "cover", kind: "media", mediaId: "full_gfx", sourceIn: 0, sourceOut: 2, timelineIn: 4 } },
    ]);
    const behind = { ...covered, tracks: [...covered.tracks].reverse() };
    const hidden = { ...covered, tracks: covered.tracks.map(t => t.id === "v2" ? { ...t, hidden: true } : t) };
    const moved = applyOps(covered, [{ op: "moveClip", clipId: "cover", timelineIn: 0 }]);
    expect(cameraMotions(covered, media, canvas)).toEqual([]);
    for (const exposed of [behind, hidden, moved]) {
      expect(newCameraMotions(covered, exposed, media, canvas)).toMatchObject([
        { issue: "snapMove", clip: "hold", nextClip: "move", snapAt: 5 },
      ]);
    }
  });

  it("compares each warning against its own source position when the second shot changes", () => {
    const before = makeTimeline([0, 10].map(start => ({
      op: "addClip", trackId: "v1", clip: { id: "cam" + start, kind: "media", mediaId: "camera",
        timelineIn: start, sourceIn: start, sourceOut: start + 5, transform: Transform.parse({ scale: 1.4 }),
        keyframes: [1.4, 1.2, 1.2, 1].map((scale, i) => ({ time: 1 + i * 0.5, transform: { scale } })) },
    })));
    const after = applyOps(before, [{ op: "updateClip", clipId: "cam10", patch: { sourceIn: 20, sourceOut: 25 } }]);
    expect(newCameraMotions(null, before, media, canvas)).toHaveLength(2);
    expect(newCameraMotions(before, after, media, canvas)).toMatchObject([{ issue: "doubleMove", clip: "cam10", from: 11 }]);
  });

  it("reports only newly introduced issues in newCameraMotions, ignoring pre-existing ones shifted by earlier ripples", () => {
    const before = makeTimeline([
      { op: "addClip", trackId: "v1", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 5, sourceOut: 10, timelineIn: 5,
        transform: punched,
        keyframes: [
          { time: 4.25, transform: { x: 0, y: 0.1101, scale: 1.2232 }, ease: [0.3, 0, 0.2, 1] },
          { time: 5, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
        ] } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 10.6, timelineIn: 10 } },
      { op: "addClip", trackId: "v1", clip: { id: "c3", kind: "media", mediaId: "camera", sourceIn: 10.6, sourceOut: 16, timelineIn: 10.6,
        transform: wide,
        keyframes: [
          { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
          { time: 0.75, transform: { x: 0.2253, y: 0.2253, scale: 1.4536 }, ease: "linear" },
        ] } },
    ]);
    const shifted = applyOps(before, [{ op: "rippleDelete", start: 0, end: 2 }]);
    expect(cameraMotions(before, media, canvas)).toHaveLength(1);
    expect(cameraMotions(shifted, media, canvas)).toHaveLength(1);
    expect(newCameraMotions(before, shifted, media, canvas)).toEqual([]);
  });
});
