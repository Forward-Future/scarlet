import { describe, expect, it } from "vitest";
import { applyOps, clipEnd, emptyTimeline, sourceAt, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import {
  BRIEF_FADE_NEXT,
  BRIEF_PICTURES_NEXT,
  briefPictures,
  briefPicturesNext,
  CUT_GRID,
  cutShareOf,
  edgesOntoRecordingCuts,
  flashesOntoCuts,
  GRAPHIC_ENDS_BEFORE_CUT_NEXT,
  GRAPHIC_HOLDS_DURING_RETURN_NEXT,
  graphicEndsBeforeCut,
  graphicHoldsDuringReturn,
  newBriefPictures,
  newPictureWarnings,
  newGraphicEndsBeforeCut,
  newGraphicHoldsDuringReturn,
  type RecordingCut,
} from "./brief-pictures.js";
import { newReturnFramings } from "./return-framing.js";

const canvas = { width: 3840, height: 2160 };
const media = [
  { id: "camera", kind: "video", width: 3840, height: 2160 },
  { id: "screen", kind: "video", width: 3840, height: 2160 },
] as MediaAsset[];
const tight = { x: -0.005, y: -0.061, scale: 1.18, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
const zoomed = { x: -0.08, y: -0.61, scale: 3.64, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };

/** The stretch of his edit at 1:26 (2026-11-16): wide camera, a screen insert over it, then a punch-in at the next cut. */
function edit(insertEnd: number, extra: object[] = []): Timeline {
  return applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v_demo", kind: "video", name: "Screen", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 308.35, sourceOut: 314.52, timelineIn: 80.15 } },
    { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 332.44, sourceOut: 339.25, timelineIn: 86.32, transform: tight } },
    { op: "addClip", trackId: "v_demo", clip: { id: "wang_reply", kind: "media", mediaId: "screen", sourceIn: 322.22, sourceOut: 322.22 + (insertEnd - 83.05) * 0.25,
      speed: 0.25, timelineIn: 83.05, transform: zoomed } },
    ...extra,
  ] as never);
}

describe("briefPictures", () => {
  it("names the wide camera left on screen for four frames between an insert and a punch-in", () => {
    expect(briefPictures(edit(86.19), media, canvas)).toEqual([
      { from: 86.19, to: 86.32, seconds: 0.13, shows: ["wide"], before: ["wang_reply"], after: ["punch"] },
    ]);
  });

  it("says nothing when the insert ends on the cut, or the camera holds for a second", () => {
    expect(briefPictures(edit(86.32), media, canvas)).toEqual([]);
    expect(briefPictures(edit(85.2), media, canvas)).toEqual([]);
  });

  it("doesn't count a cut between two pieces at the same framing, or a change hidden under a full insert", () => {
    const tl = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "a", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "b", kind: "media", mediaId: "camera", sourceIn: 9, sourceOut: 9.2, timelineIn: 5 } },
      { op: "addClip", trackId: "v1", clip: { id: "c", kind: "media", mediaId: "camera", sourceIn: 12, sourceOut: 20, timelineIn: 5.2, transform: tight } },
      { op: "addClip", trackId: "v1", clip: { id: "d", kind: "media", mediaId: "camera", sourceIn: 20, sourceOut: 20.2, timelineIn: 13.2 } },
      { op: "addClip", trackId: "v1", clip: { id: "e", kind: "media", mediaId: "camera", sourceIn: 22, sourceOut: 30, timelineIn: 13.4, transform: tight } },
      { op: "addClip", trackId: "v2", clip: { id: "s", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 3, timelineIn: 12, transform: zoomed } },
    ] as never);
    // b is the same wide framing as a, so a→b→c changes the picture once; d plays only under the screen.
    expect(briefPictures(tl, media, canvas)).toEqual([]);
  });

  it("says nothing of a stretch no frame falls in, as a sped-up shot leaves before the next one", () => {
    const at30 = { ...canvas, fps: 30 };
    /** 5 s at 4x end at 5.25 s, half a frame before frame 158. */
    const spedUp = (nextFrame: number) => applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "fast", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, speed: 4, timelineIn: 4 } },
      { op: "addClip", trackId: "v1", clip: { id: "next", kind: "media", mediaId: "camera", sourceIn: 5, sourceOut: 20, timelineIn: nextFrame / 30, transform: tight } },
    ] as never);
    const named = (tl: Timeline) => [briefPictures(tl, media, at30), newPictureWarnings(null, tl, media, at30).brief].map(list => list.filter(f => f.from > 5));
    expect(named(spedUp(158))).toEqual([[], []]);
    const flash = { from: 5.25, to: 5.3, seconds: 0.05, shows: [], before: ["fast"], after: ["next"] };
    expect(named(spedUp(159))).toEqual([[flash], [flash]]);

    // The same between two inserts, with the camera going on beneath them.
    const inserts = (nextFrame: number) => applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "camera", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "fast", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5, speed: 4, timelineIn: 4 } },
      { op: "addClip", trackId: "v2", clip: { id: "next", kind: "media", mediaId: "screen", sourceIn: 30, sourceOut: 34, timelineIn: nextFrame / 30 } },
    ] as never);
    expect(named(inserts(158))).toEqual([[], []]);
    expect(named(inserts(159))).toEqual(Array(2).fill([{ ...flash, shows: ["camera"] }]));
  });

  describe("where an insert ends just before a punch-in", () => {
    const photo = { id: "photo", kind: "image", width: 3840, height: 2160, hasAlpha: false } as MediaAsset, over = [...media, photo];
    /** The wide shot, a picture over it that ends at `end`, and the punch-in at `cut`. */
    const insert = (mediaId: string, end: number, cut: number) => applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Over", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: cut, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 20, sourceOut: 30, timelineIn: cut, transform: tight } },
      { op: "addClip", trackId: "v2", clip: { id: "over", kind: "media", mediaId, sourceIn: 0, sourceOut: 2, timelineIn: end - 2 } },
    ] as never);
    const ms = (t: number) => Math.round(t * 1000) / 1000;

    it("tells of one frame of the wide shot between them, at times kept to the millisecond", () => {
      for (const fps of [24, 25, 30, 60, 24000 / 1001, 30000 / 1001]) for (let n = Math.round(4 * fps); n < Math.round(4 * fps) + 12; n++) {
        const at = { ...canvas, fps }, told = (end: number, cut: number) => {
          const tl = insert("screen", end, cut);
          return [briefPictures(tl, media, at), newPictureWarnings(null, tl, media, at).brief].map(list => list.length);
        };
        expect(told(ms(n / fps), (n + 1) / fps), `frame ${n} at ${fps}`).toEqual([1, 1]);
        expect(told(ms(n / fps), ms((n + 1) / fps)), `frame ${n} at ${fps}, the cut to the millisecond too`).toEqual([1, 1]);
        expect(told((n + .5) / fps, (n + 1) / fps), `half of frame ${n} at ${fps}`).toEqual([0, 0]);
      }
    });

    it("says nothing in other words of a stretch no frame falls in", () => {
      const at30 = { ...canvas, fps: 30 };
      for (const mediaId of ["screen", "photo"]) for (const end of [4.968, 4.975, 4.98, 4.99]) {
        const tl = insert(mediaId, end, 5);
        expect([newPictureWarnings(null, tl, over, at30).brief, newGraphicEndsBeforeCut(null, tl, over, at30), newReturnFramings(null, tl, over, at30)], `${mediaId} to ${end}`)
          .toEqual([[], [], []]);
      }
    });
  });

  it("leaves a dissolve alone", () => {
    const tl = edit(86.19, [{ op: "updateClip", clipId: "punch", patch: { videoFadeIn: 0.3 } }]);
    expect(briefPictures(tl, media, canvas)).toEqual([]);
  });

  it("reports only a brief picture the edit makes, not one already in the video", () => {
    const before = edit(86.19);
    const after = applyOps(before, [{ op: "updateClip", clipId: "punch", patch: { opacity: 1 } }] as never);
    expect(newBriefPictures(before, after, media, canvas)).toEqual([]);
    expect(newBriefPictures(edit(86.32), before, media, canvas)).toHaveLength(1);
  });

  it("catches a 1-frame hold-keyframe framing flash right after a cut, including across a source jump with the same initial framing", () => {
    const insetCam = { x: 0.35, y: 0.32, scale: 0.3, rotation: 0, cropLeft: 0.15, cropRight: 0.12, cropTop: 0, cropBottom: 0.15 };
    const tl = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Camera", clips: [] } },
      // 0..45.8791: full-screen camera covering v1.
      { op: "addClip", trackId: "v1", clip: { id: "s0", kind: "media", mediaId: "screen", sourceIn: 100, sourceOut: 145.8791, timelineIn: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "c0", kind: "media", mediaId: "camera", sourceIn: 100, sourceOut: 145.8791, timelineIn: 0 } },
      // 45.8791..60: inset reveals v1, which holds the old framing for 0.0009 s (1 frame) before snapping via ease:"hold".
      { op: "addClip", trackId: "v1", clip: { id: "s1", kind: "media", mediaId: "screen", sourceIn: 228, sourceOut: 242.1209, timelineIn: 45.8791,
        transform: { x: 0.08, y: 0.1, scale: 1.2, rotation: 0, cropLeft: 0.27, cropRight: 0.31, cropTop: 0.2, cropBottom: 0.37 },
        keyframes: [
          { time: -45.8791, transform: { x: 0.08, y: 0.1, scale: 1.2 }, ease: "hold" },
          { time: 0.0009, transform: { x: -0.03, y: -0.05, scale: 1.1 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "c1", kind: "media", mediaId: "camera", sourceIn: 228, sourceOut: 242.1209, timelineIn: 45.8791, transform: insetCam } },
      // 60..70: source jump (242 -> 350) that starts with the SAME framing as s1's end for 0.0001 s before snapping via ease:"hold".
      { op: "addClip", trackId: "v1", clip: { id: "s2", kind: "media", mediaId: "screen", sourceIn: 350, sourceOut: 360, timelineIn: 60,
        transform: { x: -0.03, y: -0.05, scale: 1.1, rotation: 0, cropLeft: 0.27, cropRight: 0.31, cropTop: 0.2, cropBottom: 0.37 },
        keyframes: [
          { time: -3, transform: { x: -0.03, y: -0.05, scale: 1.1 }, ease: "hold" },
          { time: 0.0001, transform: { x: 0, y: 0.25, scale: 1.5 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "c2", kind: "media", mediaId: "camera", sourceIn: 350, sourceOut: 360, timelineIn: 60, transform: insetCam } },
      // 70..80: legitimate mid-clip hold cut 5 s in (must NOT be flagged), and hidden hold flash under full-screen camera at 80..90 (must NOT be flagged).
      { op: "addClip", trackId: "v1", clip: { id: "s3", kind: "media", mediaId: "screen", sourceIn: 400, sourceOut: 410, timelineIn: 70,
        transform: { x: 0, y: 0.25, scale: 1.5, rotation: 0, cropLeft: 0.27, cropRight: 0.31, cropTop: 0.2, cropBottom: 0.37 },
        keyframes: [
          { time: 0, transform: { x: 0, y: 0.25, scale: 1.5 }, ease: "hold" },
          { time: 5, transform: { x: 0, y: -0.25, scale: 1.5 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "c3", kind: "media", mediaId: "camera", sourceIn: 400, sourceOut: 410, timelineIn: 70, transform: insetCam } },
      { op: "addClip", trackId: "v1", clip: { id: "s4", kind: "media", mediaId: "screen", sourceIn: 500, sourceOut: 510, timelineIn: 80,
        transform: { x: 0, y: -0.25, scale: 1.5, rotation: 0, cropLeft: 0.27, cropRight: 0.31, cropTop: 0.2, cropBottom: 0.37 },
        keyframes: [
          { time: -5, transform: { x: 0, y: -0.25, scale: 1.5 }, ease: "hold" },
          { time: 0.002, transform: { x: 0, y: 0.2, scale: 1.3 }, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "c4", kind: "media", mediaId: "camera", sourceIn: 500, sourceOut: 510, timelineIn: 80 } },
    ] as never);

    expect(briefPictures(tl, media, canvas)).toEqual([
      { from: 45.879, to: 45.88, seconds: 0.001, shows: ["c1", "s1"], before: ["c0"], after: ["c1", "s1"] },
      { from: 60, to: 60, seconds: 0.001, shows: ["c2", "s2"], before: ["c1", "s1"], after: ["c2", "s2"] },
    ]);
  });

  it("catches a brief picture at the very start or end of the edit, and skips steady or faded ends", () => {
    const openingAndClosing = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "open", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 0.4, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "mid", kind: "media", mediaId: "camera", sourceIn: 0.4, sourceOut: 9.6, timelineIn: 0.4, transform: tight } },
      { op: "addClip", trackId: "v1", clip: { id: "tail", kind: "media", mediaId: "camera", sourceIn: 9.6, sourceOut: 10, timelineIn: 9.6 } },
    ] as never);
    expect(briefPictures(openingAndClosing, media, canvas)).toEqual([
      { from: 0, to: 0.4, seconds: 0.4, shows: ["open"], before: [], after: ["mid"] },
      { from: 9.6, to: 10, seconds: 0.4, shows: ["tail"], before: ["mid"], after: [] },
    ]);

    // Holding >= 1 s at both ends is clean.
    const steady = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "open", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 1.2, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "mid", kind: "media", mediaId: "camera", sourceIn: 1.2, sourceOut: 8.8, timelineIn: 1.2, transform: tight } },
      { op: "addClip", trackId: "v1", clip: { id: "tail", kind: "media", mediaId: "camera", sourceIn: 8.8, sourceOut: 10, timelineIn: 8.8 } },
    ] as never);
    expect(briefPictures(steady, media, canvas)).toEqual([]);

    // Fading in at 0 or fading out at the end is left alone.
    const faded = applyOps(openingAndClosing, [
      { op: "updateClip", clipId: "open", patch: { videoFadeIn: 0.3 } },
      { op: "updateClip", clipId: "tail", patch: { videoFadeOut: 0.3 } },
    ] as never);
    expect(briefPictures(faded, media, canvas)).toEqual([]);
  });
});

describe("moves before a picture switch", () => {
  function switchAt(at: number, extra: object[] = []) {
    return applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Demo", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "host", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 25, timelineIn: 0,
        keyframes: [{ time: 4.25, transform: tight, ease: "easeInOut" }, { time: 5, transform: { scale: 1, x: 0, y: 0 } }] } },
      { op: "addClip", trackId: "v2", clip: { id: "demo", kind: "media", mediaId: "screen", sourceIn: 10, sourceOut: 15, timelineIn: at } },
      ...extra,
    ] as never);
  }
  const moves = (t: Timeline, before: Timeline | null = null) => newPictureWarnings(before, t, media, canvas).moves;
  const patch = (clipId: string, patch: object) => ({ op: "updateClip", clipId, patch });

  it("reports a touching or nearby switch only on the save that creates or retimes it, without snapping", () => {
    const touching = switchAt(5.0002), nearby = switchAt(5.35), held = switchAt(6);
    expect(moves(touching)).toEqual([{ clip: "host", moveFrom: 4.25, moveTo: 5, switchAt: 5, gap: 0, nextClip: "demo" }]);
    expect(moves(nearby, touching)).toMatchObject([{ gap: 0.35 }]);
    expect(moves(nearby, nearby)).toEqual([]);
    expect(moves(switchAt(5, [patch("host", { videoFadeOut: 1 })]))).toHaveLength(1);
    expect(moves(held, nearby)).toEqual([]);
    expect(newBriefPictures(held, touching, media, canvas)).toEqual([]);
    expect(flashesOntoCuts(held, touching, media, canvas, () => true)).toEqual({ ops: [], met: [] });
  });

  it("ignores a hidden move, a dissolve, a steady shot and a move that goes directly into the inset", () => {
    expect(moves(switchAt(5, [patch("demo", { videoFadeIn: 0.3 })]))).toEqual([]);
    expect(moves(switchAt(5, [patch("host", { keyframes: [] })]))).toEqual([]);
    expect(moves(switchAt(5, [patch("host", { keyframes: [
      { time: 4.25, transform: tight }, { time: 5, transform: { x: 0.3, y: 0.3, scale: 0.25 } },
    ] })]))).toEqual([]);
    expect(moves(switchAt(5.4, [
      { op: "addClip", trackId: "v2", clip: { id: "cover", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 3.1, timelineIn: 2 } },
    ]))).toEqual([]);
  });
});

describe("briefPictures with the cuts in a recording", () => {
  /** A cut at `at` source seconds changing the cells centred in `box` ([left, top, right, bottom] of the source). */
  const cutAt = (at: number, box = [0.22, 0.06, 0.86, 1]): RecordingCut => {
    const { cols, rows } = CUT_GRID, bits = new Uint8Array(cols * rows / 8);
    for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
      const cx = (x + 0.5) / cols, cy = (y + 0.5) / rows;
      if (cx >= box[0]! && cx <= box[2]! && cy >= box[1]! && cy <= box[3]!) bits[(y * cols + x) >> 3]! |= 1 << ((y * cols + x) & 7);
    }
    return { at, share: 0.3, cells: Buffer.from(bits).toString("base64") };
  };
  const reply = { x: -0.06, y: -0.588, scale: 3.745, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  /** His edit at 1:19 (2026-11-18): the wide camera, and over it 2.5 s of the screen that switched to another window and back. */
  const insert = (sourceIn = 323.82, sourceOut = 326.3) => applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v_screen", kind: "video", name: "Screen", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 308.36, sourceOut: 314.53, timelineIn: 77.978 } },
    { op: "addClip", trackId: "v_screen", clip: { id: "wang_reply", kind: "media", mediaId: "screen", sourceIn, sourceOut, timelineIn: 79.613, transform: reply } },
  ] as never);
  const cuts = new Map([["screen", [cutAt(325.1), cutAt(325.967), cutAt(326.667)]]]);

  it("names the other window and the reply's return, each on screen for under a second", () => {
    expect(briefPictures(insert(), media, canvas)).toEqual([]);
    expect(briefPictures(insert(), media, canvas, undefined, cuts)).toEqual([
      { from: 80.893, to: 81.76, seconds: 0.867, shows: ["wang_reply"], before: ["wang_reply"], after: ["wang_reply"],
        recordingCuts: [{ at: 80.893, clip: "wang_reply", source: 325.1, changed: 100 }, { at: 81.76, clip: "wang_reply", source: 325.967, changed: 100 }] },
      { from: 81.76, to: 82.093, seconds: 0.333, shows: ["wang_reply"], before: ["wang_reply"], after: ["wide"],
        recordingCuts: [{ at: 81.76, clip: "wang_reply", source: 325.967, changed: 100 }] },
    ]);
  });

  it("says nothing of an insert that ends on the recording's cut", () => {
    expect(briefPictures(insert(323.82, 325.1), media, canvas, undefined, cuts)).toEqual([]);
  });

  it("leaves out a cut in a part of the recording the frame doesn't show", () => {
    const corner = new Map([["screen", [cutAt(325.1, [0, 0, 0.3, 0.3]), cutAt(325.967, [0, 0, 0.3, 0.3])]]]);
    expect(briefPictures(insert(), media, canvas, undefined, corner)).toEqual([]);
    expect(cutShareOf(cutAt(1, [0, 0, 0.5, 1]), [0.25, 0, 0.75, 1])).toBe(0.5);
  });

  it("reads a mirrored recording's cut in the part that plays", () => {
    // Zoomed in on its left third, and mirrored, so its right third plays.
    const mirrored = applyOps(insert(), [{ op: "updateClip", clipId: "wang_reply", patch: { transform: { ...reply, x: 1, y: 0, scale: 3, flipX: true } } }] as never);
    const brief = (box: number[]) => briefPictures(mirrored, media, canvas, undefined, new Map([["screen", [cutAt(325.967, box)]]])).map(p => p.from);
    expect(brief([0.67, 0, 1, 1])).toEqual([81.76]);
    expect(brief([0, 0, 0.33, 1])).toEqual([]);
  });

  it("reports a brief picture at a recording's cut once, also when its cuts were read after it was laid", () => {
    expect(newBriefPictures(insert(), insert(), media, canvas, cuts)).toEqual([]);
    expect(newBriefPictures(null, insert(), media, canvas, cuts)).toHaveLength(2);
    expect(newBriefPictures(insert(), insert(), media, canvas, cuts, new Set(["screen"]))).toHaveLength(2);
  });
});

describe("flashesOntoCuts", () => {
  const all = () => true;
  /** Wide camera, then a punch-in at 86.32; a silent screen insert over the wide shot from `start` to `end`. */
  const over = (start: number, end: number, volume = 0) => applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v_demo", kind: "video", name: "Screen", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 308.35, sourceOut: 314.52, timelineIn: 80.15 } },
    { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 332.44, sourceOut: 339.25, timelineIn: 86.32, transform: tight } },
    { op: "addClip", trackId: "v_demo", clip: { id: "insert", kind: "media", mediaId: "screen", sourceIn: 100, sourceOut: 100 + end - start, timelineIn: start, volume,
      transform: zoomed, keyframes: [{ time: 0, transform: zoomed }, { time: 1, transform: { ...zoomed, scale: 3 } }] } },
  ] as never);
  const plain = applyOps(emptyTimeline("p"), [
    { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 308.35, sourceOut: 314.52, timelineIn: 80.15 } },
    { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 332.44, sourceOut: 339.25, timelineIn: 86.32, transform: tight } },
  ] as never);

  it("ends an insert that stops two frames short of the camera's cut on that cut", () => {
    // Zzz at 0:55 (2026-11-17): the screen ended at 55.222 and the camera cut to the next take at 55.289.
    const after = over(83.05, 86.25);
    const { ops, met } = flashesOntoCuts(plain, after, media, canvas, all);
    expect(met).toEqual([{ from: 86.25, to: 86.32, seconds: 0.07, clips: ["insert"] }]);
    expect(ops).toHaveLength(1);
    const fixed = applyOps(after, ops);
    expect(fixed.tracks.find(t => t.id === "v_demo")!.clips[0]).toMatchObject({ timelineIn: 83.05 });
    expect(fixed.tracks.find(t => t.id === "v_demo")!.clips[0]!.sourceOut).toBeCloseTo(103.27, 6);
    expect(briefPictures(fixed, media, canvas)).toEqual([]);
  });

  it("ends an insert that stops part of a frame short of the camera's cut on that cut too, though no frame shows it", () => {
    const after = over(83.05, 86.305), at30 = { ...canvas, fps: 30 };
    expect(briefPictures(after, media, at30)).toEqual([]);
    const { ops, met } = flashesOntoCuts(plain, after, media, at30, all);
    expect(met).toEqual([{ from: 86.305, to: 86.32, seconds: 0.015, clips: ["insert"] }]);
    expect(clipEnd(applyOps(after, ops).tracks.find(t => t.id === "v_demo")!.clips[0]!)).toBeCloseTo(86.32, 6);
  });

  it("starts an insert that begins two frames after the cut on that cut, keeping its moves where they were", () => {
    const after = over(86.38, 89);
    const { ops, met } = flashesOntoCuts(plain, after, media, canvas, all);
    expect(met).toEqual([{ from: 86.32, to: 86.38, seconds: 0.06, clips: ["insert"] }]);
    const insert = applyOps(after, ops).tracks.find(t => t.id === "v_demo")!.clips[0]!;
    expect(insert.timelineIn).toBeCloseTo(86.32, 6);
    expect(insert.sourceIn).toBeCloseTo(99.94, 6);
    expect(insert.kind === "media" && insert.keyframes!.map(k => k.time)).toEqual([expect.closeTo(0.06, 6), expect.closeTo(1.06, 6)]);
  });

  it("moves only the edge of an insert that is held still, plays backwards or changes speed, not what the rest of it shows", () => {
    // A page held from the moment it opened, laid two frames after the cut, went onto the cut holding what was there before it opened.
    const insertOf = (tl: Timeline) => tl.tracks.find(t => t.id === "v_demo")!.clips[0] as MediaClip;
    const ramp = [{ time: 0, speed: 1, ease: "linear" as const }, { time: 1, speed: 3, ease: "linear" as const }];
    for (const how of [{ freezeFrame: true }, { reverse: true }, { speedKeyframes: ramp }]) {
      for (const [start, end, side] of [[86.38, 89, "start"], [83.05, 86.25, "end"]] as const) {
        const said = `${Object.keys(how)[0]}, moved at its ${side}`;
        const plays = { ...insertOf(over(start, end)), ...how };
        const after = applyOps(over(start, end), [{ op: "updateClip", clipId: "insert", patch: { ...how, ...("speedKeyframes" in how && { sourceOut: sourceAt(plays, end) }) } }] as never);
        const { ops, met } = flashesOntoCuts(plain, after, media, canvas, all);
        expect(met, said).toHaveLength(1);
        const was = insertOf(after), now = insertOf(applyOps(after, ops));
        expect([now.timelineIn, clipEnd(now)], said).toEqual([expect.closeTo(side === "start" ? 86.32 : start, 6), expect.closeTo(side === "end" ? 86.32 : end, 6)]);
        for (const t of [start + 0.01, start + 0.8, start + 2, end - 0.01]) expect(sourceAt(now, t), `${said}, at ${t} s`).toBeCloseTo(sourceAt(was, t), 6);
      }
    }
  });

  it("doesn't run a reversed insert back into another window of its recording to reach the cut", () => {
    // It opens on its last source second, 102.62, and the recording switched to another window at 102.65.
    const cuts = new Map([["screen", [{ at: 102.65, share: 1, cells: Buffer.alloc(CUT_GRID.cols * CUT_GRID.rows / 8, 0xff).toString("base64") }]]]);
    const after = applyOps(over(86.38, 89), [{ op: "updateClip", clipId: "insert", patch: { reverse: true } }] as never);
    expect(flashesOntoCuts(plain, after, media, canvas, all, cuts).met).toEqual([]);
    expect(flashesOntoCuts(plain, after, media, canvas, all).met).toHaveLength(1);
    // It reaches the cut where what it opens on, the right half of the recording, stayed the same there. It ends on all of it.
    const leftHalf = Buffer.from(Array.from({ length: CUT_GRID.cols * CUT_GRID.rows / 8 }, (_, i) => i % 8 < 4 ? 0xff : 0));
    const switched = new Map([["screen", [{ at: 102.65, share: 0.5, cells: leftHalf.toString("base64") }]]]);
    const opens = applyOps(after, [{ op: "updateClip", clipId: "insert", patch: { keyframes: [{ time: 0, transform: { x: -0.5, y: 0, scale: 2 } }, { time: 1, transform: { x: 0, y: 0, scale: 1 } }] } }] as never);
    expect(flashesOntoCuts(plain, opens, media, canvas, all, switched).met).toHaveLength(1);
  });

  it("slows a graphic drawn two frames too short so it ends on the cut, and leaves one that would slow visibly", () => {
    // Crypto2 at 2:25 (2026-12-03): the graphic ended at 145.70 and the camera cut to the next take at 145.779.
    const drawn = (seconds: number) => media.map(m => m.id === "screen" ? { ...m, duration: 100 + seconds } : m) as MediaAsset[];
    const after = over(83.05, 86.25);
    const { ops, met } = flashesOntoCuts(plain, after, drawn(3.2), canvas, all);
    expect(met).toEqual([{ from: 86.25, to: 86.32, seconds: 0.07, clips: ["insert"] }]);
    const insert = applyOps(after, ops).tracks.find(t => t.id === "v_demo")!.clips[0] as MediaClip;
    expect(insert).toMatchObject({ timelineIn: 83.05, sourceIn: 100 });
    expect(insert.sourceOut).toBeCloseTo(103.2, 6);
    expect(clipEnd(insert)).toBeCloseTo(86.32, 6);
    expect(flashesOntoCuts(plain, over(85.75, 86.25), drawn(0.5), canvas, all).met).toEqual([]);
  });

  it("leaves a longer brief picture, an audible insert, one already in the video and a clip it can't name to the run", () => {
    expect(flashesOntoCuts(plain, over(83.05, 86.19), media, canvas, all).met).toEqual([]);
    expect(flashesOntoCuts(plain, over(83.05, 86.25, 1), media, canvas, all).met).toEqual([]);
    expect(flashesOntoCuts(over(83.05, 86.25), over(83.05, 86.25), media, canvas, all).met).toEqual([]);
    expect(flashesOntoCuts(plain, over(83.05, 86.25), media, canvas, id => id !== "insert").met).toEqual([]);
  });

  it("snaps a corner camera inset that starts or lingers a frame past a screen capture over continuous camera", () => {
    const continuous = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 30, timelineIn: 0 } },
    ] as never);
    const pip = { x: 0.35, y: 0.35, scale: 0.25, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    const withInset = (insetStart: number, insetEnd: number) => applyOps(continuous, [
      { op: "addTrack", track: { id: "v_screen", kind: "video", name: "Screen", clips: [] } },
      { op: "addTrack", track: { id: "v_inset", kind: "video", name: "Camera inset", clips: [] } },
      { op: "addClip", trackId: "v_screen", clip: { id: "scr", kind: "media", mediaId: "screen", sourceIn: 10, sourceOut: 20, timelineIn: 5, volume: 0 } },
      { op: "addClip", trackId: "v_inset", clip: { id: "inset", kind: "media", mediaId: "camera", sourceIn: insetStart, sourceOut: insetEnd, timelineIn: insetStart, volume: 0, transform: pip } },
    ] as never);

    // Camera inset lingers 1 frame (~0.033 s) past screen capture end (15.0) onto the returning full-screen camera.
    const late = withInset(5, 15.033);
    const lateFix = flashesOntoCuts(continuous, late, media, canvas, all);
    expect(lateFix.met).toEqual([{ from: 15, to: 15.033, seconds: 0.033, clips: ["inset"] }]);
    const lateFixed = applyOps(late, lateFix.ops);
    const lateInset = lateFixed.tracks.find(t => t.id === "v_inset")!.clips[0] as MediaClip;
    expect(clipEnd(lateInset)).toBeCloseTo(15, 6);
    expect(briefPictures(lateFixed, media, canvas)).toEqual([]);

    // Camera inset starts 1 frame early before screen capture start (5.0).
    const early = withInset(4.967, 15);
    const earlyFix = flashesOntoCuts(continuous, early, media, canvas, all);
    expect(earlyFix.met).toEqual([{ from: 4.967, to: 5, seconds: 0.033, clips: ["inset"] }]);
    const earlyFixed = applyOps(early, earlyFix.ops);
    const earlyInset = earlyFixed.tracks.find(t => t.id === "v_inset")!.clips[0] as MediaClip;
    expect(earlyInset.timelineIn).toBeCloseTo(5, 6);
    expect(briefPictures(earlyFixed, media, canvas)).toEqual([]);
  });
});


describe("edgesOntoRecordingCuts", () => {
  const all = () => true;
  const cutAt = (at: number): RecordingCut => ({ at, share: 1, cells: Buffer.alloc(CUT_GRID.cols * CUT_GRID.rows / 8, 0xff).toString("base64") });
  const reply = { x: -0.06, y: -0.588, scale: 3.745, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  const base = applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v_screen", kind: "video", name: "Screen", clips: [] } },
    { op: "addTrack", track: { id: "v_inset", kind: "video", name: "Inset", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 300, sourceOut: 340, timelineIn: 70 } },
  ] as never);
  /** A silent screen insert with the camera inset beside it over the same time, from `start` to `end` of the timeline. */
  const laid = (start: number, end: number, sourceIn: number, volume = 0) => applyOps(base, [
    { op: "addClip", trackId: "v_screen", clip: { id: "screen", kind: "media", mediaId: "screen", sourceIn, sourceOut: sourceIn + end - start, timelineIn: start, volume, transform: reply,
      keyframes: [{ time: 0, transform: reply }, { time: 2, transform: { ...reply, scale: 3 } }] } },
    { op: "addClip", trackId: "v_inset", clip: { id: "inset", kind: "media", mediaId: "camera", sourceIn: 310, sourceOut: 310 + end - start, timelineIn: start, volume: 0,
      transform: { x: 0.35, y: 0.35, scale: 0.25, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } } },
  ] as never);

  it("ends the insert at 1:20 where the recording first switched, taking out the other window and the reply's return", () => {
    // 2.48 s of the recording from 323.82, which switched to another window at 325.1 and back at 325.967 (2026-11-18).
    const cuts = new Map([["screen", [cutAt(325.1), cutAt(325.967), cutAt(326.667)]]]);
    const after = laid(79.613, 82.093, 323.82);
    const { ops, met } = edgesOntoRecordingCuts(base, after, media, canvas, cuts, all);
    expect(met).toEqual([{ from: 82.093, to: 80.893, seconds: 1.2, clips: ["screen", "inset"], source: 325.1 }]);
    const fixed = applyOps(after, ops);
    for (const id of ["screen", "inset"]) {
      const clip = fixed.tracks.flatMap(t => t.clips).find(c => c.id === id)!;
      expect(clip.timelineIn).toBeCloseTo(79.613, 6);
      expect(clip.timelineIn + clip.sourceOut - clip.sourceIn).toBeCloseTo(80.893, 6);
    }
    expect(briefPictures(fixed, media, canvas, undefined, cuts)).toEqual([]);
  });

  it("starts an insert that opens on a menu half a second before the game on the game, keeping its moves where they were", () => {
    const cuts = new Map([["screen", [cutAt(448.729)]]]);
    const after = laid(94.161, 99.73, 448.282);
    const { ops, met } = edgesOntoRecordingCuts(base, after, media, canvas, cuts, all);
    expect(met).toEqual([{ from: 94.161, to: 94.608, seconds: 0.447, clips: ["screen", "inset"], source: 448.729 }]);
    const screen = applyOps(after, ops).tracks.find(t => t.id === "v_screen")!.clips[0]!;
    expect(screen.timelineIn).toBeCloseTo(94.608, 3);
    expect(screen.sourceIn).toBeCloseTo(448.729, 3);
    expect(screen.kind === "media" && screen.keyframes!.map(k => k.time)).toEqual([expect.closeTo(-0.447, 3), expect.closeTo(1.553, 3)]);
  });

  it("leaves a switch and back in the middle of an insert, one that would leave the insert brief, an audible insert and one it can't name", () => {
    expect(edgesOntoRecordingCuts(base, laid(70, 76, 100), media, canvas, new Map([["screen", [cutAt(102), cutAt(102.5)]]]), all).met).toEqual([]);
    expect(edgesOntoRecordingCuts(base, laid(70, 71.5, 100), media, canvas, new Map([["screen", [cutAt(100.8)]]]), all).met).toEqual([]);
    // A game whose view swings round twice in an insert's last 1.8 s, with 0.5 s before: the insert would lose most of itself.
    expect(edgesOntoRecordingCuts(base, laid(70, 72.3, 100), media, canvas, new Map([["screen", [cutAt(100.5), cutAt(101.3)]]]), all).met).toEqual([]);
    const late = new Map([["screen", [cutAt(105.5)]]]);
    expect(edgesOntoRecordingCuts(base, laid(70, 76, 100), media, canvas, late, all).met).toHaveLength(1);
    expect(edgesOntoRecordingCuts(base, laid(70, 76, 100, 1), media, canvas, late, all).met).toEqual([]);
    expect(edgesOntoRecordingCuts(base, laid(70, 76, 100), media, canvas, late, id => id !== "inset").met).toEqual([]);
    expect(edgesOntoRecordingCuts(laid(70, 76, 100), laid(70, 76, 100), media, canvas, late, all).met).toEqual([]);
  });

  it("leaves an edge where moving it would uncover a jump in the camera", () => {
    // Two takes at one framing meet at 10 s, and the insert's recording switches a moment from its edge. Moved onto the
    // switch, the insert no longer hid the jump: the camera jumped, held for three frames and was gone.
    const place = (start: number, end: number, switches: number[], over: { take2?: object; insert?: object; clips?: object[] } = {}) => {
      const cuts = new Map([["screen", [50, ...switches.map(at => 100 + at - start)].map(cutAt)]]);
      const camera = applyOps(emptyTimeline("p"), [
        { op: "addTrack", track: { id: "v_screen", kind: "video", name: "Screen", clips: [] } },
        { op: "addClip", trackId: "v1", clip: { id: "take1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
        { op: "addClip", trackId: "v1", clip: { id: "take2", kind: "media", mediaId: "camera", sourceIn: 30, sourceOut: 50, timelineIn: 10, ...over.take2 } },
      ] as never);
      const insert = { id: "insert", kind: "media", mediaId: "screen", sourceIn: 100, sourceOut: 100 + end - start, timelineIn: start, volume: 0, ...over.insert };
      const after = applyOps(camera, [insert, ...over.clips ?? []].map(clip => ({ op: "addClip", trackId: "v_screen", clip })) as never);
      const { ops, met } = edgesOntoRecordingCuts(camera, after, media, canvas, cuts, all);
      return { met, left: briefPictures(applyOps(after, ops), media, canvas, undefined, cuts) };
    };
    for (const [start, end, switchAt] of [[9.9, 15, 10.1], [10, 15, 10.2], [5, 10.1, 9.9], [5, 10, 9.8]] as const) {
      const { met, left } = place(start, end, [switchAt]);
      expect(met, `an insert over ${start}-${end} s that switches at ${switchAt} s`).toEqual([]);
      // The run is told of the picture instead.
      expect(left.map(b => b.recordingCuts?.map(c => c.at))).toEqual([[switchAt]]);
    }
    // A few frames come off the recording instead, and the insert still hides the jump.
    expect(place(10, 15, [10.07]).met).toEqual([{ from: 10, to: 10, seconds: 0.07, clips: ["insert"], source: 100.07 }]);

    // A second or more from where the edge lands, the jump is a cut like any other, and the pictures go as at 1:20.
    expect(place(5, 10, [8.8, 9.67]).met).toMatchObject([{ from: 10, to: 8.8 }]);
    expect(place(9.9, 20, [10.8, 11.7]).met).toMatchObject([{ from: 9.9, to: 11.7 }]);
    expect(place(5.1, 10, [9, 9.5]).met).toMatchObject([{ from: 10, to: 9 }]);
    expect(place(10, 15, [10.5, 10.9]).met).toEqual([]);

    // It moves as before where the camera plays on, or dissolves into another framing, also one timeline_framing wrote as a
    // crop, which lies on the video as the whole picture does; where the jump showed beside the insert all along; and with
    // an earlier window of the recording that meets it.
    expect(place(9.9, 15, [10.1], { take2: { sourceIn: 10, sourceOut: 30 } }).met).toMatchObject([{ from: 9.9, to: 10.1 }]);
    const cropped = { scale: 1.003, cropLeft: 0.2, cropTop: 0.1, cropRight: 0.2, cropBottom: 0.3 };
    for (const [framing, transform] of Object.entries({ tight, cropped })) {
      expect(place(9.9, 15, [10.1], { take2: { transform, transitionIn: { type: "dissolve", duration: 0.4 } } }).met, framing).toMatchObject([{ from: 9.9, to: 10.1 }]);
      expect(place(9.9, 20, [10.8, 11.7], { take2: { transform } }).met, framing).toMatchObject([{ from: 9.9, to: 11.7 }]);
    }
    expect(place(9.9, 15, [10.1], { insert: { transform: { x: 0.25, y: 0, scale: 0.5 } } }).met).toMatchObject([{ from: 9.9, to: 10.1 }]);
    const earlier = { id: "earlier", kind: "media", mediaId: "screen", sourceIn: 20, sourceOut: 23, timelineIn: 9, volume: 0 };
    expect(place(12, 15, [12.2], { clips: [earlier] }).met).toMatchObject([{ from: 12, to: 12.2, clips: ["earlier", "insert"] }]);
  });

  it("snaps sourceOut onto the exact source cut timestamp without rounding up across the next scene frame", () => {
    // 23.976 fps B-roll with frame 320 at 13.346667 s (which r3 rounds UP to 13.347 s).
    // Trimming to the rounded 13.347 would leak frame 320; snapping must land on exactAt (13.346667).
    const rate = 24000 / 1001;
    const exactCut = Number((320 / rate).toFixed(6)); // 13.346667
    const brollMedia = [
      ...media,
      { id: "broll", kind: "video", width: 1920, height: 1080, fps: rate, duration: 14.014, hasAlpha: false } as MediaAsset,
    ];
    const cuts = new Map<string, RecordingCut[]>([
      ["broll", [{ at: 13.347, exactAt: exactCut, share: 0.9, cells: Buffer.alloc(CUT_GRID.cols * CUT_GRID.rows / 8, 0xff).toString("base64") }]],
    ]);
    const after = applyOps(base, [
      { op: "addClip", trackId: "v_screen", clip: { id: "broll_clip", kind: "media", mediaId: "broll", sourceIn: 0, sourceOut: 14, timelineIn: 75, volume: 0 } },
    ] as never);
    const { ops, met } = edgesOntoRecordingCuts(base, after, brollMedia, canvas, cuts, all);
    expect(met).toHaveLength(1);
    const fixed = applyOps(after, ops).tracks.find(t => t.id === "v_screen")!.clips[0] as MediaClip;
    expect(fixed.sourceOut).toBeLessThanOrEqual(exactCut + 1e-9);
    expect(Math.ceil(fixed.sourceOut * rate - 1e-7)).toBe(320);
    // And a clip manually left at rounded 13.347 (0.333 ms past exactCut) is still flagged by briefPictures.
    const leaked = applyOps(base, [
      { op: "addClip", trackId: "v_screen", clip: { id: "broll_clip", kind: "media", mediaId: "broll", sourceIn: 0, sourceOut: 13.347, timelineIn: 75, volume: 0 } },
    ] as never);
    expect(briefPictures(leaked, brollMedia, canvas, undefined, cuts)).toHaveLength(1);
    expect(briefPictures(applyOps(after, ops), brollMedia, canvas, undefined, cuts)).toEqual([]);
  });
});

describe("briefPictures across full-screen graphics and fades over A-roll", () => {
  const gfxMedia = [
    { id: "camera", kind: "video", width: 1920, height: 1080, hasAlpha: false },
    { id: "g1", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/g1/index.html", fullFrame: true } },
    { id: "g2", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/g2/index.html", fullFrame: true } },
    { id: "g3", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/g3/index.html", fullFrame: true } },
    { id: "g4", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/g4/index.html", fullFrame: true } },
    { id: "css1", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/css1/index.html", fullFrame: true, fadesOut: true } },
    { id: "css2", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/css2/index.html", fullFrame: true, fadesIn: true } },
    { id: "lt1", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/lt1/index.html" } },
    { id: "lt2", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/lt2/index.html" } },
  ] as MediaAsset[];
  const hd = { width: 1920, height: 1080 };

  const overAroll = (ops: object[]): Timeline => applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "aroll", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 30, timelineIn: 0 } },
    ...ops,
  ] as never);

  it("flags fading out of one full-screen graphic, flashing A-roll briefly, and fading into another", () => {
    const shortGap = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 10.4, videoFadeIn: 0.3 } },
    ]);
    const found = briefPictures(shortGap, gfxMedia, hd);
    expect(found).toEqual([
      { from: 10, to: 10.4, seconds: 0.4, shows: ["aroll"], before: ["gfx1"], after: ["gfx2"], throughFade: true },
    ]);
    expect(briefPicturesNext(found)).toContain(BRIEF_FADE_NEXT);
    expect(briefPicturesNext([{ from: 1, to: 1.2, seconds: 0.2, shows: ["aroll"], before: ["a"], after: ["b"] }])).toBe(BRIEF_PICTURES_NEXT);

    // Still flagged at 1.2 s of bare A-roll between two fading full-screen graphics, and cleared once A-roll holds for 1.6 s.
    const oneTwo = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 11.2, videoFadeIn: 0.3 } },
    ]);
    expect(briefPictures(oneTwo, gfxMedia, hd)).toEqual([
      { from: 10, to: 11.2, seconds: 1.2, shows: ["aroll"], before: ["gfx1"], after: ["gfx2"], throughFade: true },
    ]);
    const deliberate = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 11.6, videoFadeIn: 0.3 } },
    ]);
    expect(briefPictures(deliberate, gfxMedia, hd)).toEqual([]);
  });

  it("flags back-to-back touching full-screen graphics that fade out/in through A-roll, via clip fades or CSS alpha fades", () => {
    const clipFadeDip = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 10, videoFadeIn: 0.3 } },
    ]);
    expect(briefPictures(clipFadeDip, gfxMedia, hd)).toEqual([
      { from: 10, to: 10, seconds: 0, shows: ["aroll"], before: ["gfx1"], after: ["gfx2"], throughFade: true },
    ]);

    const cssFadeDip = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "css1", sourceIn: 0, sourceOut: 5, timelineIn: 5 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "css2", sourceIn: 0, sourceOut: 5, timelineIn: 10 } },
    ]);
    expect(briefPictures(cssFadeDip, gfxMedia, hd)).toEqual([
      { from: 10, to: 10, seconds: 0, shows: ["aroll"], before: ["gfx1"], after: ["gfx2"], throughFade: true },
    ]);

    // Trimming past the CSS fade-out/fade-in edges produces a clean straight cut between graphics.
    const trimmed = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "css1", sourceIn: 0, sourceOut: 4, timelineIn: 6 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "css2", sourceIn: 1, sourceOut: 5, timelineIn: 10 } },
    ]);
    expect(briefPictures(trimmed, gfxMedia, hd)).toEqual([]);
  });

  it("allows direct cuts or transitions between full-screen graphics and ignores transparent overlays on A-cam", () => {
    const straightCut = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 10 } },
    ]);
    expect(briefPictures(straightCut, gfxMedia, hd)).toEqual([]);

    const directDissolve = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 10, transitionIn: { type: "dissolve", duration: 0.4 } } },
    ]);
    expect(briefPictures(directDissolve, gfxMedia, hd)).toEqual([]);

    // Transparent lower thirds keep A-roll visible the whole time, so fading between them is not an A-roll flash.
    const overlays = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "l1", kind: "media", mediaId: "lt1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "l2", kind: "media", mediaId: "lt2", sourceIn: 0, sourceOut: 5, timelineIn: 10.3, videoFadeIn: 0.3 } },
    ]);
    expect(briefPictures(overlays, gfxMedia, hd)).toEqual([]);
  });

  const cards = [
    ...gfxMedia,
    { id: "chart", kind: "graphic", duration: 5, hasAlpha: true, graphic: { source: "chart.html", fadesOut: true } },
    { id: "report", kind: "graphic", duration: 5, hasAlpha: true, graphic: { source: "report.html" } },
    { id: "card", kind: "graphic", duration: 5, hasAlpha: true, graphic: { source: "card.html", opaqueShare: 0.21 } },
    { id: "panel", kind: "graphic", duration: 5, hasAlpha: true, graphic: { source: "panel.html", opaqueShare: 0.5, fadesIn: true } },
    { id: "badge", kind: "graphic", duration: 5, hasAlpha: true, graphic: { source: "badge.html", opaqueShare: 0.04, fadesOut: true } },
  ] as MediaAsset[];
  const insert = (id: string, mediaId: string, timelineIn: number, extra = {}, trackId = "v2") => ({
    op: "addClip", trackId, clip: { id, kind: "media", mediaId, sourceIn: 0, sourceOut: 5, timelineIn, ...extra },
  });

  it("reports a floating chart's rendered exit into a half-screen graphic saved later, even as the camera eases back", () => {
    const before = overAroll([
      { op: "updateClip", clipId: "aroll", patch: { keyframes: [
        { time: 9.3, transform: { scale: 1.2, x: 0.1 } }, { time: 10, transform: { scale: 1, x: 0 } },
      ] } },
      insert("first", "chart", 5),
    ]);
    const after = applyOps(before, [insert("second", "report", 10)] as never);
    const dip = { from: 10, to: 10, seconds: 0, before: ["first"], after: ["second"], shows: ["aroll"], throughFade: true as const };
    expect(newPictureWarnings(before, after, cards, hd).brief).toEqual([dip]);
    expect(briefPictures(after, cards, hd)).toEqual([dip]);
    expect(newBriefPictures(after, after, cards, hd)).toEqual([]);
    expect(flashesOntoCuts(before, after, cards, hd, () => true).ops).toEqual([]);
    expect(graphicEndsBeforeCut(after, cards, hd, [dip] as const)).toEqual([]);
  });

  it("checks short gaps between partial graphics on different tracks, including one-sided entrances and timeline fades", () => {
    const pair = (a: string, b: string, gap: number, out = {}, into = {}) => overAroll([
      { op: "addTrack", track: { id: "v3", kind: "video", name: "Panel", clips: [] } },
      insert("a", a, 5, out), insert("b", b, 10 + gap, into, "v3"),
    ]);
    for (const tl of [pair("card", "panel", 1), pair("chart", "report", 1), pair("card", "g1", 1, { videoFadeOut: 0.2 }),
      pair("g1", "card", 1, {}, { videoFadeIn: 0.2 })]) {
      expect(briefPictures(tl, cards, hd)).toEqual([
        { from: 10, to: 11, seconds: 1, before: ["a"], after: ["b"], shows: ["aroll"], throughFade: true },
      ]);
    }
    expect(briefPictures(pair("chart", "panel", 1.6), cards, hd)).toEqual([]);
    expect(briefPictures(pair("chart", "panel", -0.4), cards, hd)).toEqual([]);
    expect(briefPictures(pair("card", "panel", 0, {}, { sourceIn: 1 }), cards, hd)).toEqual([]);
    expect(briefPictures(pair("chart", "report", 0, { sourceOut: 4, timelineIn: 6 }), cards, hd)).toEqual([]);
    expect(briefPictures(pair("chart", "report", 0, { freezeFrame: true }), cards, hd)).toEqual([]);
    expect(briefPictures(pair("chart", "report", 0, { reverse: true }), cards, hd)).toEqual([]);
    expect(briefPictures(pair("panel", "report", 0, { reverse: true }), cards, hd)).toHaveLength(1);
    expect(briefPictures(pair("badge", "panel", 0), cards, hd)).toEqual([]);
    expect(briefPictures(pair("chart", "panel", 0, {}, { enabled: false }), cards, hd)).toEqual([]);
  });

  it("compares the graphics at the switch even if another layer came and went, or a requested dissolve has no handles", () => {
    const pair = [
      insert("a", "chart", 5),
      insert("b", "panel", 10, { transitionIn: { type: "dissolve", duration: 0.4 } }),
    ];
    const layers = [
      { op: "addTrack", track: { id: "v3", kind: "video", name: "Extra", clips: [] } },
      insert("short", "card", 6, { sourceOut: 2 }, "v3"),
    ];
    for (const ops of [pair, [...layers, ...pair]]) {
      expect(briefPictures(overAroll(ops), cards, hd)).toEqual([
        { from: 10, to: 10, seconds: 0, before: ["a"], after: ["b"], shows: ["aroll"], throughFade: true },
      ]);
    }
  });

  it("leaves clean graphic switches, continuous source splits and covered joins alone", () => {
    const pair = [insert("a", "chart", 5), insert("b", "report", 10)];
    const cover = [
      { op: "addTrack", track: { id: "top", kind: "video", name: "Cover", clips: [] } },
      insert("cover", "g2", 8, {}, "top"),
    ];
    for (const ops of [
      [insert("a", "card", 5), insert("b", "report", 10)],
      [insert("a", "chart", 5, { sourceOut: 4 }), insert("b", "panel", 9, { sourceIn: 1, transitionIn: { type: "dissolve", duration: 0.3 } })],
      [insert("a", "chart", 5, { sourceOut: 3 }), insert("b", "chart", 8, { sourceIn: 3 })],
      [...pair, ...cover],
    ]) expect(briefPictures(overAroll(ops), cards, hd)).toEqual([]);
  });

  it("catches fading graphics across separate tracks and across a camera framing cut inside the brief A-roll gap", () => {
    const tl = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Gfx 1", clips: [] } },
      { op: "addTrack", track: { id: "v3", kind: "video", name: "Gfx 2", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.4, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 10.4, sourceOut: 30, timelineIn: 10.4, transform: tight } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v3", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 5, timelineIn: 10.9, videoFadeIn: 0.3 } },
    ] as never);
    expect(briefPictures(tl, gfxMedia, hd)).toEqual([
      { from: 10, to: 10.9, seconds: 0.9, shows: ["wide", "punch"], before: ["gfx1"], after: ["gfx2"], throughFade: true },
    ]);
  });

  it("does not auto-snap throughFade dips in flashesOntoCuts and reports each new touching fade dip separately", () => {
    const base = overAroll([
      { op: "addClip", trackId: "v2", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 4, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 1, sourceOut: 5, timelineIn: 9, videoFadeIn: 0.3 } },
    ]);
    const withSecond = applyOps(base, [
      { op: "addClip", trackId: "v2", clip: { id: "gfx3", kind: "media", mediaId: "g3", sourceIn: 0, sourceOut: 4, timelineIn: 16, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "gfx4", kind: "media", mediaId: "g4", sourceIn: 1, sourceOut: 5, timelineIn: 20, videoFadeIn: 0.3 } },
    ] as never);
    expect(flashesOntoCuts(overAroll([]), base, gfxMedia, hd, () => true).met).toEqual([]);
    expect(newBriefPictures(base, withSecond, gfxMedia, hd)).toEqual([
      { from: 20, to: 20, seconds: 0, shows: ["aroll"], before: ["gfx3"], after: ["gfx4"], throughFade: true },
    ]);
  });
});

describe("a full-screen page a hair after the cut it was laid for", () => {
  it("goes onto the cut, so no frame of the recording beneath it shows first", () => {
    // 5:55 of an edit (2026-12-16): he goes to the corner on the cut at 355.2881, and the page he reads came at 355.29.
    const FPS = 30_000 / 1001, hd = { width: 1920, height: 1080, fps: FPS }, cut = 10_648 / FPS - 0.00014;
    const assets = [
      { id: "camera", kind: "video", width: 1920, height: 1080, hasAudio: true },
      { id: "screen", kind: "video", width: 1920, height: 1080 },
      { id: "page", kind: "graphic", duration: 17.717691, width: 1920, height: 1080, hasAlpha: false, graphic: { source: "page.html", fullFrame: true } },
    ] as MediaAsset[];
    const small = { x: 0.345, y: 0.332, scale: 0.293, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    const media = (id: string, mediaId: string, timelineIn: number, to: number, sourceIn: number, extra = {}) => ({ op: "addClip", trackId: { screen: "v1", page: "pages", camera: "cam" }[mediaId]!,
      clip: { id, kind: "media", mediaId, volume: 0, timelineIn, sourceIn, sourceOut: sourceIn + to - timelineIn, ...extra } });
    const before = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "pages", kind: "video", name: "Pages", clips: [] } }, { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
      media("s1", "screen", 346, cut, 1001), media("s2", "screen", cut, 373, 1040), media("c1", "camera", 346, cut, 1002), media("c2", "camera", cut, 373, 1041, { transform: small }),
    ] as never);
    for (const late of [0.0012, 0.0019, 0.0026, 0.0049]) {
      const after = applyOps(before, [media("page", "page", cut + late, 373, 0)] as never), { ops, met } = flashesOntoCuts(before, after, assets, hd, () => true);
      expect(met.map(m => m.clips), `${late}`).toEqual([["page"]]);
      const saved = applyOps(after, ops), page = saved.tracks.find(t => t.id === "pages")!.clips[0]!;
      expect([page.timelineIn, clipEnd(page)].map(t => Math.round(t * 1e6))).toEqual([cut, 373].map(t => Math.round(t * 1e6)));
      expect(newBriefPictures(before, saved, assets, hd)).toEqual([]);
    }
  });
});

describe("a card a few frames off the camera's cut", () => {
  const FPS = 30_000 / 1001, hd = { width: 1920, height: 1080, fps: FPS }, all = () => true;
  const cut = 2159 / FPS;
  const assets = [
    { id: "camera", kind: "video", width: 1920, height: 1080, hasAudio: true },
    { id: "maths", kind: "graphic", duration: 7.5, width: 1920, height: 1080, hasAlpha: true, graphic: { source: "maths.html", opaqueShare: 0.3 } },
    { id: "fades", kind: "graphic", duration: 7.5, width: 1920, height: 1080, hasAlpha: true, graphic: { source: "fades.html", opaqueShare: 0.3, fadesIn: true, fadesOut: true } },
    { id: "badge", kind: "graphic", duration: 7.5, width: 1920, height: 1080, hasAlpha: true, graphic: { source: "badge.html", opaqueShare: 0.04 } },
    { id: "leaves", kind: "graphic", duration: 7.5, width: 1920, height: 1080, hasAlpha: true, graphic: { source: "leaves.html", opaqueShare: 0.3, fadesIn: true, fadesOut: true, holds: [{ start: 0.8, end: 6.8 }] } },
  ] as MediaAsset[];
  /** 1:12 of an edit (2026-12-15): him pushed in beside a card, then the next take at full frame. */
  const camera = applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "cards", kind: "video", name: "Cards", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "beside", kind: "media", mediaId: "camera", volume: 0, sourceIn: 228.586, sourceOut: 228.586 + cut - 65, timelineIn: 65, transform: tight } },
    { op: "addClip", trackId: "v1", clip: { id: "next", kind: "media", mediaId: "camera", volume: 0, sourceIn: 238.763, sourceOut: 248.763, timelineIn: cut } },
  ] as never);
  const card = (from: number, to: number, mediaId = "maths", extra: object[] = [], sourceIn = 0) => applyOps(camera, [
    { op: "addClip", trackId: "cards", clip: { id: "card", kind: "media", mediaId, volume: 0, sourceIn, sourceOut: sourceIn + to - from, timelineIn: from } }, ...extra] as never);

  it("takes a card given in hundredths of a second off the first frame of the next take", () => {
    const after = card(66, 72.04);
    expect(briefPictures(after, assets, hd)).toEqual([{ from: 72.039, to: 72.04, seconds: 0.001,
      shows: ["card", "next"], before: ["card", "beside"], after: ["next"], card: "card" }]);
    const { ops, met } = flashesOntoCuts(camera, after, assets, hd, all);
    expect(met).toEqual([{ from: 72.039, to: 72.04, seconds: 0.001, clips: ["card"] }]);
    const saved = applyOps(after, ops);
    expect(clipEnd(saved.tracks.find(t => t.id === "cards")!.clips[0]!)).toBeCloseTo(cut, 6);
    expect(briefPictures(saved, assets, hd)).toEqual([]);
  });

  it("does the same for one that comes or goes up to three frames either side, and with the card that takes over from it", () => {
    for (const [from, to] of [[cut + 2 / FPS, 78], [cut - 2 / FPS, 78], [66, cut - 2 / FPS], [66, cut + 3 / FPS]] as const) {
      const after = card(from, to), { ops, met } = flashesOntoCuts(camera, after, assets, hd, all);
      expect(met, `${from} to ${to}`).toHaveLength(1);
      expect(briefPictures(applyOps(after, ops), assets, hd), `${from} to ${to}`).toEqual([]);
    }
    const handover = card(66, 72.04, "maths", [{ op: "addClip", trackId: "cards", clip: { id: "second", kind: "media", mediaId: "maths", volume: 0, sourceIn: 0.2, sourceOut: 5, timelineIn: 72.04 } }]);
    const { ops, met } = flashesOntoCuts(camera, handover, assets, hd, all);
    expect(met).toEqual([{ from: 72.039, to: 72.04, seconds: 0.001, clips: ["card", "second"] }]);
    const [first, second] = applyOps(handover, ops).tracks.find(t => t.id === "cards")!.clips;
    expect([clipEnd(first!), second!.timelineIn].map(t => Math.round(t * 1e6))).toEqual([cut, cut].map(t => Math.round(t * 1e6)));
  });

  it("leaves one that fades by itself, a small badge, one a beat off, one on the cut's own frame and one no frame falls past", () => {
    // Laid to its last frame, a card that fades out has gone by its edge.
    for (const after of [card(66, 72.04, "fades", [], 7.5 - 6.04), card(66, 72.04, "badge"), card(66, cut + 0.2), card(66, cut), card(66, cut + 0.0002), card(cut - 0.004, 78)]) {
      expect(flashesOntoCuts(camera, after, assets, hd, all).ops).toEqual([]);
      expect(newBriefPictures(camera, after, assets, hd)).toEqual([]);
    }
  });

  it("leaves one trimmed a couple of frames short of its own fade, and still catches one trimmed while it shows", () => {
    // Its last 0.7 s take it off the picture: 0.07 s short of the end it has gone, half way through it hasn't.
    expect(newBriefPictures(camera, card(66, 72.04, "leaves", [], 7.43 - 6.04), assets, hd)).toEqual([]);
    expect(newBriefPictures(camera, card(cut - 2 / FPS, 78, "leaves", [], 0.1), assets, hd)).toEqual([]);
    expect(newBriefPictures(camera, card(66, 72.04, "leaves", [], 7.15 - 6.04), assets, hd)).toHaveLength(1);
    expect(newBriefPictures(camera, card(cut - 2 / FPS, 78, "leaves", [], 0.4), assets, hd)).toHaveLength(1);
  });

  it("leaves one where the recording only plays on across a split, one hidden under a full picture, and one that was there before", () => {
    const split = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "cards", kind: "video", name: "Cards", clips: [] } },
      { op: "addTrack", track: { id: "top", kind: "video", name: "Top", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "one", kind: "media", mediaId: "camera", volume: 0, sourceIn: 0, sourceOut: cut, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "two", kind: "media", mediaId: "camera", volume: 0, sourceIn: cut, sourceOut: cut + 10, timelineIn: cut } },
    ] as never);
    const over = applyOps(split, [{ op: "addClip", trackId: "cards", clip: { id: "card", kind: "media", mediaId: "maths", volume: 0, sourceIn: 0, sourceOut: 6.04, timelineIn: 66 } }] as never);
    expect(newBriefPictures(split, over, assets, hd)).toEqual([]);
    const covered = applyOps(card(66, 72.04), [
      { op: "addTrack", track: { id: "top", kind: "video", name: "Top", clips: [] } },
      { op: "addClip", trackId: "top", clip: { id: "full", kind: "media", mediaId: "camera", volume: 0, sourceIn: 0, sourceOut: 8, timelineIn: 70 } }] as never);
    expect(briefPictures(covered, assets, hd)).toEqual([]);
    expect(flashesOntoCuts(card(66, 72.04), card(66, 72.04), assets, hd, all).ops).toEqual([]);
  });

  it("leaves one it can't name to the run", () => {
    const after = card(66, 72.04);
    expect(flashesOntoCuts(camera, after, assets, hd, id => id !== "card").ops).toEqual([]);
    expect(newPictureWarnings(camera, after, assets, hd).brief).toHaveLength(1);
  });
});

describe("graphicEndsBeforeCut", () => {
  const hd = { width: 1920, height: 1080 };
  const gfxMedia = [
    { id: "camera", kind: "video", width: 1920, height: 1080, hasAlpha: false },
    { id: "screen", kind: "video", width: 1920, height: 1080, hasAlpha: false },
    { id: "broll", kind: "video", width: 1920, height: 1080, hasAlpha: false },
    { id: "lt", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/lt/index.html" } },
    { id: "lt_fade", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: true, graphic: { source: "graphics/lt_fade/index.html", fadesOut: true } },
    { id: "card", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: false, graphic: { source: "graphics/card/index.html", fullFrame: true } },
    { id: "card_fade", kind: "graphic", width: 1920, height: 1080, duration: 5, hasAlpha: false, graphic: { source: "graphics/card_fade/index.html", fullFrame: true, fadesOut: true } },
    { id: "wipe", kind: "graphic", width: 1920, height: 1080, duration: 0.8, hasAlpha: true, graphic: { source: "graphics/wipe/index.html", fadesOut: true } },
    { id: "badge", kind: "image", width: 400, height: 400, hasAlpha: false },
  ] as MediaAsset[];

  /** Two A-cam clips with a same-framing jump cut at t = 10 (source jumps 10 -> 18). */
  const withJumpCut = (ops: object[], secondTransform?: object): Timeline => applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "cam1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
    { op: "addClip", trackId: "v1", clip: { id: "cam2", kind: "media", mediaId: "camera", sourceIn: 18, sourceOut: 28, timelineIn: 10, ...(secondTransform && { transform: secondTransform }) } },
    ...ops,
  ] as never);

  it("flags a transparent overlay or full-screen graphic that fades out right at or before a same-framing jump cut", () => {
    const clipFadeAtCut = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ]);
    expect(graphicEndsBeforeCut(clipFadeAtCut, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
    ]);

    const bakedFadeBeforeCut = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 5, timelineIn: 4.6 } },
    ]);
    expect(graphicEndsBeforeCut(bakedFadeBeforeCut, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt_fade", graphicEnd: 9.6, cutAt: 10, gap: 0.4, fade: "graphic" },
    ]);

    const bothFades = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "card_fade", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.25 } },
    ]);
    expect(graphicEndsBeforeCut(bothFades, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "card_fade", graphicEnd: 10, cutAt: 10, gap: 0, fade: "both", videoFadeOut: 0.25 },
    ]);

    // Trimmed a tenth of a second short of its 0.7 s fade, it has still faded by the cut.
    const nearlyWhole = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 4.9, timelineIn: 5.1 } },
    ]);
    const held = gfxMedia.map(m => m.id === "lt_fade" ? { ...m, graphic: { ...m.graphic!, holds: [{ start: 0.7, end: 4.3 }] } } : m);
    expect(graphicEndsBeforeCut(nearlyWhole, held, hd)).toEqual([
      { clip: "g1", mediaId: "lt_fade", graphicEnd: 10, cutAt: 10, gap: 0, fade: "graphic" },
    ]);

    // Trimming past a baked-in fade-out so the clip survives to the cut clears the finding.
    const trimmedClean = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 4.5, timelineIn: 5.5 } },
    ]);
    expect(graphicEndsBeforeCut(trimmedClean, gfxMedia, hd)).toEqual([]);
    expect(GRAPHIC_ENDS_BEFORE_CUT_NEXT).toContain("graphicEnd and cutAt");
  });

  it("sees the cut beside a panel zoomed inside its half of a split screen, and none where a reversed shot is only split", () => {
    const panel = [
      { op: "addTrack", track: { id: "v_panel", kind: "video", name: "Panel", clips: [] } },
      { op: "addTrack", track: { id: "v_top", kind: "video", name: "Titles", clips: [] } },
      { op: "addClip", trackId: "v_panel", clip: {
        id: "panel", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 20, timelineIn: 0, volume: 0,
        transform: { ...tight, x: 0, y: 0, scale: 2 }, mask: { shape: "rect", x: 0.3, y: 0.5, width: 0.6, height: 1 },
      } },
      { op: "addClip", trackId: "v_top", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ];
    expect(graphicEndsBeforeCut(withJumpCut(panel), gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
    ]);

    const reversed = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam1", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 20, timelineIn: 0, reverse: true } },
      { op: "addClip", trackId: "v1", clip: { id: "cam2", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 10, reverse: true } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ] as never);
    expect(graphicEndsBeforeCut(reversed, gfxMedia, hd)).toEqual([]);
  });

  it("flags a non-fading graphic that drops off early before a jump cut, and clears once extended onto the cut", () => {
    const earlyDrop = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 4.6, timelineIn: 5 } },
    ]);
    expect(graphicEndsBeforeCut(earlyDrop, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 9.6, cutAt: 10, gap: 0.4 },
    ]);

    const survivesToCut = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5 } },
    ]);
    expect(graphicEndsBeforeCut(survivesToCut, gfxMedia, hd)).toEqual([]);
  });

  it("doesn't ask to extend a graphic past a clean layout switch to a later cut in the screen recording", () => {
    const held = withJumpCut([
      { op: "addTrack", track: { id: "cards", kind: "video", name: "Cards", clips: [] } },
      { op: "addClip", trackId: "cards", clip: { id: "article", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 4.9998, timelineIn: 5 } },
      { op: "addClip", trackId: "v2", clip: { id: "page", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 0.9, timelineIn: 10 } },
      { op: "addClip", trackId: "v2", clip: { id: "more", kind: "media", mediaId: "screen", sourceIn: 3, sourceOut: 8, timelineIn: 10.9 } },
    ]);
    expect(graphicEndsBeforeCut(held, gfxMedia, hd)).toEqual([]);
  });

  it("flags fading graphics before punch-in cuts, hold-keyframe cuts, and hard cuts to full-screen opaque B-roll, while ignoring small insets", () => {
    // 1. Framing/punch-in cut on continuous source.
    const punchCut = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 20, timelineIn: 10, transform: tight } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ] as never);
    expect(graphicEndsBeforeCut(punchCut, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
    ]);

    // 2. Instantaneous ease:"hold" framing step on underlying clip.
    const holdStep = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0,
        keyframes: [
          { time: 0, transform: { scale: 1, x: 0, y: 0 }, ease: "hold" },
          { time: 10, transform: tight, ease: "hold" },
        ] } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ] as never);
    expect(graphicEndsBeforeCut(holdStep, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
    ]);

    // 3. Hard cut to full-screen opaque B-roll on same track over continuous camera.
    const toBroll = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Overlay", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "b1", kind: "media", mediaId: "broll", sourceIn: 0, sourceOut: 5, timelineIn: 10 } },
    ] as never);
    expect(graphicEndsBeforeCut(toBroll, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
    ]);

    // 4. Small opaque corner badge arriving mid-shot is NOT a full-screen shot cut.
    const toSmallBadge = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Overlay", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v2", clip: { id: "b1", kind: "media", mediaId: "badge", sourceIn: 0, sourceOut: 5, timelineIn: 10,
        transform: { x: 0.35, y: -0.35, scale: 0.2, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } } },
    ] as never);
    expect(graphicEndsBeforeCut(toSmallBadge, gfxMedia, hd)).toEqual([]);
  });

  it("ignores mid-shot fades far from cuts, outro fades at timeline end, transition stings straddling cuts, hidden cuts, seamless splits, and briefPictures duplicates", () => {
    // 1. Mid-shot fade ending > 1 s before cut (cut at 10, graphic ends at 8.5).
    const midShot = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 4, timelineIn: 4.5, videoFadeOut: 0.3 } },
    ]);
    expect(graphicEndsBeforeCut(midShot, gfxMedia, hd)).toEqual([]);

    // 2. Outro graphic fading out at end of timeline (t = 20).
    const outro = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 15, videoFadeOut: 0.5 } },
    ]);
    expect(graphicEndsBeforeCut(outro, gfxMedia, hd)).toEqual([]);

    // 3. Short transition wipe straddling the cut at t = 10 (9.6..10.4).
    const sting = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "w1", kind: "media", mediaId: "wipe", sourceIn: 0, sourceOut: 0.8, timelineIn: 9.6 } },
    ]);
    expect(graphicEndsBeforeCut(sting, gfxMedia, hd)).toEqual([]);

    // 4. Jump cut on v1 hidden under continuous full-screen screen recording on v2.
    const hiddenCut = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", clips: [] } },
      { op: "addTrack", track: { id: "v3", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "cam2", kind: "media", mediaId: "camera", sourceIn: 18, sourceOut: 28, timelineIn: 10 } },
      { op: "addClip", trackId: "v2", clip: { id: "scr", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
      { op: "addClip", trackId: "v3", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ] as never);
    expect(graphicEndsBeforeCut(hiddenCut, gfxMedia, hd)).toEqual([]);

    // 5. Seamless split on v1 (continuous source 0..10 and 10..20, same framing) is NOT a cut.
    const seamlessSplit = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "cam2", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 20, timelineIn: 10 } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ] as never);
    expect(graphicEndsBeforeCut(seamlessSplit, gfxMedia, hd)).toEqual([]);

    // 6. Deduplicates against briefPictures (non-fading full-screen graphic ending 0.4 s before a punch-in).
    const fullBeforePunch = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 4.6, timelineIn: 5 } },
    ], tight);
    const brief = briefPictures(fullBeforePunch, gfxMedia, hd);
    expect(brief).toHaveLength(1);
    expect(graphicEndsBeforeCut(fullBeforePunch, gfxMedia, hd, brief)).toEqual([]);
  });

  it("reports only newly introduced or changed graphic-before-cut issues via newGraphicEndsBeforeCut", () => {
    const clean = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5 } },
    ]);
    const fading = withJumpCut([
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ]);
    expect(newGraphicEndsBeforeCut(clean, fading, gfxMedia, hd)).toHaveLength(1);
    // Unchanged on a subsequent unrelated save.
    expect(newGraphicEndsBeforeCut(fading, fading, gfxMedia, hd)).toEqual([]);

    // Adding a jump cut later beneath an existing fading graphic surfaces the new issue.
    const noCut = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3 } },
    ] as never);
    expect(newGraphicEndsBeforeCut(noCut, fading, gfxMedia, hd)).toEqual([
      { clip: "g1", mediaId: "lt", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
    ]);
  });

  it("allows smooth overlay exits during a camera transition back to full screen even with a jump cut at the end, and flags frozen overlays via graphicHoldsDuringReturn", () => {
    const shifted = { x: -0.2207, y: 0.275, scale: 1.6177, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    const full = { x: 0, y: 0, scale: 1.003, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    // Mirrors a 1/3 side-rail layout returning smoothly to full screen across 9.25..10.00 s with a jump cut at 9.96 s.
    const withReturn = (overlayOps: object[]) => applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      {
        op: "addClip",
        trackId: "v1",
        clip: {
          id: "cam1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 9.96, timelineIn: 0,
          transform: shifted,
          keyframes: [
            { time: 9.25, transform: { x: -0.2207, y: 0.275, scale: 1.6177 }, ease: [0.3, 0, 0.2, 1] },
            { time: 10, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
          ],
        },
      },
      {
        op: "addClip",
        trackId: "v1",
        clip: {
          id: "cam2", kind: "media", mediaId: "camera", sourceIn: 14, sourceOut: 24, timelineIn: 9.96,
          transform: shifted,
          keyframes: [
            { time: -0.71, transform: { x: -0.2207, y: 0.275, scale: 1.6177 }, ease: [0.3, 0, 0.2, 1] },
            { time: 0.04, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
          ],
        },
      },
      ...overlayOps,
    ] as never);

    // 1. Frozen overlay (no exit fade) during smooth return to full screen: flagged by graphicHoldsDuringReturn, not graphicEndsBeforeCut.
    const frozen = withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "cirg", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 4.96, timelineIn: 5 } },
    ]);
    expect(graphicEndsBeforeCut(frozen, gfxMedia, hd)).toEqual([]);
    expect(graphicHoldsDuringReturn(frozen, gfxMedia, hd)).toEqual([{
      clip: "cirg", mediaId: "lt", graphicEnd: 9.96, moveFrom: 9.25, moveTo: 10, underClip: "cam1", underMediaId: "camera",
    }]);
    expect(GRAPHIC_HOLDS_DURING_RETURN_NEXT).toContain("moveFrom and moveTo");

    // 2. Smoothly fading overlay (baked fadesOut: true) during the exact same camera return + jump cut: clean on both checks.
    const smoothBaked = withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "cirg", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 4.96, timelineIn: 5 } },
    ]);
    expect(graphicEndsBeforeCut(smoothBaked, gfxMedia, hd)).toEqual([]);
    expect(graphicHoldsDuringReturn(smoothBaked, gfxMedia, hd)).toEqual([]);

    // 3. Trimming a fading overlay early cuts off its baked exit and is flagged again.
    const trimmedPastFade = withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "cirg", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 4.5, timelineIn: 5.46 } },
    ]);
    expect(graphicHoldsDuringReturn(trimmedPastFade, gfxMedia, hd)).toEqual([{
      clip: "cirg", mediaId: "lt_fade", graphicEnd: 9.96, moveFrom: 9.25, moveTo: 10, underClip: "cam1", underMediaId: "camera",
    }]);

    // A pass drew each card a tenth of a second longer than it played it, and all eleven were read as staying up (2026-12-16).
    // Its last 0.7 s take this one off the picture, so 0.1 s short of its end it has gone, and 0.3 s short it hasn't.
    // One that moves all along isn't taken to be leaving since its last still stretch.
    const media = (stillUntil: number) => gfxMedia.map(m => m.id === "lt_fade" ? { ...m, graphic: { ...m.graphic!, holds: [{ start: 0.7, end: stillUntil }] } } : m);
    const short = (by: number) => withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "cirg", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 5 - by, timelineIn: 4.96 + by } },
    ]);
    expect(graphicHoldsDuringReturn(short(0.1), media(4.3), hd)).toEqual([]);
    expect(graphicHoldsDuringReturn(short(0.3), media(4.3), hd)).toHaveLength(1);
    expect(graphicHoldsDuringReturn(short(0.3), media(1), hd)).toHaveLength(1);

    // 4. Full-screen opaque graphic hides the camera completely and is not flagged by graphicHoldsDuringReturn.
    const fullCard = withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "c1", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 4.96, timelineIn: 5 } },
    ]);
    expect(graphicHoldsDuringReturn(fullCard, gfxMedia, hd)).toEqual([]);

    // A round picture shows the camera around it, so its exit is judged like any other overlay's.
    const roundCard = withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "c1", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 4.96, timelineIn: 5, mask: { shape: "circle", radius: 0.3 } } },
    ]);
    expect(graphicHoldsDuringReturn(roundCard, gfxMedia, hd).map(f => f.clip)).toEqual(["c1"]);

    // 5. Slow multi-second centered push-in (not a return-to-full-screen move) is not flagged.
    const slowPush = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", clips: [] } },
      {
        op: "addClip",
        trackId: "v1",
        clip: {
          id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0,
          transform: full,
          keyframes: [
            { time: 5, transform: { x: 0, y: 0, scale: 1.0 }, ease: "easeInOut" },
            { time: 10, transform: { x: 0, y: 0, scale: 1.08 }, ease: "linear" },
          ],
        },
      },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "lt", sourceIn: 0, sourceOut: 5, timelineIn: 5 } },
    ] as never);
    expect(graphicHoldsDuringReturn(slowPush, gfxMedia, hd)).toEqual([]);

    // 6. Overlay lingering ~0.8 s past the end of the camera return (staggered exit) is flagged even if it eventually fades out.
    const staggeredLinger = withReturn([
      { op: "addClip", trackId: "v2", clip: { id: "cirg", kind: "media", mediaId: "lt_fade", sourceIn: 0, sourceOut: 5, timelineIn: 5.8 } },
    ]);
    expect(graphicHoldsDuringReturn(staggeredLinger, gfxMedia, hd)).toEqual([{
      clip: "cirg", mediaId: "lt_fade", graphicEnd: 10.8, moveFrom: 9.25, moveTo: 10, underClip: "cam1", underMediaId: "camera",
    }]);

    // 7. newGraphicHoldsDuringReturn reports only newly introduced issues.
    expect(newGraphicHoldsDuringReturn(smoothBaked, frozen, gfxMedia, hd)).toHaveLength(1);
    expect(newGraphicHoldsDuringReturn(frozen, frozen, gfxMedia, hd)).toEqual([]);
  });
});

describe("general quick-scene-switch detection and flash closing", () => {
  const all = () => true;
  const fullCut = (at: number, exactAt = at): RecordingCut => ({
    at,
    exactAt,
    share: 1,
    cells: Buffer.alloc(CUT_GRID.cols * CUT_GRID.rows / 8, 0xff).toString("base64"),
  });
  const base = applyOps(emptyTimeline("p"), [
    { op: "addClip", trackId: "v1", clip: { id: "cam", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 40, timelineIn: 0 } },
  ] as never);

  it("reports a recording's change just inside a clip only when a frame of the video is drawn before it", () => {
    // A third of a frame of the old scene leads the insert in: at 30 fps, frames are drawn at 5.0 and 5.033.
    const cuts = new Map([["screen", [fullCut(10.0)]]]);
    const leadIn = (timelineIn: number) => briefPictures(applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "broll", kind: "media", mediaId: "screen", sourceIn: 9.99, sourceOut: 15, timelineIn, volume: 0 } },
    ] as never), media, { ...canvas, fps: 30 }, undefined, cuts).map(b => b.from);
    expect(leadIn(4.995)).toEqual([4.995]);
    expect(leadIn(5.005)).toEqual([]);
  });

  it("still detects and trims a hard recording scene cut inside a fading or transitioned overlay", () => {
    const cuts = new Map([["screen", [fullCut(10.0), fullCut(14.8)]]]);
    const after = applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: {
        id: "broll", kind: "media", mediaId: "screen", sourceIn: 9.8, sourceOut: 15.0, timelineIn: 5, volume: 0,
        videoFadeIn: 0.2, videoFadeOut: 0.2,
      } },
    ] as never);
    // Both the 0.2 s wrong-scene lead-in inside videoFadeIn and the 0.2 s wrong-scene tail inside videoFadeOut are detected.
    expect(briefPictures(after, media, canvas, undefined, cuts)).toHaveLength(2);
    const { ops, met } = edgesOntoRecordingCuts(base, after, media, canvas, cuts, all);
    expect(met).toHaveLength(2);
    const fixed = applyOps(after, ops);
    const clip = fixed.tracks.find(t => t.id === "v_broll")!.clips[0] as MediaClip;
    expect(clip.sourceIn).toBeCloseTo(10.0, 5);
    expect(clip.sourceOut).toBeCloseTo(14.8, 5);
    expect(briefPictures(fixed, media, canvas, undefined, cuts)).toEqual([]);
  });

  it("detects a brief shot cut from a multi-scene recording when recording cuts separate its scenes", () => {
    const cuts = new Map([["screen", [fullCut(12), fullCut(25)]]]);
    const tl = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "s1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "s2", kind: "media", mediaId: "screen", sourceIn: 15, sourceOut: 15.35, timelineIn: 5 } },
      { op: "addClip", trackId: "v1", clip: { id: "s3", kind: "media", mediaId: "screen", sourceIn: 30, sourceOut: 35, timelineIn: 5.35 } },
    ] as never);
    // Without scene cuts (static camera), same-media jump cuts stay ignored; with scene cuts between the source ranges, the 0.35 s shot is caught.
    expect(briefPictures(tl, media, canvas)).toEqual([]);
    expect(briefPictures(tl, media, canvas, undefined, cuts)).toEqual([
      { from: 5, to: 5.35, seconds: 0.35, shows: ["s2"], before: ["s1"], after: ["s3"] },
    ]);
  });

  it("detects and closes a brief flash of an opaque color clip", () => {
    const after = applyOps(base, [
      { op: "addTrack", track: { id: "v_card", kind: "video", name: "Cards", clips: [] } },
      { op: "addClip", trackId: "v_card", clip: { id: "flash_card", kind: "color", timelineIn: 10, timelineOut: 10.06, color: "#000000" } },
    ] as never);
    expect(briefPictures(after, media, canvas)).toEqual([
      { from: 10, to: 10.06, seconds: 0.06, shows: ["flash_card"], before: ["cam"], after: ["cam"] },
    ]);
    const { ops, met } = flashesOntoCuts(base, after, media, canvas, all);
    expect(met).toEqual([{ from: 10, to: 10.06, seconds: 0.06, clips: ["flash_card"], removed: true }]);
    expect(briefPictures(applyOps(after, ops), media, canvas)).toEqual([]);
  });

  describe("under a picture that doesn't hide everything beneath it", () => {
    const angles = [...media, { id: "second", kind: "video", width: 3840, height: 2160 }] as MediaAsset[];
    const zoom = { ...zoomed, x: 0, y: 0, scale: 2 };
    const leftHalf = { shape: "rect", x: 0.3, y: 0.5, width: 0.6, height: 1 }, rightHalf = { shape: "rect", x: 0.8, y: 0.5, width: 0.4, height: 1 };
    const panel = (id: string, look: object) => [
      { op: "addTrack", track: { id: `v_${id}`, kind: "video", name: id, clips: [] } },
      { op: "addClip", trackId: `v_${id}`, clip: { id, kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 10, timelineIn: 0, volume: 0, ...look } },
    ];
    /** The camera, half a second of another angle, and the camera again, with `ops` laid over them. */
    const flashUnder = (ops: object[]) => applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "cam1", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 5, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "angle", kind: "media", mediaId: "second", sourceIn: 5, sourceOut: 5.5, timelineIn: 5 } },
      { op: "addClip", trackId: "v1", clip: { id: "cam2", kind: "media", mediaId: "camera", sourceIn: 5.5, sourceOut: 10, timelineIn: 5.5 } },
      ...ops,
    ] as never);

    it.each([
      ["a panel zoomed inside its part of a split screen", { transform: zoom, mask: leftHalf }],
      ["a round panel", { transform: zoom, mask: { shape: "circle", radius: 0.3 } }],
      ["a panel whose part of the screen is set by keyframes", { transform: zoom, mask: { shape: "rect" }, keyframes: [{ time: 0, mask: { x: 0.3, y: 0.5, width: 0.6, height: 1 } }] }],
      ["a light leak blended over it", { blendMode: "screen" }],
    ])("names a flash beside or through %s", (_, look) => {
      expect(briefPictures(flashUnder(panel("top", look)), angles, canvas)).toEqual([
        { from: 5, to: 5.5, seconds: 0.5, shows: ["top", "angle"], before: ["top", "cam1"], after: ["top", "cam2"] },
      ]);
    });

    it("says nothing of what plays under two panels that fill the frame between them", () => {
      const split = flashUnder([...panel("left", { transform: zoom, mask: leftHalf }), ...panel("right", { transform: zoom, mask: rightHalf })]);
      expect(briefPictures(split, angles, canvas)).toEqual([]);
    });

    it("takes a stray flash off over two panels that fill the frame, and leaves it where only an empty background would show", () => {
      const stray = (ops: object[]) => applyOps(emptyTimeline("p"), [
        ...ops,
        { op: "addTrack", track: { id: "v_stray", kind: "video", name: "Stray", clips: [] } },
        { op: "addClip", trackId: "v_stray", clip: { id: "stray", kind: "media", mediaId: "second", sourceIn: 0, sourceOut: 0.06, timelineIn: 4, volume: 0 } },
      ] as never);
      const left = panel("left", { transform: zoom, mask: leftHalf }), right = panel("right", { transform: zoom, mask: rightHalf });
      expect(flashesOntoCuts(null, stray([...left, ...right]), angles, canvas, all).met).toEqual([
        { from: 4, to: 4.06, seconds: 0.06, clips: ["stray"], removed: true },
      ]);
      expect(flashesOntoCuts(null, stray(left), angles, canvas, all).met).toEqual([]);
    });
  });

  it("reads what a hold or a reversed shot shows, so the recording going on from there is one picture", () => {
    const cuts = new Map([["screen", [fullCut(4.4)]]]);
    // It plays to 4.0, holds that picture for three seconds and goes on from 4.0. Its own cut comes 0.4 s later.
    const held = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "a", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 4, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "hold", kind: "media", mediaId: "screen", sourceIn: 4, sourceOut: 7, timelineIn: 4, freezeFrame: true } },
      { op: "addClip", trackId: "v1", clip: { id: "b", kind: "media", mediaId: "screen", sourceIn: 4, sourceOut: 12, timelineIn: 7 } },
    ] as never);
    expect(briefPictures(held, media, canvas, undefined, cuts)).toEqual([]);
    // It runs back to 4.0 and forward again: past the cut, and past it once more a little over a second later.
    const boomerang = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "back", kind: "media", mediaId: "screen", sourceIn: 3.8, sourceOut: 9, timelineIn: 0, reverse: true } },
      { op: "addClip", trackId: "v1", clip: { id: "on", kind: "media", mediaId: "screen", sourceIn: 3.8, sourceOut: 9, timelineIn: 5.2 } },
    ] as never);
    expect(briefPictures(boomerang, media, canvas, undefined, cuts)).toEqual([]);
  });

  it("closes a brief camera flash between two upper-track overlays, including on a muted track", () => {
    const after = applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", muted: true, clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5, timelineIn: 5, volume: 1 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b2", kind: "media", mediaId: "screen", sourceIn: 10, sourceOut: 15, timelineIn: 10.07, volume: 1 } },
    ] as never);
    const { ops, met } = flashesOntoCuts(base, after, media, canvas, all);
    expect(met).toEqual([{ from: 10, to: 10.07, seconds: 0.07, clips: ["b1"] }]);
    const fixed = applyOps(after, ops);
    const b1 = fixed.tracks.find(t => t.id === "v_broll")!.clips[0] as MediaClip;
    expect(clipEnd(b1)).toBeCloseTo(10.07, 5);
    expect(briefPictures(fixed, media, canvas)).toEqual([]);
  });

  it("closes a brief overhang between two stacked upper-track full-screen overlays and removes a stray 2-frame sliver", () => {
    const stackedMedia = [
      ...media,
      { id: "card", kind: "graphic", width: 3840, height: 2160, duration: 5, hasAlpha: true, graphic: { source: "graphics/c/index.html", fullFrame: true } },
    ] as MediaAsset[];
    const stacked = applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addTrack", track: { id: "v_gfx", kind: "video", name: "Gfx", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5.06, timelineIn: 5, volume: 0 } },
      { op: "addClip", trackId: "v_gfx", clip: { id: "g1", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 5, timelineIn: 5, volume: 0 } },
    ] as never);
    const overFix = flashesOntoCuts(base, stacked, stackedMedia, canvas, all);
    expect(overFix.met).toEqual([{ from: 10, to: 10.06, seconds: 0.06, clips: ["b1"] }]);
    expect(briefPictures(applyOps(stacked, overFix.ops), stackedMedia, canvas)).toEqual([]);

    const sliver = applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "stray", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 0.06, timelineIn: 12, volume: 0 } },
    ] as never);
    const sliverFix = flashesOntoCuts(base, sliver, media, canvas, all);
    expect(sliverFix.met).toEqual([{ from: 12, to: 12.06, seconds: 0.06, clips: ["stray"], removed: true }]);
    expect(applyOps(sliver, sliverFix.ops).tracks.find(t => t.id === "v_broll")!.clips).toEqual([]);
  });

  it("never extends a clip across a recording cut when closing a flash, and anchors trim onto a touching cut", () => {
    const cuts = new Map([["screen", [fullCut(5.0)]]]);
    // 1. Extending b1 from 10.0 to 10.07 to meet b2 would cross the recording cut at source 5.0: stretch speed instead of extending sourceOut.
    const gapAtCut = applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5.0, timelineIn: 5, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b2", kind: "media", mediaId: "screen", sourceIn: 10, sourceOut: 15, timelineIn: 10.07, volume: 0 } },
    ] as never);
    const gapFix = flashesOntoCuts(base, gapAtCut, media, canvas, all, cuts);
    expect(gapFix.met).toHaveLength(1);
    const stretched = applyOps(gapAtCut, gapFix.ops).tracks.find(t => t.id === "v_broll")!.clips[0] as MediaClip;
    expect(stretched.sourceOut).toBeLessThanOrEqual(5.0 + 1e-6);
    expect(clipEnd(stretched)).toBeCloseTo(10.07, 5);
    expect(briefPictures(applyOps(gapAtCut, gapFix.ops), media, canvas, undefined, cuts)).toEqual([]);

    // 2. B-roll runs 0.05 s past a recording cut at 5.0 right against a camera punch-in at 10.05 (which can't move):
    // edgesOntoRecordingCuts trims sourceOut to 5.0 and keeps the clip ending flush at 10.05 with zero camera flash.
    const withPunch = applyOps(emptyTimeline("p"), [
      { op: "addClip", trackId: "v1", clip: { id: "wide", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10.05, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "punch", kind: "media", mediaId: "camera", sourceIn: 10.05, sourceOut: 25, timelineIn: 10.05, transform: tight } },
    ] as never);
    const leaked = applyOps(withPunch, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5.05, timelineIn: 5, volume: 0 } },
    ] as never);
    const recFix = edgesOntoRecordingCuts(withPunch, leaked, media, canvas, cuts, all);
    expect(recFix.met).toHaveLength(1);
    const anchored = applyOps(leaked, recFix.ops).tracks.find(t => t.id === "v_broll")!.clips[0] as MediaClip;
    expect(anchored.sourceOut).toBeCloseTo(5.0, 5);
    expect(clipEnd(anchored)).toBeCloseTo(10.05, 5);
    expect(briefPictures(applyOps(leaked, recFix.ops), media, canvas, undefined, cuts)).toEqual([]);

    // 3. Half a second of the wrong scene would need a visible slowdown to trim in place: it's left for the run instead.
    const longLeak = applyOps(withPunch, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b1", kind: "media", mediaId: "screen", sourceIn: 0.45, sourceOut: 5.5, timelineIn: 5, volume: 0 } },
    ] as never);
    expect(edgesOntoRecordingCuts(withPunch, longLeak, media, canvas, cuts, id => id === "b1").met).toEqual([]);
  });

  it("closes a full 3-frame flash on 23.976 fps timelines when fps is provided", () => {
    const rate = 24000 / 1001;
    const threeFrames = 3 / rate; // ~0.1251 s
    const after = applyOps(base, [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 5, timelineIn: 5, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "b2", kind: "media", mediaId: "screen", sourceIn: 10, sourceOut: 15, timelineIn: 10 + threeFrames, volume: 0 } },
    ] as never);
    const fix = flashesOntoCuts(base, after, media, { ...canvas, fps: rate }, all);
    expect(fix.met).toHaveLength(1);
    expect(briefPictures(applyOps(after, fix.ops), media, canvas)).toEqual([]);
  });
});
