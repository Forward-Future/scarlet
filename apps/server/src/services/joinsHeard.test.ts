import { describe, expect, it } from "vitest";
import { ClosingLeftover } from "@scarlet/shared";
import type { Timeline } from "@scarlet/timeline";
import { heardJoins, listenWindows, sameJoin, versionJoins } from "./joinsHeard.js";
import { leftovers } from "./passRepeats.js";

const clip = (id: string, timelineIn: number, sourceIn: number, sourceOut: number) =>
  ({ id, kind: "media", mediaId: "cam", timelineIn, sourceIn, sourceOut }) as const;
const tl = (version: string, clips: ReturnType<typeof clip>[]) =>
  ({ version, tracks: [{ id: "v1", kind: "video", name: "V1", muted: false, hidden: false, clips }], markers: [] }) as unknown as Timeline;

// Two cuts: 0–10 s and 20–30 s of the recording, then 40–50 s.
const v1 = tl("v1", [clip("a", 0, 0, 10), clip("b", 10, 20, 30), clip("c", 20, 40, 50)]);
// A later cut took 20–25 s out of the middle clip: the first join moved nowhere, a new one was made at 15 s.
const v2 = tl("v2", [clip("a", 0, 0, 10), clip("b1", 10, 25, 30), clip("c", 15, 40, 50)]);

describe("joins heard", () => {
  const heardIn = (stretches: Parameters<typeof heardJoins>[0], on: Timeline, versions = [v1, v2]) => {
    const heard = heardJoins(stretches, v => versions.find(t => t.version === v));
    return versionJoins(on).filter(j => heard(j.join)).map(j => j.at);
  };

  it("knows a join by what meets there, whatever the version", () => {
    expect(versionJoins(v1).map(j => j.at)).toEqual([10, 20]);
    expect(versionJoins(v2).map(j => [j.join.out.source, j.join.in.source])).toEqual([[10, 25], [30, 40]]);
    expect(sameJoin(versionJoins(v1)[1]!.join, versionJoins(v2)[1]!.join)).toBe(true);
    expect(sameJoin(versionJoins(v1)[0]!.join, versionJoins(v2)[0]!.join)).toBe(false);
  });

  it("counts a join heard only with sound either side, and a join a later cut made as new", () => {
    // Heard 5–20.3 s of v1: the join at 10 s whole; the one at 20 s with too little after it.
    expect(heardIn([{ version: "v1", from: 5, to: 20.3 }], v1)).toEqual([10]);
    // Heard all of v1: on v2 the join at 15 s is the same join (30 s meets 40 s); the one at 10 s is new.
    expect(heardIn([{ version: "v1", from: 0, to: 30 }], v2)).toEqual([15]);
  });

  // Every join of the 2026-12-19 edit was softened by a frame a side, and 105 of 122 came back as not heard.
  it("keeps a join heard when it is only softened, and asks again when a fade plays more or an edge moves", () => {
    const all = [{ version: "v1", from: 0, to: 30 }];
    const faded = (half: number) => tl("v3", [clip("a", 0, 0, 10 + half), clip("b", 10 - half, 20 - half, 30 + half), clip("c", 20 - half, 40 - half, 50)]);
    expect(heardIn(all, faded(0.0335), [v1])).toEqual([10, 20]);
    expect(heardIn(all, faded(0.15), [v1])).toEqual([]);
    // One edge a frame further on, with no crossfade: a new cut.
    expect(heardIn(all, tl("v4", [clip("a", 0, 0, 10.033), clip("b", 10.033, 20, 30), clip("c", 20.033, 40, 50)]), [v1])).toEqual([20.033]);
    // Slowed footage plays its fade over more of the timeline than of the recording.
    const slow = (half: number) => tl("v5", [{ ...clip("a", 0, 0, 10 + half / 2), speed: 0.5 }, clip("b", 20 - half, 20 - half, 30)] as never);
    expect(heardIn([{ version: "v5", from: 0, to: 30 }], { ...slow(0.03), version: "v6" } as Timeline, [slow(0)])).toEqual([20]);
  });

  it("groups the joins left into passages that fit one listen", () => {
    expect(listenWindows([10, 20, 70, 71], 60, 100)).toEqual([{ from: 8.5, to: 21.5, joins: 2 }, { from: 68.5, to: 72.5, joins: 2 }]);
    expect(listenWindows([1, 7], 8, 10)).toEqual([{ from: 0, to: 2.5, joins: 1 }, { from: 5.5, to: 8.5, joins: 1 }]);
  });
});

describe("closing-check leftovers", () => {
  it("says each finding in a line, in time order", () => {
    const left = leftovers({
      repeats: [{ id: "r1", phrase: "we strongly", first: { start: 30, end: 31 }, second: { start: 31.5, end: 32.4 } }],
      silences: [], shortPieces: [], quietPhrases: [],
      fragments: [{ id: "f1", at: 5, before: "Not something that the", after: "NSA says" }],
      readBack: [], slips: [{ id: "s1", at: 40, heard: "the big bomb dropped. All— the major labs", source: { start: 90, end: 90.2 } }], pictures: [{ id: "p1", kind: "underCover", from: 50, to: 52 }],
      joins: [{ at: 12, side: "in", issue: "clipped", heard: "antum", expected: "Quantum" }],
    });
    expect(left.map(l => [l.id, l.start, l.what])).toEqual([
      ["f1", 4, "A sentence is divided at the cut: “Not something that the ‖ NSA says”"],
      ["join-12-in", 11.5, "A word sounds cut off at the cut: “antum” where “Quantum” is said"],
      ["r1", 30, "Plays twice: “we strongly”"],
      ["s1", 40, "A word breaks off: “the big bomb dropped. All— the major labs”"],
      ["p1", 50, "Part of the picture is hidden under an inset"],
    ]);
  });

  it("says what an inset hides: words read aloud, then text, then anything else", () => {
    const said = (evidence: Record<string, unknown>) => leftovers({ repeats: [], silences: [], shortPieces: [], quietPhrases: [], fragments: [], readBack: [], slips: [], joins: [],
      pictures: [{ id: "p", kind: "underCover", from: 1, to: 2, ...evidence }] })[0]!.what;
    expect(said({ reads: [{ from: 1, to: 2, said: "a joint statement", underCover: 40 }], lines: ["A joint statement from"] })).toBe("Words read aloud are hidden under an inset: “a joint statement”");
    expect(said({ lines: ["$0.20 / MTok"] })).toBe("Text is hidden under an inset: “$0.20 / MTok”");
    expect(said({ coverHides: [{ box: [93.8, 63.9, 100, 75], hidden: 44 }] })).toBe("Part of the picture is hidden under an inset");
  });

  it("clamps padded leftover start times at zero in the opening second", () => {
    const left = leftovers({
      repeats: [], silences: [], shortPieces: [], quietPhrases: [], slips: [], pictures: [],
      joins: [{ at: 0.2, side: "in", issue: "clipped", heard: "el", expected: "Hello" }],
      readBack: [{ id: "rb1", at: 0.4, heard: "um", expected: "well" }],
      fragments: [{ id: "f1", at: 0.8, before: "We", after: "started" }],
    });
    expect(left.map(l => [l.id, l.start, l.end])).toEqual([
      ["join-0.2-in", 0, 0.7],
      ["rb1", 0, 1.4],
      ["f1", 0, 1.8],
    ]);
    for (const item of left) expect(() => ClosingLeftover.parse(item)).not.toThrow();
  });
});
