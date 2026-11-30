import { describe, expect, it } from "vitest";
import { hearJoin, joinSides, sentenceWords, silencesLeft, type Heard, type JoinSide } from "./dialogueRepeatAudit.js";

const side = (over: Partial<JoinSide>): JoinSide => ({ mediaId: "mic", clipId: "a", trackId: "A1", timelineStart: 0, timelineEnd: 10,
  source: { start: 0, end: 10 }, heard: [], said: [], ...over });

describe("hearing a join", () => {
  it("hears a kept word the cut goes through", () => {
    // “…subscription” cut at 9.2 s while the word runs to 9.5 s: the sound up to the edge reads “subscrip”.
    const out = side({ source: { start: 0, end: 9.2 }, timelineEnd: 9.2,
      said: [{ text: "my", start: 8.3, end: 8.5 }, { text: "subscription.", start: 8.6, end: 9.5 }],
      heard: [{ text: "my", start: 8.3, end: 8.48 }, { text: "subscrip", start: 8.6, end: 9.2 }] });
    const inn = side({ clipId: "b", timelineStart: 9.2, source: { start: 12, end: 20 },
      said: [{ text: "I", start: 12.2, end: 12.3 }], heard: [{ text: "i", start: 12.2, end: 12.3 }] });
    expect(hearJoin(out, inn)).toEqual([{ at: 9.2, mediaId: "mic", side: "out", issue: "clipped", heard: "subscrip", expected: "subscription.", source: 8.6 }]);
  });

  it("hears a leftover of the removed take the transcript has no word for", () => {
    const out = side({ source: { start: 0, end: 9.7 }, timelineEnd: 9.7,
      said: [{ text: "subscription.", start: 8.6, end: 9.4 }],
      heard: [{ text: "subscription", start: 8.6, end: 9.4 }, { text: "k", start: 9.55, end: 9.68 }] });
    const inn = side({ clipId: "b", timelineStart: 9.7, source: { start: 12, end: 20 },
      said: [{ text: "I", start: 12.2, end: 12.3 }], heard: [{ text: "i", start: 12.2, end: 12.3 }] });
    expect(hearJoin(out, inn)).toMatchObject([{ side: "out", issue: "fragment", heard: "k", keptWord: "subscription.", keptWordAt: 9.4 }]);
  });

  it("hears a sound before the first kept word as a fragment beside that word, not as the word cut short", () => {
    // The part after the join starts on a sigh, read as letters, a second and a half before “This”.
    const out = side({ source: { start: 0, end: 4.1 }, timelineEnd: 4.1, said: [{ text: "good.", start: 3.9, end: 4.1 }], heard: [{ text: "good", start: 3.9, end: 4.1 }] });
    const inn = side({ clipId: "b", timelineStart: 4.1, source: { start: 4.89, end: 9 },
      said: [{ text: "This", start: 6.26, end: 6.58 }], heard: [{ text: "hs", start: 4.85, end: 5.2 }, { text: "this", start: 6.26, end: 6.58 }] });
    const [found] = hearJoin(out, inn);
    expect(found).toEqual({ at: 4.1, mediaId: "mic", side: "in", issue: "fragment", heard: "hs", keptWord: "This", keptWordAt: 6.26, source: 4.85 });
    expect(found).not.toHaveProperty("expected");
  });

  it("passes a clean join, and a word the reader spells a little differently", () => {
    const out = side({ source: { start: 0, end: 9.6 }, timelineEnd: 9.6, said: [{ text: "Kimi", start: 8.6, end: 9.4 }], heard: [{ text: "kimmy", start: 8.6, end: 9.4 }] });
    const inn = side({ clipId: "b", timelineStart: 9.6, source: { start: 12, end: 20 },
      said: [{ text: "downloaded", start: 12.1, end: 12.6 }], heard: [{ text: "downlowded", start: 12.1, end: 12.6 }] });
    expect(hearJoin(out, inn)).toEqual([]);
  });

  it("pairs the parts that meet on a track, not a split that plays on", () => {
    const a = side({ timelineEnd: 5, source: { start: 0, end: 5 } });
    const b = side({ clipId: "b", timelineStart: 5, timelineEnd: 8, source: { start: 7, end: 10 } });
    const split = side({ clipId: "c", timelineStart: 8, timelineEnd: 9, source: { start: 10, end: 11 } });
    expect(joinSides([split, b, a]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["a", "b"]]);
  });

  it("pairs a piece handed from one track to the next, but not across a microphone that plays on", () => {
    // The sponsor read sits on a second track, laid there for a crossfade, and the sign-off follows it on the first.
    const before = side({ clipId: "before", timelineEnd: 5, source: { start: 0, end: 5 } });
    const sponsor = side({ clipId: "sponsor", trackId: "A2", timelineStart: 4.97, timelineEnd: 12, source: { start: 300, end: 307 } });
    const signOff = side({ clipId: "signOff", timelineStart: 11.97, timelineEnd: 20, source: { start: 200, end: 208 } });
    expect(joinSides([signOff, sponsor, before]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["before", "sponsor"], ["sponsor", "signOff"]]);
    // A second microphone playing the whole time hands nothing off: each track's joins are its own.
    const guest = side({ clipId: "guest", trackId: "A3", timelineStart: 0, timelineEnd: 20, mediaId: "guestMic" });
    expect(joinSides([before, sponsor, signOff, guest])).toEqual([]);
  });
});

describe("the words a join reads its sentences by", () => {
  it("takes what the scan heard where it read the recording, with the transcript's index of the same word", () => {
    // The aligner squeezed the burst of retakes late; the scan placed them where they were said.
    const transcript = [
      { text: "good.", start: 10, end: 10.4, index: 0, endsSentence: true },
      { text: "systems.", start: 20.4, end: 20.88, index: 1, endsSentence: true },
      { text: "lot", start: 20.88, end: 20.92, index: 2 },
      { text: "rethought.", start: 26, end: 26.5, index: 3, endsSentence: true },
    ];
    const scan = { covered: [{ start: 15, end: 30 }], words: [
      { text: "systems", start: 20.4, end: 20.86 }, { text: "that", start: 20.88, end: 21 }, { text: "rethought.", start: 23.58, end: 24.9 }] };
    expect(sentenceWords(transcript, scan)).toEqual([
      { text: "good.", start: 10, end: 10.4, index: 0, endsSentence: true },
      { text: "systems", start: 20.4, end: 20.86, index: 1, endsSentence: false },
      { text: "that", start: 20.88, end: 21, index: 2, endsSentence: false },
      { text: "rethought.", start: 23.58, end: 24.9, index: 3, endsSentence: true },
    ]);
    expect(sentenceWords(transcript)).toEqual(transcript);
  });
});

describe("silences left in the edit", () => {
  const word = (said: string, start: number, end: number, offset = 100): Heard => ({
    text: said.toLowerCase().replace(/[^a-z0-9]/g, ""),
    said,
    start,
    end,
    source: start + offset,
    sourceEnd: end + offset,
    mediaId: "mic",
    clip: "c1",
    track: "A1",
    clipStart: 0,
    clipEnd: 60,
  });

  it("does not fabricate a silence inside a long multi-syllable word confirmed by acoustic speech", () => {
    // "CIRG.org." spans 2.27 s (6 syllables) and is followed 0.65 s later by "It".
    const spoken = [word("CIRG.org.", 10.0, 12.27), word("It", 12.92, 13.1)];
    const acoustic = [
      word("c", 10.04, 10.2), word("i", 10.26, 10.4), word("r", 10.44, 10.62),
      word("g", 10.68, 10.9), word("dot", 11.05, 11.48), word("org", 11.72, 12.18),
      word("it", 12.92, 13.1),
    ];
    expect(silencesLeft(spoken, 1.0, acoustic)).toEqual([]);
    // If a real pause follows "CIRG.org.", the reported silence starts after "org", not at start + 1.5 s.
    const withRealPause = [word("CIRG.org.", 10.0, 12.27), word("It", 13.5, 13.7)];
    expect(silencesLeft(withRealPause, 1.0, acoustic)).toMatchObject([
      { start: 12.18, end: 13.5, seconds: 1.32, source: 112.18, after: "CIRG.org.", before: "It" },
    ]);
  });

  it("still catches a real silence hidden inside a stretched word timing with no acoustic speech past 1.5 s", () => {
    // Whisper stretched "you." over 5 s of dead air while speech ended at 10.4 s.
    const spoken = [word("you.", 10.0, 15.0), word("Next", 15.2, 15.5)];
    const acoustic = [word("you", 10.0, 10.4), word("next", 15.2, 15.5)];
    expect(silencesLeft(spoken, 1.0, acoustic)).toMatchObject([
      { start: 11.5, end: 15.2, seconds: 3.7, source: 111.5, after: "you.", before: "Next" },
    ]);
    // A stray acoustic word after a silence >= from inside the stretched token does not erase that silence.
    const withLateStray = [word("you", 10.0, 10.4), word("uh", 14.5, 14.7), word("next", 15.2, 15.5)];
    expect(silencesLeft(spoken, 1.0, withLateStray)).toMatchObject([
      { start: 11.5, end: 15.2, seconds: 3.7, source: 111.5, after: "you.", before: "Next" },
    ]);
  });
});
