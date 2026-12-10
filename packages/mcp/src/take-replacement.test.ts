import { describe, expect, it } from "vitest";
import { applyOps, clipDuration, emptyTimeline, MediaAsset, MediaClip, type TranscriptWord } from "@scarlet/timeline";
import { planTakeReplacement } from "./take-replacement.js";

const take = (id: string, duration = 20) => MediaAsset.parse({ id, path: id, name: id, kind: "audio", duration });
const clip = (id: string, opts: Partial<MediaClip> = {}) => MediaClip.parse({
  id, kind: "media", mediaId: "old", timelineIn: 5, sourceIn: 0, sourceOut: 2, ...opts,
});
const words = (text: string, at = 0, step = 1): TranscriptWord[] => text.split(" ").map((word, i) =>
  ({ text: word, start: at + i * step, end: at + (i + 1) * step }));
const plan = (clips: MediaClip[], from?: TranscriptWord[], to?: TranscriptWord[], next = take("new")) =>
  planTakeReplacement(clips, take("old"), next, from && to ? { from, to } : undefined);

describe("replacing a take", () => {
  it("keeps cut positions, trims, fades, levels and animation when a sentence moves and changes length", () => {
    const original = clip("c", { speed: 1.25, audioFadeIn: 0.15, volume: 0.5, volumeKeyframes: [{ time: 0, db: -3, ease: "linear" }] });
    const before = emptyTimeline("p");
    before.tracks[1]!.clips.push(original);
    const result = plan([original], words("Hello WORLD."), words("intro hello, world!", 2, 1.5));
    expect(result.unmatched).toEqual([]);
    const changed = applyOps(before, result.ops).tracks[1]!.clips[0]!;
    expect(changed).toEqual({ ...original, mediaId: "new", sourceIn: 3.5, sourceOut: 6.5, speed: 1.875 });
    expect(clipDuration(changed)).toBeCloseTo(clipDuration(original));
    expect(original.mediaId).toBe("old");
  });

  it("maps a corrected word between unique phrases, without treating a rewritten passage as the same line", () => {
    const line = words("brush the blue paint onto canvas");
    const original = clip("c", { sourceOut: 6 });
    const corrected = plan([original], line, words("now brush the dark blue paint onto canvas", 0, 0.5));
    expect(corrected.matched).toMatchObject([{ clipId: "c", sourceIn: 0.5, sourceOut: 4 }]);
    expect(plan([original], line, words("brush the entire new image onto canvas")).ops).toHaveLength(0);
  });

  it("leaves uncertain words, silent clips and incomplete takes on the original", () => {
    const a = clip("a"), b = clip("b", { sourceIn: 3, sourceOut: 4 });
    const result = plan([a, b], words("take two"), words("take two take two"));
    expect(result.ops).toEqual([]);
    expect(result.unmatched).toEqual([{ clipId: "a", reason: expect.stringMatching(/more than once/) },
      { clipId: "b", reason: expect.stringMatching(/No words/) }]);
    expect(plan([a], words("take two take two"), words("take two")).ops).toEqual([]);
    expect(plan([a], words("take two"), words("take two"), take("short", 1)).ops).toEqual([]);
  });

  it("keeps a partial word and limits room tone at the neighboring word", () => {
    const result = plan([clip("trim", { sourceIn: 0.25, sourceOut: 2.5 })],
      words("hello there"), words("hello there now", 2, 2));
    expect(result.matched[0]).toMatchObject({ sourceIn: 2.5, sourceOut: 6 });
  });

  it("checks the whole line even when the difference comes after forty words", () => {
    const text = Array.from({ length: 45 }, (_, i) => "word" + i).join(" ");
    const result = plan([clip("long", { sourceOut: 9 })], words(text, 0, 0.2),
      words(text.replace("word44", "wrong") + " " + text, 0, 0.2));
    expect(result.matched[0]).toMatchObject({ sourceIn: 9, sourceOut: 18 });
  });

  it("keeps fixed offsets and speed ramps, skipping ranges or streams missing on the new take", () => {
    const ramp = clip("ramp", { enabled: false, speedKeyframes: [{ speed: 2, time: 0, ease: "hold" }] });
    const result = plan([ramp, clip("tail", { sourceOut: 12 }), clip("track", { audioTrack: 1 })],
      undefined, undefined, take("short", 4));
    expect(result.ops).toEqual([{ op: "updateClip", clipId: "ramp", patch: { mediaId: "short" } }]);
    expect(result.unmatched.map(c => c.clipId)).toEqual(["tail", "track"]);
    expect(plan([ramp], words("take two"), words("take two")).ops).toEqual([]);
  });

  it("only needs the held frame in the new recording for a freeze", () => {
    const freeze = clip("freeze", { sourceIn: 1, sourceOut: 8, freezeFrame: true });
    expect(plan([freeze], undefined, undefined, take("new", 3)).matched).toHaveLength(1);
    expect(plan([freeze], undefined, undefined, take("new", 1)).matched).toHaveLength(0);
  });
});
