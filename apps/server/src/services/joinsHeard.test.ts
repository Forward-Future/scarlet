import { describe, expect, it } from "vitest";
import { ClosingLeftover } from "@scarlet/shared";
import type { Timeline } from "@scarlet/timeline";
import { heardJoinKeys, listenWindows, versionJoins } from "./joinsHeard.js";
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
  it("names each join by what meets there, whatever the version", () => {
    expect(versionJoins(v1).map(j => j.at)).toEqual([10, 20]);
    expect(versionJoins(v2).map(j => j.key)).toEqual(["cam@10.00>cam@25.00", "cam@30.00>cam@40.00"]);
    expect(versionJoins(v1)[1]!.key).toBe(versionJoins(v2)[1]!.key);
  });

  it("counts a join heard only with sound either side, and a join a later cut made as new", () => {
    const read = (v: string) => (v === "v1" ? v1 : v2);
    // Heard 5–20.3 s of v1: the join at 10 s whole; the one at 20 s with too little after it.
    expect([...heardJoinKeys([{ version: "v1", from: 5, to: 20.3 }], read)]).toEqual(["cam@10.00>cam@20.00"]);
    // Heard all of v1: on v2 the join at 15 s is the same join (30 s meets 40 s); the one at 10 s is new.
    const heard = heardJoinKeys([{ version: "v1", from: 0, to: 30 }], read);
    expect(versionJoins(v2).filter(j => !heard.has(j.key)).map(j => j.at)).toEqual([10]);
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
