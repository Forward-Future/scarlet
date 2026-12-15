import { describe, expect, it } from "vitest";
import { applyOps, emptyTimeline } from "@scarlet/timeline";
import { passagesRead, passagesShown, recordingPlaces } from "./reads-shown.js";
import type { ScreenLine } from "./screen-reading.js";
import type { TimelineWord } from "./timeline-perception.js";

// The camera is heard from its 100 s mark. The screen recording runs 2 s ahead of it and is on picture for the first 10 s only.
const cut = () => applyOps(emptyTimeline("p"), [
  { op: "addTrack", track: { id: "cam", kind: "video", name: "Camera", clips: [] } },
  { op: "addTrack", track: { id: "scr", kind: "video", name: "Screen", clips: [] } },
  { op: "addClip", trackId: "cam", clip: { id: "c", kind: "media", mediaId: "camera", sourceIn: 100, sourceOut: 140, timelineIn: 0 } },
  { op: "addClip", trackId: "scr", clip: { id: "s", kind: "media", mediaId: "screen", sourceIn: 102, sourceOut: 112, timelineIn: 0 } },
]);
const said = (text: string, start: number, step = 0.4): TimelineWord[] =>
  text.split(" ").map((word, i) => ({ mediaId: "camera", index: i, text: word, start: start + i * step, end: start + i * step + 0.35 }));

const POST = "do not ignore this do not underestimate it yes we were briefed on something big";
const words = [...said("so he said and I quote", 16), ...said(POST, 20), ...said("which is quite the thing to say", 27)];
const lines: ScreenLine[] = [
  { start: 118, end: 130, text: "Do not ignore this. Do not underestimate it.", box: [0.2, 0.4, 0.7, 0.43] },
  { start: 118, end: 130, text: "Yes, we were briefed on something big.", box: [0.2, 0.44, 0.7, 0.47] },
  { start: 118, end: 130, text: "to say what he thinks", box: [0.2, 0.8, 0.4, 0.82] },
];

describe("recordingPlaces", () => {
  it("follows a recording by the sound it plays in step with, on picture or not", () => {
    const at = recordingPlaces(cut(), ["screen"], new Set(["camera"])).get("screen")!;
    expect(at(5)).toBeCloseTo(107);
    expect(at(22)).toBeCloseTo(124);
  });
  it("goes by the pairing that plays longest, past a cutaway to another moment", () => {
    const tl = applyOps(cut(), [{ op: "addClip", trackId: "scr", clip: { id: "away", kind: "media", mediaId: "screen", sourceIn: 300, sourceOut: 304, timelineIn: 12 } }]);
    const at = recordingPlaces(tl, ["screen"], new Set(["camera"])).get("screen")!;
    expect(at(13)).toBeCloseTo(115);
  });
  it("goes by its own clip where nothing was heard beside it", () => {
    const at = recordingPlaces(cut(), ["camera"], new Set(["camera"])).get("camera")!;
    expect(at(5)).toBeCloseTo(105);
    expect(at(60)).toBeUndefined();
  });
});

describe("what is read aloud, on the finished picture", () => {
  const tl = cut(), passages = passagesRead(words, new Map([["screen", lines]]), recordingPlaces(tl, ["screen"], new Set(["camera"])));

  it("finds a passage read off a recording that isn't on picture, and looks at it from start to end", () => {
    expect(passages).toHaveLength(1);
    expect(passages[0]).toMatchObject({ from: 20, said: POST, mediaId: "screen", source: [122, expect.any(Number)] });
    const { looks, from, to } = passages[0]!;
    expect(looks.length).toBeGreaterThanOrEqual(3);
    expect(looks[0]!).toBeGreaterThan(from);
    expect(looks.at(-1)!).toBeLessThan(to);
  });

  it("keeps the address of the page it was read at", () => {
    const bar = { start: 0, end: 400, text: "social.example.com/post/17", box: [0.2, 0.05, 0.5, 0.07] as [number, number, number, number] };
    const [passage] = passagesRead(words, new Map([["screen", [...lines, bar]]]), recordingPlaces(tl, ["screen"], new Set(["camera"])));
    expect(passage).toMatchObject({ page: "social.example.com/post/17" });
    expect(passagesShown([passage!], words, new Map(passage!.looks.map(t => [t, []])), 16 / 9)).toMatchObject([{ page: "social.example.com/post/17", shown: 0 }]);
  });

  it("says how much of it the viewer can read as it is said, when they can't, and how tall its smallest lines are", () => {
    const [passage] = passages, [first, ...rest] = passage!.looks;
    // The camera alone at first, then the post as a drawn card: smaller, and set on other lines than the page.
    const card = [{ text: "Do not ignore this. Do not", box: [0.55, 0.3, 0.9, 0.325] as const }, { text: "underestimate it. Yes, we were", box: [0.55, 0.34, 0.9, 0.365] as const },
      { text: "briefed on something big.", box: [0.55, 0.38, 0.85, 0.405] as const }].map(l => ({ ...l, box: [...l.box] as [number, number, number, number] }));
    const [shown] = passagesShown(passages, words, new Map([[first!, []], ...rest.map(t => [t, card] as const)]), 16 / 9);
    expect(shown).toMatchObject({ from: 20, shown: Math.round(100 * rest.length / passage!.looks.length), tall: 2.5 });
    expect(shown!.missing).toEqual([[20, expect.closeTo((first! + rest[0]!) / 2, 1)]]);
  });

  it("counts another part of the page as not showing what is said, and leaves out a passage not looked at yet", () => {
    const other = [{ text: "Everything else on the page he posted that day", box: [0.1, 0.1, 0.6, 0.14] as [number, number, number, number] }];
    expect(passagesShown(passages, words, new Map(passages[0]!.looks.map(t => [t, other])), 16 / 9)).toMatchObject([{ shown: 0, missing: [[20, passages[0]!.to]] }]);
    expect(passagesShown(passages, words, new Map(), 16 / 9)).toEqual([]);
  });
});
