import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, type MediaAsset } from "@scarlet/timeline";
import { addedSounds, backgroundShows, insetsToLook, pictureBeneathShows, unframedBeside } from "./clip-framing.js";

const inset = { x: 0.35, y: 0.315, scale: 0.32, rotation: 0, cropLeft: 0.15, cropRight: 0.15, cropTop: 0.09, cropBottom: 0.09 };

function base() {
  return applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
    { op: "addClip", trackId: "cam", clip: { id: "a", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 10, timelineIn: 0, transform: inset } },
    { op: "addClip", trackId: "cam", clip: { id: "b", kind: "media", mediaId: "camera", sourceIn: 30, sourceOut: 40, timelineIn: 10, transform: inset } },
  ]);
}

describe("unframedBeside", () => {
  it("names a clip put back full frame between framed clips of the same recording", () => {
    const before = base();
    const after = applyOps(before, [
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "cam", clip: { id: "back", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 30, timelineIn: 10, speed: 4 } },
    ]);
    expect(unframedBeside(before, after)).toEqual([{ clipId: "back", trackId: "cam", at: 10, beside: { clipId: "a", transform: expect.objectContaining({ scale: 0.32 }) } }]);
  });

  it("says nothing when the added clip is framed, or its neighbours are another recording or unframed too", () => {
    const before = base();
    const framed = applyOps(before, [
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "cam", clip: { id: "back", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 15, timelineIn: 10, transform: inset } },
    ]);
    expect(unframedBeside(before, framed)).toEqual([]);
    const other = applyOps(before, [
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "cam", clip: { id: "still", kind: "media", mediaId: "photo", sourceIn: 0, sourceOut: 5, timelineIn: 10 } },
    ]);
    expect(unframedBeside(before, other)).toEqual([]);
    // A split keeps the framing on both halves, so nothing it makes is new and unframed.
    expect(unframedBeside(before, applyOps(before, [{ op: "splitClip", clipId: "a", at: 5, newClipId: "a2" }]))).toEqual([]);
  });
});

describe("insetsToLook", () => {
  const media = [
    { id: "screen", kind: "video", width: 3024, height: 1964 },
    { id: "camera", kind: "video", width: 3840, height: 2160 },
  ] as never;
  const canvas = { width: 1920, height: 1080 };
  function withInset(transform: typeof inset, count = 5) {
    return applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "screen", kind: "video", name: "Screen", clips: [] } },
      { op: "addTrack", track: { id: "inset", kind: "video", name: "Inset", clips: [] } },
      { op: "addClip", trackId: "screen", clip: { id: "s", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 10 * count, timelineIn: 0 } },
      ...Array.from({ length: count }, (_, i) => ({ op: "addClip" as const, trackId: "inset",
        clip: { id: `i${i}`, kind: "media" as const, mediaId: "camera", sourceIn: 100 + 10 * i, sourceOut: 110 + 10 * i, timelineIn: 10 * i, transform } })),
    ]);
  }

  it("names an inset an edit cropped anew, with its crop and moments spread over its clips", () => {
    const after = withInset(inset);
    expect(insetsToLook(null, after, media, canvas)).toEqual([{ mediaId: "camera", trackId: "inset", clips: 5,
      crop: [0.15, 0.09, 0.85, 0.91], at: [105, 125, 145] }]);
    const tighter = withInset({ ...inset, cropTop: 0.01, cropLeft: 0.25, cropRight: 0.25 });
    expect(insetsToLook(after, tighter, media, canvas).map(i => i.crop)).toEqual([[0.25, 0.01, 0.75, 0.91]]);
  });

  it("says nothing when the inset keeps its crop and size, or the picture fills the video", () => {
    const after = withInset(inset);
    const moved = withInset({ ...inset, x: -0.35 });
    expect(insetsToLook(after, moved, media, canvas)).toEqual([]);
    expect(insetsToLook(after, applyOps(after, [{ op: "splitClip", clipId: "i0", at: 5, newClipId: "i0b" }]), media, canvas)).toEqual([]);
    expect(insetsToLook(null, withInset({ ...inset, x: 0, y: 0, scale: 1.2 }), media, canvas)).toEqual([]);
  });
});

describe("pictureBeneathShows", () => {
  const canvas = { width: 1920, height: 1080 };
  const media = [
    { id: "camera", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 60, width: 1920, height: 1080 },
    { id: "screen", kind: "video", name: "screen.mp4", path: "screen.mp4", duration: 60, width: 1920, height: 1080 },
  ] as MediaAsset[];
  const withScreen = (transform: Record<string, number>, camera = true) => {
    const before = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
      { op: "addTrack", track: { id: "scr", kind: "video", name: "Screen", clips: [] } },
      ...(camera ? [{ op: "addClip" as const, trackId: "cam", clip: { id: "c", kind: "media" as const, mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } }] : []),
    ]);
    const after = applyOps(before, [{ op: "addClip", trackId: "scr", clip: { id: "s", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 10, timelineIn: 5,
      transform: { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0, ...transform } } }]);
    return { before, after };
  };

  it("names a strip of the camera that shows round a screen recording cropped a little off the video's shape", () => {
    // Cropped 5% top to bottom, the screen fits by its width and leaves 2.5% of the camera showing above and below it,
    // which the background check can't see: the camera covers the background there (2026-11-30).
    const { before, after } = withScreen({ cropTop: 0.025, cropBottom: 0.025 });
    expect(backgroundShows(before, after, media, canvas)).toEqual([]);
    expect(pictureBeneathShows(before, after, media, canvas)).toEqual([{ from: 5, to: 15, clipId: "s", clips: 1, beneath: "camera", sides: { top: 2.5, bottom: 2.5 } }]);
    // Pushed up, only the bottom strip is left.
    const up = withScreen({ cropTop: 0.025, cropBottom: 0.025, y: -0.025 });
    expect(pictureBeneathShows(up.before, up.after, media, canvas)).toEqual([expect.objectContaining({ sides: { bottom: 5 } })]);
  });

  it("says nothing for a picture that fills the video, an inset, or a strip with nothing beneath it", () => {
    const filled = withScreen({ cropTop: 0.025, cropBottom: 0.025, scale: 1.06 });
    expect(pictureBeneathShows(filled.before, filled.after, media, canvas)).toEqual([]);
    const corner = withScreen({ scale: 0.3, x: 0.35, y: 0.35 });
    expect(pictureBeneathShows(corner.before, corner.after, media, canvas)).toEqual([]);
    const alone = withScreen({ cropTop: 0.025, cropBottom: 0.025 }, false);
    expect(pictureBeneathShows(alone.before, alone.after, media, canvas)).toEqual([]);
  });
});

describe("addedSounds", () => {
  const media = [
    { id: "camera", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 60, width: 1920, height: 1080, hasAudio: true },
    { id: "web", kind: "video", name: "web.mp4", path: "web.mp4", duration: 30, width: 1920, height: 1080, hasAudio: true },
    { id: "still", kind: "video", name: "still.mp4", path: "still.mp4", duration: 30, width: 1920, height: 1080, hasAudio: false },
  ] as MediaAsset[];
  const before = applyOps(emptyTimeline("p"), [
    { op: "addTrack", track: { id: "dlg", kind: "audio", name: "Dialogue", clips: [] } },
    { op: "addTrack", track: { id: "broll", kind: "video", name: "B-roll", clips: [] } },
    { op: "addClip", trackId: "v1", clip: { id: "c", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0, volume: 0 } },
    { op: "addClip", trackId: "dlg", clip: { id: "d", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
  ]);

  it("names B-roll an edit added with its own sound up over the dialogue", () => {
    const after = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "web", sourceIn: 0, sourceOut: 4, timelineIn: 6 } }]);
    expect(addedSounds(before, after, media)).toEqual([{ clipId: "b", trackId: "broll", mediaId: "web", from: 6, to: 10, volume: 1 }]);
  });

  it("says nothing for added pictures that play silent, have no sound, or play over nothing", () => {
    const silent = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "web", sourceIn: 0, sourceOut: 4, timelineIn: 6, volume: 0 } }]);
    expect(addedSounds(before, silent, media)).toEqual([]);
    const mute = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "still", sourceIn: 0, sourceOut: 4, timelineIn: 6 } }]);
    expect(addedSounds(before, mute, media)).toEqual([]);
    const after = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "web", sourceIn: 0, sourceOut: 4, timelineIn: 25 } }]);
    expect(addedSounds(before, after, media)).toEqual([]);
  });
});
