import { describe, expect, it, vi } from "vitest";
import { emptyTimeline, makeMediaClip, makeTrack, type MediaAsset } from "@scarlet/timeline";
import { changedInserts, graphicChecks, insertCues, insertFrames, visualWords } from "./visual-cues.js";

const media: MediaAsset[] = [
  { id: "card", name: "Plan", kind: "graphic", path: "card.mov" },
  { id: "recording", name: "Screen", kind: "video", path: "screen.mov" },
  { id: "camera", name: "Host", kind: "video", path: "camera.mov" },
];
function scene() {
  const tl = emptyTimeline("test");
  tl.version = "saved";
  tl.tracks[0]!.clips = [makeMediaClip("camera", 60, 66, 0, { speed: 2 }), makeMediaClip("camera", 80, 84, 3)];
  tl.tracks[1]!.muted = true;
  tl.tracks[1]!.clips = [makeMediaClip("muted", 0, 9, 0)];
  const screen = makeTrack("video", "Screen");
  screen.clips = [makeMediaClip("recording", 100, 112, 0, { opacity: 0, volume: 0, speed: 2 })];
  const cards = makeTrack("video", "Cards");
  cards.clips = [makeMediaClip("card", 1, 5, 1, { speed: 2, volume: 0, id: "quote" })];
  tl.tracks.push(screen, cards);
  const read = vi.fn(async () => [
    { text: "Notice", start: 60, end: 61 }, { text: "the", start: 62, end: 63 },
    { text: "delay", start: 64, end: 65 }, { text: "discarded", start: 72, end: 73 },
    { text: "of", start: 80.01, end: 80.2 }, { text: "four", start: 80.3, end: 80.7 }, { text: "days.", start: 81, end: 81.6 },
  ]);
  return { tl, read, cards };
}

describe("checking pictures against the saved narration", () => {
  it("shows a reading continuing past a retimed graphic, and the parked recording's matching frame", async () => {
    const { tl, read } = scene();
    expect(await insertCues(null, tl, media, read)).toEqual({ version: "saved", inserts: [{
      clip: "quote", kind: "graphic", name: "Plan", from: 1, to: 3, before: "Notice", during: "the delay", after: "of four days.",
      hiddenRecording: { mediaId: "recording", sourceTime: 104 },
    }] });
    expect(read.mock.calls).toEqual([["camera", false]]);
  });

  it("pairs each preview sample with its timeline words across a cut", async () => {
    const { tl, read } = scene();
    const words = await visualWords(tl, [{ from: 1, to: 3 }], read);
    expect(graphicChecks(words, 1, 2, [.1, 1.9])).toMatchObject({
      samples: [{ at: 1.1, words: "Notice the delay" }, { at: 2.9, words: "delay of four" }],
    });
  });

  it("shows the start and payoff of a demo and samples across large batches", () => {
    const demo = { kind: "video" as const, from: 12, to: 16 };
    expect(insertFrames([demo]).map(p => p.at)).toEqual([12.1, 14, 15.9]);
    const batch = Array.from({ length: 51 }, (_, i) => ({ ...demo, from: i * 4, to: i * 4 + 4 }));
    expect(insertFrames(batch).map(p => p.at)).toEqual([2, 42, 82, 122, 162, 202]);
  });

  it("reports an insert that moved or became visible, and ignores hidden, disabled or unchanged layers", async () => {
    const { tl, read, cards } = scene();
    const old = structuredClone(tl);
    expect(await insertCues(old, tl, media, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    cards.clips[0]!.timelineIn = 2;
    expect(changedInserts(old, tl, media)).toMatchObject([{ from: 2, to: 4 }]);
    cards.hidden = true;
    expect(changedInserts(old, tl, media)).toEqual([]);
    cards.hidden = false;
    cards.clips[0]!.enabled = false;
    expect(changedInserts(old, tl, media)).toEqual([]);
    cards.clips[0] = makeMediaClip("recording", 5, 8, 2, { volume: 0 });
    expect(changedInserts(old, tl, media)).toMatchObject([{ name: "Screen", from: 2, to: 5 }]);
    expect(await insertCues(old, tl, media, async () => null)).toBeUndefined();
  });
});
