import { describe, expect, it } from "vitest";
import { applyOps, clipEnd, createProject, emptyTimeline, makeMediaClip, makeTrack, Transform, type MediaAsset, type MediaClip, type Timeline } from "@scarlet/timeline";
import { frameShown, framingOps, type Box } from "./framing.js";

const canvas = { width: 1920, height: 1080 };
const source = { width: 3840, height: 2160 };
const media: MediaAsset[] = [
  { id: "screen", kind: "video", name: "screen", path: "screen.mp4", ...source },
  { id: "camera", kind: "video", name: "camera", path: "camera.mp4", ...source },
];
const inset = Transform.parse({ scale: 0.3, x: 0.326, y: 0.315, cropLeft: 0.105, cropRight: 0.05, cornerRadius: 0.095 });
const close = (a: Box, b: Box, slack = 1e-3) => a.every((n, i) => Math.abs(n - b[i]!) <= slack);

/** A screen recording cut into clips at `cuts`, each jumping a second ahead in its source, with the camera inset over it. */
function demo(cuts: number[], end: number): Timeline {
  const tl = emptyTimeline(createProject("Demo").id);
  const upper = makeTrack("video", "Camera", "v2");
  const edges = [0, ...cuts, end];
  edges.slice(0, -1).forEach((start, i) => {
    const length = edges[i + 1]! - start, from = start + i;
    tl.tracks[0]!.clips.push(makeMediaClip("screen", from, from + length, start, { id: `screen_${i}`, volume: 0 }));
    upper.clips.push(makeMediaClip("camera", from, from + length, start, { id: `camera_${i}`, transform: inset }));
  });
  tl.tracks.splice(1, 0, upper);
  return tl;
}
const clip = (tl: Timeline, id: string) => tl.tracks.flatMap(t => t.clips).find(c => c.id === id) as MediaClip;
const crop = (c: MediaClip) => { const t = Transform.parse(c.transform ?? {}); return [t.cropLeft, t.cropTop, t.cropRight, t.cropBottom]; };
function shownAt(tl: Timeline, time: number) {
  const playing = tl.tracks[0]!.clips.find(c => c.timelineIn <= time && time < clipEnd(c)) as MediaClip;
  return frameShown(playing, time - playing.timelineIn, source, canvas)!;
}

describe("a frame held across a cut", () => {
  // A post framed whole, then a glide down to the next point that starts on a cut and holds across the cut after it:
  // the glide's clip and the clip after it carried that frame under two crops, and the export drew them 2.5 px of 1080
  // apart at the cut (2026-12-01).
  const tl = demo([10, 20], 30);
  const post: Box = [0.28, 0.21, 0.62, 0.46], next: Box = [0.28, 0.37, 0.62, 0.63];
  const { ops, frames } = framingOps(tl, media, canvas, [{ at: 0, show: post, over: 0 }, { at: 10, show: next, over: 1 }], { mediaId: "screen" });
  const made = applyOps(tl, ops);

  it("is written with the same crop and the same zoom on both sides of the cut", () => {
    expect(clip(made, "screen_1").keyframes).toHaveLength(2);
    expect(clip(made, "screen_2").keyframes).toEqual([]);
    expect(crop(clip(made, "screen_2"))).toEqual(crop(clip(made, "screen_1")));
    expect(crop(clip(made, "screen_0"))).toEqual(crop(clip(made, "screen_1")));
    // The glide's last pose and the held clip's transform are one set of numbers.
    const held = clip(made, "screen_1").keyframes!.at(-1)!.transform, after = Transform.parse(clip(made, "screen_2").transform);
    expect(after.scale).toBeCloseTo(held.scale!, 3);
    expect(after.x).toBeCloseTo(held.x!, 3);
    expect(after.y).toBeCloseTo(held.y!, 3);
  });

  it("shows the frames it showed before, with nothing moving on the cuts", () => {
    expect(close(shownAt(made, 5), frames[0]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, 15), frames[1]!.frame, 4e-3)).toBe(true);
    expect(close(shownAt(made, 25), frames[1]!.frame, 4e-3)).toBe(true);
    for (const cut of [10, 20]) expect(close(shownAt(made, cut - 1e-3), shownAt(made, cut))).toBe(true);
  });

  it("keeps each clip's own crop where the frame changes on the cut", () => {
    const cut = demo([10], 30);
    const straight = applyOps(cut, framingOps(cut, media, canvas, [{ at: 0, show: post, over: 0 }, { at: 10, show: next, over: 0 }], { mediaId: "screen" }).ops);
    expect(crop(clip(straight, "screen_0"))).not.toEqual(crop(clip(straight, "screen_1")));
    expect(close(shownAt(straight, 9.999), shownAt(straight, 10))).toBe(false);
  });
});
