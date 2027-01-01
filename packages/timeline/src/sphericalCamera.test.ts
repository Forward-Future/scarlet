import { describe, expect, it } from "vitest";
import {
  adjustEdit, applyOp, emptyTimeline, makeMediaClip, reviewCopy, splitClip, sphericalCameraAt, SphericalCamera,
} from "./index.js";

const camera = SphericalCamera.parse({
  yaw: 170, pitch: 0, fov: 80,
  keyframes: [
    { time: 1, yaw: 170, pitch: 0, fov: 80, ease: "easeIn" },
    { time: 5, yaw: -170, pitch: 40, fov: 40 },
  ],
});

const pan = SphericalCamera.parse({
  yaw: 0, pitch: 0, fov: 90,
  keyframes: [{ time: 0, yaw: 0, pitch: 0, fov: 90 }, { time: 10, yaw: 100, pitch: 0, fov: 90 }],
});

it.each([
  { sourceIn: 3, timelineIn: 3, speed: 1, reverse: false },
  { sourceIn: 6, timelineIn: 3, speed: 2, reverse: false },
  { sourceOut: 7, timelineIn: 3, speed: 1, reverse: true },
])("matches a split when trimming the start of a 360° camera move ($speed×, reverse=$reverse)", ({ speed, reverse, ...patch }) => {
  const timeline = emptyTimeline("project");
  const clip = makeMediaClip("source", 0, 10 * speed, 0, { id: "clip", speed, reverse, sphericalCamera: pan });
  timeline.tracks[0]!.clips = [clip];
  const [, right] = splitClip(clip, 3, "right");
  const trimmed = applyOp(timeline, { op: "updateClip", clipId: clip.id, patch }).tracks[0]!.clips[0];
  expect(trimmed).toMatchObject({ sphericalCamera: { keyframes: [{ time: -3 }, { time: 7 }] } });
  if (right.kind !== "media" || !right.sphericalCamera) throw new Error("Missing camera on split clip");
  expect(sphericalCameraAt(right.sphericalCamera, 0).yaw).toBe(30);
  expect(trimmed).toMatchObject({ sphericalCamera: right.sphericalCamera });
  const explicit = applyOp(timeline, {
    op: "updateClip", clipId: clip.id, patch: { ...patch, sphericalCamera: right.sphericalCamera },
  }).tracks[0]!.clips[0];
  expect(explicit).toEqual(trimmed);
});

it("retains a saved shot when trimming the camera move and clears it when the view changes", () => {
  const timeline = emptyTimeline("project");
  const shot = { id: "shot", layer: 0, recording: true as const };
  timeline.tracks[0]!.clips = [makeMediaClip("source", 0, 10, 0, { id: "clip", sphericalCamera: pan, shot })];
  const trimmed = applyOp(timeline, { op: "updateClip", clipId: "clip", patch: { sourceIn: 3, timelineIn: 3 } });
  expect(trimmed.tracks[0]!.clips[0]).toMatchObject({ shot });
  const reframed = applyOp(trimmed, { op: "updateClip", clipId: "clip", patch: { sphericalCamera: camera } });
  expect(reframed.tracks[0]!.clips[0]).not.toHaveProperty("shot");
});

it("matches a split when trimming a frozen 360° shot and keeps an explicit camera", () => {
  const timeline = emptyTimeline("project");
  const clip = makeMediaClip("source", 0, 10, 0, { id: "clip", freezeFrame: true, sphericalCamera: pan });
  timeline.tracks[0]!.clips = [clip];
  const update = (patch: Record<string, unknown>) => applyOp(timeline, { op: "updateClip", clipId: clip.id, patch }).tracks[0]!.clips[0];
  const [, right] = splitClip(clip, 3, "right");
  if (right.kind !== "media" || !right.sphericalCamera) throw new Error("Missing camera on split clip");

  const head = { timelineIn: 3, sourceOut: 7 };
  expect(sphericalCameraAt(right.sphericalCamera, 0).yaw).toBe(30);
  expect(update(head)).toMatchObject({ ...head, sourceIn: 0, sphericalCamera: right.sphericalCamera });
  expect(update({ ...head, sphericalCamera: right.sphericalCamera })).toEqual(update(head));
  expect(update({ sourceOut: 7 })).toMatchObject({ timelineIn: 0, sourceOut: 7, sphericalCamera: pan });
  expect(update({ timelineIn: 3 })).toMatchObject({ timelineIn: 3, sourceOut: 10, sphericalCamera: pan });
});

it("keeps the same camera pose on retained frames when rolling both edges of a 360° reframe", () => {
  const timeline = emptyTimeline("project");
  timeline.tracks[0]!.clips = [
    makeMediaClip("source", 0, 5, 0, { id: "before" }),
    makeMediaClip("source", 5, 15, 5, { id: "pan", sphericalCamera: pan }),
    makeMediaClip("source", 15, 20, 15, { id: "after" }),
  ];
  const rolled = adjustEdit(timeline, { start: 5, end: 15 }, { start: 8, end: 16 }, 30, [], { kind: "reframe" });
  expect(rolled?.range).toEqual({ start: 8, end: 16 });
  const clip = rolled?.timeline.tracks[0]!.clips.find(clip => clip.id === "pan");
  if (clip?.kind !== "media" || !clip.sphericalCamera) throw new Error("Missing camera on adjusted clip");
  expect(clip.sourceIn).toBe(8);
  expect(sphericalCameraAt(clip.sphericalCamera, 0).yaw).toBe(30);
  expect(sphericalCameraAt(clip.sphericalCamera, 4).yaw).toBe(70);
});

describe("360° camera", () => {
  it("holds the endpoints and eases the short way across the panorama seam", () => {
    expect(sphericalCameraAt(camera, 0)).toEqual({ yaw: 170, pitch: 0, roll: 0, fov: 80 });
    expect(sphericalCameraAt(camera, 3)).toEqual({ yaw: 175, pitch: 10, roll: 0, fov: 70 });
    expect(sphericalCameraAt(camera, 6)).toEqual({ yaw: -170, pitch: 40, roll: 0, fov: 40 });
  });

  it("keeps the camera on the same frame when the clip is split mid-move", () => {
    const clip = makeMediaClip("source", 20, 26, 3, { sphericalCamera: camera });
    const [, right] = splitClip(clip, 6, "right");
    expect(right.kind).toBe("media");
    if (right.kind !== "media" || !right.sphericalCamera) throw new Error("Missing camera on split clip");
    expect(right.sphericalCamera.keyframes?.map(key => key.time)).toEqual([-2, 2]);
    expect(sphericalCameraAt(right.sphericalCamera, 0)).toEqual(sphericalCameraAt(camera, 3));
  });

  it("validates camera changes through the ordinary edit operation and allows clearing the camera", () => {
    const timeline = emptyTimeline("project");
    timeline.tracks[0]!.clips = [makeMediaClip("source", 0, 8, 0, { id: "clip" })];
    const update = (sphericalCamera: unknown) => ({
      op: "updateClip" as const, clipId: "clip", patch: { sphericalCamera },
    });
    const withCamera = applyOp(timeline, update(camera));
    expect(withCamera.tracks[0]!.clips[0]).toMatchObject({ sphericalCamera: camera });
    expect(applyOp(withCamera, update(null)).tracks[0]!.clips[0]).not.toHaveProperty("sphericalCamera");
    expect(() => applyOp(timeline, update({ ...camera, fov: 180 }))).toThrow();
    expect(() => applyOp(timeline, update({ ...camera, keyframes: [...camera.keyframes!].reverse() }))).toThrow();
  });
});

it("holds the camera angle at the cut while reviewing footage put back between two pans", () => {
  const base = emptyTimeline("project");
  base.version = "base";
  base.tracks[0]!.clips = [makeMediaClip("source", 0, 12, 0, { id: "whole" })];
  const head = emptyTimeline("project");
  head.version = "head";
  head.tracks[0]!.clips = [
    makeMediaClip("source", 0, 5, 0, { id: "left", sphericalCamera: pan }),
    makeMediaClip("source", 7, 12, 5, { id: "right", sphericalCamera: pan }),
  ];
  const copy = reviewCopy(base, head, 30)!;
  const clips = copy.tracks[0]!.clips;
  expect(clips).toMatchObject([
    { timelineIn: 0, sourceOut: 5, sphericalCamera: pan },
    { timelineIn: 5, sourceIn: 5, sourceOut: 7, sphericalCamera: { yaw: 50 } },
    { timelineIn: 7, sourceIn: 7, sphericalCamera: pan },
  ]);
  expect(clips[1]).not.toHaveProperty("sphericalCamera.keyframes");
});
