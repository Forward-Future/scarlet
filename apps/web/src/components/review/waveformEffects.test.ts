import { expect, it } from "vitest";
import { emptyTimeline, makeMediaClip, type MediaAsset } from "@scarlet/timeline";
import { buildLoudnessPlan } from "./waveformEffects";

const media: MediaAsset[] = [{ id: "take", kind: "video", name: "take", path: "take.mp4", hasAudio: true }];
const level = (i: number) => ({ type: "loudnorm", params: { i, tp: -1 }, enabled: true });

function keys(fade: number, clips = 100) {
  const timeline = emptyTimeline("prj");
  timeline.tracks[0]!.effects = [level(-20)];
  timeline.tracks[0]!.clips = Array.from({ length: clips }, (_, n) => makeMediaClip("take", n * 3, n * 3 + 2, n * 2, { audioFadeIn: fade }));
  timeline.audioEffects = [level(-14), level(-16)];
  return buildLoudnessPlan(timeline, media, 0, 10)!.tasks.map(task => task.cacheKey);
}

it("names a track's leveling once in the key of the mix's, however many clips it has", () => {
  const [track, mix, again] = keys(0.1);
  expect(mix!.length).toBeLessThan(track!.length * 4);
  expect(again!.length).toBeLessThan(mix!.length * 4);
  expect(keys(0.1)).toEqual([track, mix, again]);
  // What the track's leveling measures still tells the mix's apart.
  keys(0.2).forEach((key, i) => expect(key).not.toBe([track, mix, again][i]));
});
