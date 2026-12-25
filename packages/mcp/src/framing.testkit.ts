import { createProject, emptyTimeline, makeMediaClip, makeTrack, Transform, type MediaClip, type Timeline } from "@scarlet/timeline";

/** The camera in the bottom-right corner, as a pass lays it. */
export const inset = Transform.parse({ scale: 0.3, x: 0.326, y: 0.315, cropLeft: 0.105, cropRight: 0.05, cornerRadius: 0.095 });

/** A screen demo cut into clips at `cuts` (timeline seconds), each jumping a second ahead in its source, with the camera inset over all of it. */
export function demo(cuts: number[], end: number): Timeline {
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

export const clip = (tl: Timeline, id: string) => tl.tracks.flatMap(t => t.clips).find(c => c.id === id) as MediaClip;
