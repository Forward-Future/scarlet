import { describe, expect, it } from "vitest";
import type { ClipMask, MediaAsset, MediaClip, Timeline } from "@scarlet/timeline";
import { showAreaFindings, showAreaRefusal, sourceShown, type RecordingAreas } from "./show-area.js";

const canvas = { width: 1920, height: 1080 };
const media = [{ id: "screen", kind: "video", width: 3840, height: 2160, duration: 100 }, { id: "cam", kind: "video", width: 1920, height: 1080, duration: 100 }] as unknown as MediaAsset[];
const clip = (id: string, mediaId: string, timelineIn: number, sourceIn: number, length: number, transform?: Partial<MediaClip["transform"]>): MediaClip =>
  ({ id, kind: "media", mediaId, timelineIn, sourceIn, sourceOut: sourceIn + length, speed: 1, opacity: 1, ...(transform && { transform }) }) as MediaClip;
const timeline = (...tracks: MediaClip[][]): Timeline => ({ version: "v", tracks: tracks.map((clips, i) => ({ id: `v${i}`, kind: "video", clips })) }) as unknown as Timeline;
const areas: RecordingAreas = { done: true, areas: [{ at: 5, area: [0.1, 0.1, 0.8, 0.9], noLine: [], holds: [[0, 50]] }], unset: [[50, 100]] };
const known = (id: string) => id === "screen" ? areas : undefined;
const inside = { cropLeft: 0.1, cropTop: 0.1, cropRight: 0.2, cropBottom: 0.1 };
const leftHalf = { shape: "rect", x: 0.25, y: 0.5, width: 0.5, height: 1 } as const, rightHalf = { ...leftHalf, x: 0.75 } as const;
const masked = (c: MediaClip, mask: Partial<ClipMask>): MediaClip => ({ ...c, mask: mask as ClipMask });

describe("what a framed clip shows of its source", () => {
  it("is the crop, or the part a zoom leaves on the video", () => {
    expect(sourceShown(clip("a", "screen", 0, 0, 10, inside), 1, media[0]!, canvas)!.map(n => Math.round(n * 100))).toEqual([10, 10, 80, 90]);
    expect(sourceShown(clip("a", "screen", 0, 0, 10, { scale: 2 }), 1, media[0]!, canvas)!.map(n => Math.round(n * 100))).toEqual([25, 25, 75, 75]);
  });
  it("is what plays there when the clip is mirrored", () => {
    const shown = (transform: Partial<MediaClip["transform"]>) => sourceShown(clip("a", "screen", 0, 0, 10, transform), 1, media[0]!, canvas)!.map(n => Math.round(n * 1000) / 10);
    expect(shown({ scale: 2, x: 0.25, y: 0.25 })).toEqual([12.5, 12.5, 62.5, 62.5]);
    expect(shown({ scale: 2, x: 0.25, y: 0.25, flipX: true })).toEqual([37.5, 12.5, 87.5, 62.5]);
    expect(shown({ scale: 2, x: 0.25, y: 0.25, flipY: true })).toEqual([12.5, 37.5, 62.5, 87.5]);
    // A crop names sides of the recording either way.
    expect(shown({ ...inside, flipX: true })).toEqual([10, 10, 80, 90]);
  });
  it("is the part of it seen through a rectangle, and unread through any other mask", () => {
    const shown = (mask: Partial<ClipMask>, transform?: Partial<MediaClip["transform"]>) =>
      sourceShown(masked(clip("a", "screen", 0, 0, 10, transform), mask), 1, media[0]!, canvas)?.map(n => Math.round(n * 100)) ?? null;
    expect(shown(rightHalf)).toEqual([50, 0, 100, 100]);
    expect(shown(rightHalf, { scale: 2 })).toEqual([50, 25, 75, 75]);
    expect(shown(rightHalf, { scale: 2, x: 0.25 })).toEqual([38, 25, 63, 75]);
    // The picture is wholly to the left of its window.
    expect(shown(rightHalf, { scale: 0.4, x: -0.3 })).toBeNull();
    expect(shown({ ...rightHalf, invert: true })).toBeNull();
    expect(shown({ shape: "circle", radius: 0.3 })).toBeNull();
  });
});

describe("an edit against the areas viewers may see", () => {
  const base = timeline([clip("a", "screen", 0, 0, 10), clip("b", "screen", 10, 60, 10)]);

  it("passes a clip framed inside its area", () => {
    const found = showAreaFindings(base, timeline([clip("a", "screen", 0, 0, 10, inside), clip("b", "screen", 10, 60, 10)]), media, canvas, known);
    expect(found).toEqual({ outside: [], noArea: [], notRead: [] });
    expect(showAreaRefusal(found)).toBeUndefined();
  });
  it("names a clip framed past its area, by side", () => {
    const found = showAreaFindings(base, timeline([clip("a", "screen", 0, 0, 10, { ...inside, cropRight: 0.1 }), clip("b", "screen", 10, 60, 10)]), media, canvas, known);
    expect(found.outside).toHaveLength(1);
    expect(found.outside[0]).toMatchObject({ mediaId: "screen", clipId: "a", from: 0, to: 10, area: [10, 10, 80, 90], beyond: { right: 10 } });
    expect(showAreaRefusal(found)).toContain("past it right 10%");
  });
  it("holds one side of a split screen to its area too, by what shows through it", () => {
    const wide = clip("a", "screen", 0, 0, 10, { ...inside, cropRight: 0.1 }), b = clip("b", "screen", 10, 60, 10);
    const found = (a: MediaClip) => showAreaFindings(base, timeline([a, b]), media, canvas, known);
    expect(found(masked(wide, rightHalf)).outside).toMatchObject([{ mediaId: "screen", clipId: "a", from: 0, to: 10, area: [10, 10, 80, 90], beyond: { right: 10 } }]);
    // The rectangle hides what is past the area.
    expect(found(masked(wide, leftHalf))).toEqual({ outside: [], noArea: [], notRead: [] });
    // One that opens onto it doesn't.
    const opens = { ...masked(wide, leftHalf), keyframes: [{ time: 4, transform: {}, mask: leftHalf }, { time: 6, transform: {}, mask: { x: 0.5, width: 1 } }] } as unknown as MediaClip;
    expect(found(opens).outside).toMatchObject([{ clipId: "a", beyond: { right: 10 } }]);
    // No area says what may show there, so one is asked for, as for a crop.
    const unset = showAreaFindings(base, timeline([clip("a", "screen", 0, 0, 10), masked(b, rightHalf)]), media, canvas, known);
    expect(unset.noArea).toEqual([expect.objectContaining({ mediaId: "screen", from: 50, to: 100 })]);
  });
  it("reads the second of the recording on screen in a clip that changes speed, plays backwards or holds a frame", () => {
    // From 20 s on, less of the recording may be seen.
    const narrower: RecordingAreas = { done: true, areas: [{ at: 5, area: [0.1, 0.1, 0.8, 0.9], noLine: [], holds: [[0, 20]] },
      { at: 30, area: [0.1, 0.1, 0.6, 0.9], noLine: [], holds: [[20, 50]] }], unset: [[50, 100]] };
    const found = (extra: Partial<MediaClip>, sourceIn: number, length: number) =>
      showAreaFindings(base, timeline([{ ...clip("a", "screen", 0, sourceIn, length, inside), ...extra }]), media, canvas, () => narrower);
    // Forty seconds of it go by in ten.
    expect(found({ speedKeyframes: [{ time: 0, speed: 4, ease: "hold" }] }, 0, 40).outside)
      .toMatchObject([{ clipId: "a", from: 0, to: 10, source: 39.8, area: [10, 10, 60, 90], beyond: { right: 20 } }]);
    // A frame held from just before then never shows what comes after.
    expect(found({ freezeFrame: true }, 19, 4)).toEqual({ outside: [], noArea: [], notRead: [] });
    expect(found({ reverse: true }, 17, 8).outside).toMatchObject([{ source: 24.95 }]);
  });
  it("revisits a saved crop even without another edit, keeping only that change’s original source and framing", () => {
    const wide = { ...inside, cropRight: 0.1 };
    const previous = clip("old", "screen", 15, 10, 5, wide);
    const before = timeline([...base.tracks[0]!.clips as MediaClip[], previous]);
    const saved = clip("a", "screen", 0, 0, 10, wide);
    const applied = timeline([saved, previous]);
    const revisit = (current: Timeline, then = applied) => showAreaFindings(before, current, media, canvas, known, { mediaId: "screen", applied: then });
    expect(revisit(applied).outside).toMatchObject([{ clipId: "a", beyond: { right: 10 } }]);
    expect(revisit(timeline([{ ...saved, sourceIn: 1, sourceOut: 11 }, previous])).outside).toEqual([]);
    expect(revisit(timeline([{ ...saved, mediaId: "cam" }, previous])).outside).toEqual([]);
    for (const played of [{ reverse: true }, { freezeFrame: true }, { speedKeyframes: [{ time: 0, speed: 2, ease: "hold" }] }] as Partial<MediaClip>[]) {
      expect(revisit(timeline([{ ...saved, ...played }, previous])).outside).toEqual([]);
      expect(revisit(timeline([{ ...saved, ...played }, previous]), timeline([{ ...saved, ...played }, previous])).outside).toMatchObject([{ clipId: "a" }]);
    }
    expect(revisit(timeline([{ ...saved, transform: { ...wide, cropRight: 0 } }, previous])).outside).toEqual([]);
    expect(revisit(timeline([saved], [clip("cover", "cam", 0, 0, 10)])).outside).toEqual([]);
  });
  it("asks for an area where a clip shows part of a picture that has none", () => {
    const found = showAreaFindings(base, timeline([clip("a", "screen", 0, 0, 10), clip("b", "screen", 10, 60, 10, { scale: 1.5 })]), media, canvas, known);
    expect(found.noArea).toEqual([expect.objectContaining({ mediaId: "screen", from: 50, to: 100, at: expect.any(Number) })]);
    expect(showAreaRefusal(found)).toContain("screen_area");
  });
  it("leaves alone a clip whose framing the edit did not change, one that shows its whole picture, and one under a full picture", () => {
    const wide = { ...inside, cropRight: 0 };
    const was = timeline([clip("a", "screen", 0, 0, 10, wide), clip("b", "screen", 10, 60, 10)]);
    expect(showAreaFindings(was, timeline([clip("a", "screen", 0, 0, 10, wide), clip("b", "screen", 10, 60, 10, { scale: 0.4, x: 0.3 })]), media, canvas, known).outside).toEqual([]);
    const covered = timeline([clip("a", "screen", 0, 0, 10, wide)], [clip("c", "cam", 0, 0, 10)]);
    expect(showAreaFindings(base, covered, media, canvas, known).outside).toEqual([]);
  });
  it("still names a clip framed past its area under a picture it shows through or beside", () => {
    const turned = { transform: { rotation: 5 } }, cropped = { transform: { cropLeft: 0.6 } }, screen = clip("a", "screen", 0, 0, 10, { ...inside, cropRight: 0.1 });
    for (const [name, over, hasAlpha] of [["half clear", { opacity: 0.5 }, false], ["a light leak", { blendMode: "screen" }, false], ["a clear background", {}, true],
      ["fading in", { videoFadeIn: 0.5 }, false], ["fading out", { videoFadeOut: 0.5 }, false],
      ["turned by keyframes", { keyframes: [{ time: 0, ...turned }, { time: 10, ...turned }] }, false], ["cropped by keyframes", { keyframes: [{ time: 0, ...cropped }, { time: 10, ...cropped }] }, false],
    ] as Array<[string, Partial<MediaClip>, boolean]>)
      expect(showAreaFindings(base, timeline([screen], [{ ...clip("c", "cam", 0, 0, 10), ...over }]), media.map(m => m.id === "cam" ? { ...m, hasAlpha } : m), canvas, known).outside, name)
        .toMatchObject([{ clipId: "a", beyond: { right: 10 } }]);
  });
  it("does not refuse while a recording's edges are unread or the engine has no answer", () => {
    const edit = timeline([clip("a", "screen", 0, 0, 10, { scale: 1.5 }), clip("b", "screen", 10, 60, 10)]);
    expect(showAreaRefusal(showAreaFindings(base, edit, media, canvas, () => ({ done: false, areas: [], unset: [] })))).toBeUndefined();
    expect(showAreaRefusal(showAreaFindings(base, edit, media, canvas, () => undefined))).toBeUndefined();
  });
  it("joins clips in a row with the same finding", () => {
    const out = { ...inside, cropRight: 0.1 };
    const found = showAreaFindings(base, timeline([clip("a", "screen", 0, 0, 5, out), clip("a2", "screen", 5, 5, 5, out), clip("b", "screen", 10, 60, 10)]), media, canvas, known);
    expect(found.outside).toEqual([expect.objectContaining({ clipId: "a", clips: 2, from: 0, to: 10 })]);
  });
});
