import { describe, expect, it } from "vitest";
import { makeMediaClip } from "@scarlet/timeline";
import { pieceMargins, shortPiecesBetweenCuts } from "./shortPieces.js";

describe("dialogue between two cuts", () => {
  const left = makeMediaClip("mic", 0, 3, 0);
  const first = makeMediaClip("mic", 5, 5.3, 3);
  const last = makeMediaClip("mic", 5.3, 5.8, 3.3);
  const right = makeMediaClip("mic", 7, 8, 3.8);

  it("counts contiguous splits once and respects playback length and gaps", () => {
    const clips = [last, right, left, first];
    expect([...shortPiecesBetweenCuts(clips, 1)]).toMatchObject([{ from: 3, to: 3.8, run: [first, last] }]);
    expect([...shortPiecesBetweenCuts(clips, .8)]).toEqual([]);
    expect([...shortPiecesBetweenCuts([left, first, last, { ...right, timelineIn: 4 }], 1)]).toEqual([]);
    expect([...shortPiecesBetweenCuts([left, first, last, { ...right, mediaId: "other" }], 1)]).toEqual([]);
    expect(clips[0]).toBe(last);
  });

  it("reports the editable join times even when two audio fades together hide a short shot", () => {
    const clips = [
      { ...makeMediaClip("mic", 0, 3.04, 0), audioFadeOut: .08 },
      { ...makeMediaClip("mic", 5.96, 7, 2.96), audioFadeIn: .08, audioFadeOut: .08 },
      { ...makeMediaClip("mic", 8.96, 10, 3.92), audioFadeIn: .08 },
    ];
    const original = structuredClone(clips);
    const pieces = [...shortPiecesBetweenCuts(clips, 1)];
    expect(pieces).toHaveLength(1);
    expect(pieces[0]!.from).toBeCloseTo(3);
    expect(pieces[0]!.to).toBeCloseTo(3.96);
    expect(pieces[0]!.source).toEqual({ start: 6, end: 6.96 });
    expect(clips).toEqual(original);
    // An overlap alone doesn't imply that either end belongs at its midpoint.
    expect([...shortPiecesBetweenCuts(clips.map(c => ({ ...c, audioFadeIn: 0 })), 1)]).toEqual([]);
  });

  it("distinguishes a wordless cut from unavailable evidence and measures room in playback seconds", () => {
    const shot = { ...first, sourceOut: 6.6, speed: 2 };
    const [piece] = shortPiecesBetweenCuts([left, shot, right], 1);
    const round = (n: number) => Math.round(n * 100) / 100;
    expect(pieceMargins(piece!, undefined, () => false, round)).toEqual({ cutBefore: 2, cutAfter: .4 });
    expect(pieceMargins(piece!, [
      { text: "take", start: 3.4, end: 4.5 }, { text: "[beat]", start: 4.7, end: 5 },
    ], text => text.startsWith("["), round)).toEqual({
      cutBefore: 2, cutAfter: .4, removedBefore: "take", silenceBefore: .25, silenceAfter: .2,
    });
  });
});
