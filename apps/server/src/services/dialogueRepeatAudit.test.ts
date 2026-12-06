import { describe, expect, it } from "vitest";
import { restarts } from "./dialogueRepeatAudit.js";

type Word = Parameters<typeof restarts>[0][number];

function word(said: string, start: number, end: number, clip: string, source = start): Word {
  const text = said.toLowerCase().replace(/[^a-z0-9']+/g, "");
  return {
    text,
    said,
    source,
    sourceEnd: source + (end - start),
    mediaId: "m1",
    track: "a1",
    clip,
    clipStart: 0,
    clipEnd: 60,
    start,
    end,
  };
}

describe("restarts across cut joins", () => {
  it("catches identical single doubled words across a cut join including short function words", () => {
    const spoken = [
      word("what", 1.0, 1.2, "c1"),
      word("is", 1.25, 1.4, "c1"),
      word("is", 1.45, 1.6, "c2", 8.0),
      word("happening", 1.65, 2.0, "c2", 8.2),
      word("now,", 3.0, 3.2, "c2", 9.5),
      word("now", 3.25, 3.45, "c3", 15.0),
      word("so", 4.0, 4.15, "c3", 15.7),
      word("so", 4.2, 4.35, "c4", 22.0),
      word("that", 5.0, 5.15, "c4", 22.8),
      word("that", 5.2, 5.35, "c5", 30.0),
    ];
    const found = restarts(spoken);
    expect(found.map(f => ({ phrase: f.phrase, atJoin: f.atJoin, secondPhrase: f.secondPhrase }))).toEqual([
      { phrase: "is", atJoin: true, secondPhrase: undefined },
      { phrase: "now,", atJoin: true, secondPhrase: undefined },
      { phrase: "so", atJoin: true, secondPhrase: undefined },
      { phrase: "that", atJoin: true, secondPhrase: undefined },
    ]);
  });

  it("ignores ordinary sentence breaks across a cut and continuous splits with nothing cut (e.g. a punch-in)", () => {
    const spoken = [
      // Sentence break across a cut ("Thank you. || You know…"): must NOT flag.
      word("Thank", 0.5, 0.9, "c1", 0.5),
      word("you.", 1.0, 1.2, "c1", 1.0),
      word("You", 1.28, 1.5, "c2", 9.0),
      word("know", 1.55, 1.8, "c2", 9.27),
      // Continuous clip split with nothing cut (clipSourceOut === next clipSourceIn): must NOT flag.
      { ...word("that", 3.0, 3.15, "c2", 10.72), clipSourceIn: 9.0, clipSourceOut: 10.9 },
      { ...word("that", 3.2, 3.35, "c3", 10.92), clipSourceIn: 10.9, clipSourceOut: 15.0 },
      // Inside one unbroken clip: must NOT flag.
      word("had", 5.0, 5.15, "c3", 12.72),
      word("had", 5.2, 5.35, "c3", 12.92),
    ];
    expect(restarts(spoken)).toEqual([]);
  });

  it("keeps stem/prefix join overlap detection for mid-sentence splices and ignores sentence-closing stem overlaps", () => {
    const spoken = [
      word("flying", 1.0, 1.3, "c1"),
      word("cars,", 1.35, 1.6, "c1"),
      word("car", 1.65, 1.85, "c2", 5.0),
      word("models.", 6.0, 6.3, "c2", 9.3),
      word("Model", 6.4, 6.6, "c3", 15.0),
    ];
    const found = restarts(spoken);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ phrase: "cars,", secondPhrase: "car", atJoin: true });
  });
});
