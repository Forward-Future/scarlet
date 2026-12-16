import { describe, expect, it, vi } from "vitest";
import {
  applyOps,
  bulkSweepOnly,
  isSettled,
  makeMediaClip,
  makeTrack,
  makeTimeMap,
  reading,
  readingBetween,
  removedJoins,
  replacedStretches,
  settle,
  shareUnchanged,
  timelineDuration,
  Timeline,
  timelineFromKeepRanges,
  unplayedRanges,
  type MediaClip,
  type TimelineOp,
} from "./index.js";
import { pictureSyncOffsets } from "./timeMap.js";

const FPS = 30;

/** A version as the library gives it, decoded on its own. */
const decoded = (timeline: Timeline) => Timeline.parse(JSON.parse(JSON.stringify(timeline)));

/** An interview with its own microphone, a camera a few frames off it, and pictures laid over both. */
function interview(): Timeline {
  const base = timelineFromKeepRanges("prj", "camera", [{ start: 0, end: 20 }, { start: 24, end: 60 }, { start: 66, end: 120 }],
    { audioMediaId: "mic", crossfade: 0.1 });
  const camera = base.tracks[0]!.clips[1] as MediaClip;
  Object.assign(camera, { sourceIn: camera.sourceIn + 2 / FPS, sourceOut: camera.sourceOut + 2 / FPS });
  base.tracks.push(makeTrack("video", "Pictures", "v2"));
  base.tracks[2]!.clips.push(
    makeMediaClip("slides", 0, 6, 10, { id: "slides" }), makeMediaClip("still", 3, 7, 40, { id: "held", freezeFrame: true }),
    makeMediaClip("slides", 20, 26, 60, { id: "back", reverse: true }), makeMediaClip("slides", 30, 38, 80, { id: "fast", speed: 2 }));
  return decoded({ ...base, version: "v0" });
}

/** The same choices every run. */
function dice(seed: number) {
  return (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 * below;
  };
}

/** A history of saves, each made from the one before it. */
function history(seed: number, saves: number): Timeline[] {
  const roll = dice(seed), versions = [interview()];
  while (versions.length <= saves) {
    const before = versions.at(-1)!, clips = before.tracks.flatMap(t => t.clips), clip = clips[Math.floor(roll(clips.length))]!;
    const at = roll(timelineDuration(before) - 4) + 1;
    const op: TimelineOp = [
      { op: "rippleDelete", start: at, end: at + 0.2 + roll(3) },
      { op: "splitClip", clipId: clip.id, at: clip.timelineIn + 0.5, newClipId: `split${versions.length}` },
      { op: "updateClip", clipId: clip.id, patch: { volume: roll(2) } },
      { op: "moveClip", clipId: clip.id, timelineIn: clip.timelineIn + roll(0.5) },
      { op: "removeClip", clipId: clip.id },
      { op: "addClip", trackId: "v2", clip: makeMediaClip("camera", at, at + 2, at, { id: `again${versions.length}` }) },
      { op: "addMarker", marker: { id: `m${versions.length}`, kind: "note", text: "Look", time: at, resolved: false } },
      { op: "updateClip", clipId: clip.id, patch: { enabled: roll(2) > 1 } },
    ][Math.floor(roll(8))] as TimelineOp;
    let after: Timeline;
    try { after = applyOps(before, [op]); } catch { continue; }
    versions.push({ ...after, version: `v${versions.length}`, parent: before.version });
  }
  return versions.map(decoded);
}

const share = (versions: readonly Timeline[]) => {
  let prior: Timeline | undefined;
  return versions.map(v => prior = settle(shareUnchanged(prior, decoded(v)).timeline));
};

describe("a settled version", () => {
  it("is worked out once for each question, and one that can still change every time", () => {
    const work = vi.fn(() => []);
    const open = interview(), saved = settle(interview());
    expect([isSettled(open), isSettled(saved)]).toEqual([false, true]);
    for (let i = 0; i < 2; i++) reading(open, "q", work);
    expect(work).toHaveBeenCalledTimes(2);
    expect(reading(saved, "q", work)).toBe(reading(saved, "q", work));
    reading(saved, "another", work);
    expect(work).toHaveBeenCalledTimes(4);
  });

  it("keeps what a save did for the version it was made from alone", () => {
    const [before, after, later] = share(history(1, 2)) as [Timeline, Timeline, Timeline];
    const work = vi.fn(() => ({}));
    expect(readingBetween(before, after, "q", work)).toBe(readingBetween(before, after, "q", work));
    readingBetween(after, before, "q", work);
    readingBetween(after, before, "q", work);
    expect(work).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 2; i++) readingBetween(before, later, "q", work);
    expect(work).toHaveBeenCalledTimes(4);
  });

  it.each([1, 2, 3, 4, 5])("answers as a version decoded on its own does (history %i)", seed => {
    const plain = history(seed, 12), shared = share(plain);
    const times = [0, 0.01, 9.98, 10, 19.99, 20, 33.3, 40, 41.5, 55.2, 59.9, 60, 61, 79.9, 90, 100, 139, NaN];
    // The second round reads what the first left.
    for (let round = 0; round < 2; round++) for (let i = 0; i < plain.length; i++) {
      expect(shared[i]).toEqual(plain[i]);
      expect(timelineDuration(shared[i]!)).toBe(timelineDuration(plain[i]!));
      const offsets = (tl: Timeline) => [...pictureSyncOffsets(tl)].map(([clip, by]) => [clip.id, by]);
      expect(offsets(shared[i]!)).toEqual(offsets(plain[i]!));
      for (let j = Math.max(0, i - 3); j < plain.length; j++) {
        const was = [plain[i]!, plain[j]!] as const, now = [shared[i]!, shared[j]!] as const;
        const map = makeTimeMap(...was, FPS), again = makeTimeMap(...now, FPS);
        for (const t of times) for (const side of [undefined, "left", "right"] as const) expect(again(t, side)).toEqual(map(t, side));
        for (const read of [removedJoins, replacedStretches, unplayedRanges, bulkSweepOnly] as const) {
          const found = read(...now, FPS), wanted = read(...was, FPS);
          expect(found).toEqual(wanted);
          // A caller can change what it was given.
          if (Array.isArray(found)) for (const item of found) for (const key of Object.keys(item)) delete (item as unknown as Record<string, unknown>)[key];
          expect(read(...now, FPS)).toEqual(wanted);
        }
      }
    }
  });
});

describe("sharing what two versions have in common", () => {
  it("holds each clip and track once, and says how many clips are the version's own", () => {
    const before = interview();
    const after = decoded(applyOps(before, [{ op: "updateClip", clipId: "slides", patch: { volume: 0.5 } }]));
    const { timeline, own } = shareUnchanged(before, after);
    expect(timeline).toEqual(after);
    expect(own).toBe(1);
    expect(timeline.tracks[0]).toBe(before.tracks[0]);
    expect(timeline.tracks[2]).not.toBe(before.tracks[2]);
    expect(timeline.tracks[2]!.clips.map((clip, i) => clip === before.tracks[2]!.clips[i])).toEqual([false, true, true, true]);
    // The lists stay its own: what reads whether two versions are the same one goes by them.
    expect(timeline.tracks).not.toBe(before.tracks);
    expect(shareUnchanged(undefined, after)).toEqual({ timeline: after, own: after.tracks.flatMap(t => t.clips).length });
  });

  it("takes nothing that is written another way", () => {
    const before = interview(), after = decoded(before);
    const [clip] = after.tracks[2]!.clips;
    // The same values with their fields in another order would be sent back in another order too.
    after.tracks[2]!.clips[0] = Object.fromEntries(Object.entries(clip!).reverse()) as unknown as MediaClip;
    after.tracks[0]!.name = "Camera";
    const { timeline, own } = shareUnchanged(before, after);
    expect(JSON.stringify(timeline)).toBe(JSON.stringify(after));
    expect(own).toBe(1);
    expect(timeline.tracks[0]).not.toBe(before.tracks[0]);
    expect(timeline.tracks[0]!.clips[0]).toBe(before.tracks[0]!.clips[0]);
  });

  it("matches a repeated id one clip at a time", () => {
    const before = interview();
    before.tracks[2]!.clips.push({ ...before.tracks[2]!.clips[0]!, timelineIn: 90 } as MediaClip);
    const after = decoded(before);
    expect(shareUnchanged(before, after).timeline).toEqual(after);
    after.tracks[2]!.clips.push(JSON.parse(JSON.stringify(after.tracks[2]!.clips[4])) as MediaClip);
    const { timeline } = shareUnchanged(before, after);
    expect(timeline).toEqual(after);
    expect(new Set(timeline.tracks[2]!.clips).size).toBe(6);
  });
});
