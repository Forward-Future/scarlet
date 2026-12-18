import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline, type MediaAsset } from "@scarlet/timeline";
import { addedSounds, backgroundShows, edgeMoments, edgeStripsShown, EDGE_MOMENTS, insetsToLook, outOfStep, pictureBeneathShows, unframedBeside } from "./clip-framing.js";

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
    // Either side of a saved shot, whose framing is its own, the footage goes back to how it played.
    const shot = applyOps(before, [
      { op: "updateClip", clipId: "a", patch: { shot: { id: "shot_1", layer: 0, recording: true } } },
      { op: "updateClip", clipId: "b", patch: { shot: { id: "shot_1", layer: 0, recording: true } } },
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "cam", clip: { id: "back", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 15, timelineIn: 10 } },
    ]);
    expect(unframedBeside(before, shot)).toEqual([]);
    // Neighbours whose transform is written out at its defaults fill the frame too.
    const full = { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
    const plain = applyOps(before, [
      { op: "updateClip", clipId: "a", patch: { transform: full } },
      { op: "updateClip", clipId: "b", patch: { transform: full } },
      { op: "rippleInsertGap", at: 10, duration: 5 },
      { op: "addClip", trackId: "cam", clip: { id: "back", kind: "media", mediaId: "camera", sourceIn: 10, sourceOut: 15, timelineIn: 10 } },
    ]);
    expect(unframedBeside(before, plain)).toEqual([]);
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
    expect(pictureBeneathShows(before, after, media, canvas)).toEqual([{ from: 5, to: 15, clipId: "s", clips: 1, beneath: "camera", sides: { top: 27, bottom: 27 } }]);
    // Pushed up, only the bottom strip is left.
    const up = withScreen({ cropTop: 0.025, cropBottom: 0.025, y: -0.025 });
    expect(pictureBeneathShows(up.before, up.after, media, canvas)).toEqual([expect.objectContaining({ sides: { bottom: 54 } })]);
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

describe("backgroundShows", () => {
  const canvas = { width: 1920, height: 1080 };
  const media = [
    { id: "camera", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 60, width: 1920, height: 1080 },
    { id: "chart", kind: "graphic", name: "chart.mov", path: "chart.mov", duration: 20, width: 1920, height: 1080, hasAlpha: true },
  ] as MediaAsset[];

  it("stays quiet when a shifted camera sits beneath a split-screen motion graphic, and still reports bare uncovered background", () => {
    const before = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
      { op: "addTrack", track: { id: "gfx", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "cam", clip: { id: "c", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
    ]);
    const shifted = applyOps(before, [
      { op: "updateClip", clipId: "c", patch: { transform: { x: 0.3333, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } } },
    ]);
    expect(backgroundShows(before, shifted, media, canvas)).toEqual([{ from: 0, to: 20, clipId: "c", clips: 1, share: 0.33, sides: { left: 640 } }]);
    const withGraphic = applyOps(shifted, [
      { op: "addClip", trackId: "gfx", clip: { id: "g", kind: "media", mediaId: "chart", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
    ]);
    expect(backgroundShows(before, withGraphic, media, canvas)).toEqual([]);
  });
});

describe("thin strips and moves", () => {
  const canvas = { width: 1920, height: 1080 };
  const media = [
    { id: "camera", kind: "video", name: "cam.mp4", path: "cam.mp4", duration: 60, width: 1920, height: 1080 },
    { id: "screen", kind: "video", name: "screen.mp4", path: "screen.mp4", duration: 60, width: 3840, height: 2160 },
    { id: "logo", kind: "graphic", name: "logo.mov", path: "logo.mov", duration: 60, width: 1920, height: 1080, hasAlpha: true },
  ] as MediaAsset[];
  const frame = { x: 0, y: 0, scale: 1, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
  const screenOnly = (clip: Record<string, unknown>) => {
    const before = applyOps(emptyTimeline("p"), [{ op: "addTrack", track: { id: "scr", kind: "video", name: "Screen", clips: [] } }]);
    const after = applyOps(before, [{ op: "addClip", trackId: "scr", clip: { id: "s", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 10, timelineIn: 0, ...clip } as never }]);
    return { before, after };
  };

  it("names a strip a pixel or two thin along an edge, which the share of the video left showing rounds away", () => {
    // 0.15% off the top: 1.6 px of background, the line the editor saw after publishing (2026-12-04).
    const { before, after } = screenOnly({ transform: { ...frame, cropTop: 0.0015 } });
    expect(backgroundShows(before, after, media, canvas)).toEqual([{ from: 0, to: 10, clipId: "s", clips: 1, share: 0, sides: { top: 1, bottom: 1 } }]);
    // A little more scale covers it.
    const covered = screenOnly({ transform: { ...frame, cropTop: 0.0015, scale: 1.003 } });
    expect(backgroundShows(covered.before, covered.after, media, canvas)).toEqual([]);
  });

  it("reads a move at each of its poses, where its first frame fills the video", () => {
    // Fills the video at first, then eases out to 99% by 4 s: 5 px each side of the frame by then.
    const { before, after } = screenOnly({ transform: frame, keyframes: [
      { time: 0, transform: { scale: 1 }, ease: "easeInOut" }, { time: 4, transform: { scale: 0.99 } },
    ] });
    expect(backgroundShows(before, after, media, canvas)).toEqual([{ from: 0, to: 10, clipId: "s", clips: 1, share: 0.02, sides: { left: 10, top: 5, right: 10, bottom: 5 }, at: 4 }]);
  });

  it("names a thin strip of the picture beneath, in pixels, down to one", () => {
    const before = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
      { op: "addTrack", track: { id: "scr", kind: "video", name: "Screen", clips: [] } },
      { op: "addClip", trackId: "cam", clip: { id: "c", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
    ]);
    const after = applyOps(before, [{ op: "addClip", trackId: "scr", clip: { id: "s", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 10, timelineIn: 0,
      transform: { ...frame, cropTop: 0.0015, y: -0.0008 } } }]);
    expect(pictureBeneathShows(before, after, media, canvas)).toEqual([{ from: 0, to: 10, clipId: "s", clips: 1, beneath: "camera", sides: { bottom: 2 } }]);
  });

  it("picks a frame of each new look of a picture, its first ones before any look's second, and none for a cut's pieces", () => {
    const base = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
      { op: "addTrack", track: { id: "scr", kind: "video", name: "Screen", clips: [] } },
      { op: "addTrack", track: { id: "gfx", kind: "video", name: "Graphics", clips: [] } },
      { op: "addClip", trackId: "cam", clip: { id: "c", kind: "media", mediaId: "camera", sourceIn: 0, sourceOut: 60, timelineIn: 0 } },
    ]);
    const framed = applyOps(base, [
      { op: "addClip", trackId: "scr", clip: { id: "s1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 10, timelineIn: 0, transform: { ...frame, scale: 1.2 } } },
      { op: "addClip", trackId: "scr", clip: { id: "s2", kind: "media", mediaId: "screen", sourceIn: 20, sourceOut: 30, timelineIn: 20, transform: { ...frame, scale: 1.2 } } },
      { op: "addClip", trackId: "scr", clip: { id: "s3", kind: "media", mediaId: "screen", sourceIn: 40, sourceOut: 50, timelineIn: 40, transform: frame,
        keyframes: [{ time: 0, transform: { scale: 1 } }, { time: 5, transform: { scale: 1.5 } }] } },
      { op: "addClip", trackId: "gfx", clip: { id: "g", kind: "media", mediaId: "logo", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
    ]);
    // s2 has s1's look; the camera and the graphic aren't new looks.
    expect(edgeMoments(base, framed, media)).toEqual([
      { at: 0.05, clipId: "s1", mediaId: "screen" }, { at: 40.05, clipId: "s3", mediaId: "screen" }, { at: 45, clipId: "s3", mediaId: "screen" },
    ]);
    const cut = applyOps(framed, [{ op: "splitClip", clipId: "s1", at: 5, newClipId: "s1b" }]);
    expect(edgeMoments(framed, cut, media)).toEqual([]);
    const many = applyOps(base, Array.from({ length: 12 }, (_, i) => ({ op: "addClip" as const, trackId: "scr",
      clip: { id: `m${i}`, kind: "media" as const, mediaId: "screen", sourceIn: 0, sourceOut: 2, timelineIn: i * 3, transform: { ...frame, scale: 1.1 + i / 100 } } })));
    expect(edgeMoments(base, many, media)).toHaveLength(EDGE_MOMENTS);
  });

  it("puts a picture's frames on one row, the deepest strip a side", () => {
    const moments = [{ at: 1, clipId: "a", mediaId: "screen" }, { at: 2, clipId: "b", mediaId: "screen" }, { at: 3, clipId: "a", mediaId: "screen" }];
    expect(edgeStripsShown(moments, [{ bottom: 2 }, {}, { bottom: 1, left: 3 }])).toEqual([{ clipId: "a", mediaId: "screen", at: [1, 3], sides: { bottom: 2, left: 3 } }]);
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
    const held = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "web", sourceIn: 3, sourceOut: 5, timelineIn: 6, freezeFrame: true } }]);
    expect(addedSounds(before, held, media)).toEqual([]);
    const mute = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "still", sourceIn: 0, sourceOut: 4, timelineIn: 6 } }]);
    expect(addedSounds(before, mute, media)).toEqual([]);
    const after = applyOps(before, [{ op: "addClip", trackId: "broll", clip: { id: "b", kind: "media", mediaId: "web", sourceIn: 0, sourceOut: 4, timelineIn: 25 } }]);
    expect(addedSounds(before, after, media)).toEqual([]);
  });
});

describe("outOfStep", () => {
  const recordings: MediaAsset[] = [
    { id: "cam", kind: "video", name: "Camera", path: "cam", duration: 200, hasAudio: true },
    { id: "scr", kind: "video", name: "Screen", path: "scr", duration: 300, hasAudio: false },
  ];
  const half = 0.5 / 30;
  /** The camera and the screen recorded together, the screen 100 s further in, cut together at 10 s. */
  function synced() {
    return applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "cam", sourceIn: 0, sourceOut: 10, timelineIn: 0 } },
      { op: "addClip", trackId: "v1", clip: { id: "c2", kind: "media", mediaId: "cam", sourceIn: 15, sourceOut: 25, timelineIn: 10 } },
      { op: "addClip", trackId: "v2", clip: { id: "s1", kind: "media", mediaId: "scr", sourceIn: 100, sourceOut: 110, timelineIn: 0, volume: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "s2", kind: "media", mediaId: "scr", sourceIn: 115, sourceOut: 125, timelineIn: 10, volume: 0 } },
    ]);
  }

  it("names where a removal on one track throws two recordings of one event out of step", () => {
    const before = synced();
    const after = applyOps(before, [{ op: "rippleDelete", start: 12, end: 13, trackIds: ["v2"] }]);
    expect(outOfStep(before, after, recordings, half)).toEqual([
      // The screen jumps a second ahead from 12 s, its clip split there; the camera plays on.
      { mediaIds: ["cam", "scr"], clips: ["c2", expect.any(String)], from: 12, to: 19, inStep: -100, now: [-101, -101] },
    ]);
  });

  it("names a speed change on one track, whose offset drifts", () => {
    const before = synced();
    const after = applyOps(before, [{ op: "updateClip", clipId: "c2", patch: { speed: 2 } }]);
    const [found] = outOfStep(before, after, recordings, half);
    expect(found).toMatchObject({ mediaIds: ["cam", "scr"], from: 10, to: 15, inStep: -100 });
    expect(found!.now[0]).toBeCloseTo(-100, 2);
    expect(found!.now[1]).toBeCloseTo(-95, 2);
  });

  it("says nothing for a cut on every track, a J cut's sound beside its picture, or recordings never laid in step", () => {
    const before = synced();
    expect(outOfStep(before, applyOps(before, [{ op: "rippleDelete", start: 12, end: 13 }]), recordings, half)).toEqual([]);
    // The camera's sound comes in a second before the cut, on its own track; its picture is still in step with the screen.
    const jCut = applyOps(before, [
      { op: "addTrack", track: { id: "dlg", kind: "audio", name: "Dialogue", clips: [] } },
      { op: "updateClip", clipId: "c1", patch: { volume: 0 } }, { op: "updateClip", clipId: "c2", patch: { volume: 0 } },
      { op: "addClip", trackId: "dlg", clip: { id: "c1_audio", kind: "media", mediaId: "cam", sourceIn: 0, sourceOut: 9, timelineIn: 0 } },
      { op: "addClip", trackId: "dlg", clip: { id: "c2_audio", kind: "media", mediaId: "cam", sourceIn: 14, sourceOut: 25, timelineIn: 9 } },
    ]);
    expect(outOfStep(before, jCut, recordings, half)).toEqual([]);
    // Laid once, at one place, nothing says they were recorded together.
    const once = applyOps(emptyTimeline("p"), [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", clips: [] } },
      { op: "addClip", trackId: "v1", clip: { id: "c1", kind: "media", mediaId: "cam", sourceIn: 0, sourceOut: 20, timelineIn: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "s1", kind: "media", mediaId: "scr", sourceIn: 100, sourceOut: 110, timelineIn: 5, volume: 0 } },
    ]);
    expect(outOfStep(once, applyOps(once, [{ op: "moveClip", clipId: "s1", timelineIn: 8 }]), recordings, half)).toEqual([]);
    expect(outOfStep(null, before, recordings, half)).toEqual([]);
  });
});
