import { describe, expect, it } from "vitest";
import {
  applyOp, emptyTimeline, makeMediaClip, splitClip, sphericalCameraAt, SphericalCamera,
} from "./index.js";

const camera = SphericalCamera.parse({
  yaw: 170, pitch: 0, fov: 80,
  keyframes: [
    { time: 1, yaw: 170, pitch: 0, fov: 80, ease: "easeIn" },
    { time: 5, yaw: -170, pitch: 40, fov: 40 },
  ],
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
