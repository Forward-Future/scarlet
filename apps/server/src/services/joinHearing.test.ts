import { describe, expect, it } from "vitest";
import type { MediaClip } from "@scarlet/timeline";
import { hearJoin, joinSides, piecesLeft, quietPhrasesLeft, sentenceWords, silencesLeft, type Heard, type JoinSide, type WaveformLevelSource } from "./dialogueRepeatAudit.js";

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

  it("hears a stray vocal filler from the verbatim scan when CTC only emits a brief vowel frame", () => {
    // A held "uhhh" stripped from the main transcript emitted only a 20 ms "i" in CTC (< 60 ms),
    // while the aligned verbatim scan recorded "uh," right before the outgoing cut edge.
    const out = side({ source: { start: 1509.87, end: 1512.28 }, timelineEnd: 586.02,
      said: [{ text: "Charles", start: 1510.42, end: 1510.9 }, { text: "Hawkinson,", start: 1510.9, end: 1511.64 }],
      heard: [{ text: "charles", start: 1510.44, end: 1510.84 }, { text: "hawkinson", start: 1510.9, end: 1511.52 }, { text: "i", start: 1512.04, end: 1512.06 }],
      scanned: [{ text: "Charles", start: 1510.42, end: 1510.9 }, { text: "Hawkinson,", start: 1510.9, end: 1511.64 }, { text: "uh,", start: 1511.64, end: 1512.3 }] });
    const inn = side({ clipId: "b", timelineStart: 586.02, source: { start: 1516.48, end: 1520.89 },
      said: [{ text: "who", start: 1516.52, end: 1516.68 }], heard: [{ text: "who", start: 1516.52, end: 1516.68 }] });
    expect(hearJoin(out, inn)).toEqual([{
      at: 586.02, mediaId: "mic", side: "out", issue: "fragment", heard: "uh,", keptWord: "Hawkinson,", keptWordAt: 1511.64, source: 1511.64,
    }]);

    // Same check on the incoming edge, and no finding when the filler is already in the main transcript (kept intentionally) or when the scan word is not a filler.
    const innWithFiller = side({ clipId: "b", timelineStart: 586.02, source: { start: 1515.9, end: 1520.89 },
      said: [{ text: "who", start: 1516.52, end: 1516.68 }],
      heard: [{ text: "who", start: 1516.52, end: 1516.68 }],
      scanned: [{ text: "um,", start: 1516.0, end: 1516.38 }, { text: "who", start: 1516.52, end: 1516.68 }] });
    const cleanOut = side({ source: { start: 1509.87, end: 1511.78 }, timelineEnd: 586.02,
      said: [{ text: "Hawkinson,", start: 1510.9, end: 1511.64 }], heard: [{ text: "hawkinson", start: 1510.9, end: 1511.52 }] });
    expect(hearJoin(cleanOut, innWithFiller)).toEqual([{
      at: 586.02, mediaId: "mic", side: "in", issue: "fragment", heard: "um,", keptWord: "who", keptWordAt: 1516.52, source: 1516.0,
    }]);

    const keptFillerOut = { ...out, said: [...out.said, { text: "uh,", start: 1511.64, end: 1512.3 }] };
    expect(hearJoin(keptFillerOut, inn)).toEqual([]);

    const nonFillerIn = { ...innWithFiller, scanned: [{ text: "he's", start: 1516.0, end: 1516.38 }, { text: "who", start: 1516.52, end: 1516.68 }] };
    expect(hearJoin(cleanOut, nonFillerIn)).toEqual([]);
  });

  it("pairs the parts that meet on a track, not a split that plays on", () => {
    const a = side({ timelineEnd: 5, source: { start: 0, end: 5 } });
    const b = side({ clipId: "b", timelineStart: 5, timelineEnd: 8, source: { start: 7, end: 10 } });
    const split = side({ clipId: "c", timelineStart: 8, timelineEnd: 9, source: { start: 10, end: 11 } });
    expect(joinSides([split, b, a]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["a", "b"]]);
  });

  it("pairs a piece handed from one track to the next, even over music or a second mic, and skips concurrent cross-mic pairs", () => {
    // The sponsor read sits on a second track, laid there for a crossfade, and the sign-off follows it on the first.
    const before = side({ clipId: "before", timelineEnd: 5, source: { start: 0, end: 5 } });
    const sponsor = side({ clipId: "sponsor", trackId: "A2", timelineStart: 4.97, timelineEnd: 12, source: { start: 300, end: 307 } });
    const signOff = side({ clipId: "signOff", timelineStart: 11.97, timelineEnd: 20, source: { start: 200, end: 208 } });
    expect(joinSides([signOff, sponsor, before]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["before", "sponsor"], ["sponsor", "signOff"]]);
    // Background music or a second microphone playing underneath must NOT erase the presenter's own cross-track hand-offs.
    const music = side({ clipId: "music", trackId: "M1", timelineStart: 0, timelineEnd: 20, mediaId: "bed", speech: false });
    const guest = side({ clipId: "guest", trackId: "A3", timelineStart: 0, timelineEnd: 20, mediaId: "guestMic" });
    expect(joinSides([before, sponsor, signOff, music]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["before", "sponsor"], ["sponsor", "signOff"]]);
    expect(joinSides([before, sponsor, signOff, guest]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["before", "sponsor"], ["sponsor", "signOff"]]);
    // A non-speech clip ending where a dialogue clip starts after a gap never forms a dialogue join.
    const musicIntro = side({ clipId: "intro", trackId: "M1", timelineStart: 0, timelineEnd: 11.97, mediaId: "bed", speech: false });
    expect(joinSides([musicIntro, signOff])).toEqual([]);
    // Two different recordings don't hand off across a third live speech track playing continuously underneath.
    const camB = side({ clipId: "camB", trackId: "A2", timelineStart: 4.97, timelineEnd: 12, mediaId: "mic2", source: { start: 0, end: 7 } });
    expect(joinSides([before, camB, guest])).toEqual([]);
    expect(joinSides([before, camB, music]).map(([x, y]) => [x.clipId, y.clipId])).toEqual([["before", "camB"]]);
  });
});

describe("the words a join reads its sentences by", () => {
  it("takes what the scan heard where it read the recording, keeping matching transcript indices and omitting shifted ones", () => {
    // The aligner squeezed the burst of retakes late; the scan placed them where they were said.
    const transcript = [
      { text: "good.", start: 10, end: 10.4, index: 0, endsSentence: true },
      { text: "systems.", start: 20.4, end: 20.88, index: 1, endsSentence: true },
      { text: "lot", start: 20.88, end: 20.92, index: 2 },
      { text: "rethought.", start: 26, end: 26.5, index: 3, endsSentence: true },
    ];
    const scan = { covered: [{ start: 15, end: 30 }], words: [
      { text: "systems", start: 20.4, end: 20.86 }, { text: "that", start: 20.88, end: 21 }, { text: "rethought.", start: 23.58, end: 24.9 }] };
    // "systems" matches transcript #1 at the same time; "that" (over shifted "lot") and "rethought." (2.4 s off) omit index rather than borrowing a wrong word's index.
    expect(sentenceWords(transcript, scan)).toEqual([
      { text: "good.", start: 10, end: 10.4, index: 0, endsSentence: true },
      { text: "systems", start: 20.4, end: 20.86, index: 1, endsSentence: false },
      { text: "that", start: 20.88, end: 21, endsSentence: false },
      { text: "rethought.", start: 23.58, end: 24.9, endsSentence: true },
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

describe("quiet phrases left in the edit", () => {
  const mkClip = (id: string, mediaId: string, timelineIn: number, sourceIn: number, sourceOut: number, over: Partial<MediaClip> = {}): MediaClip => ({
    id, kind: "media", mediaId, timelineIn, sourceIn, sourceOut,
    speed: 1, volume: 1, opacity: 1, enabled: true, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0,
    ...over,
  });
  const mkPlacement = (clip: MediaClip, track = "A1") => ({ track, clip, source: { start: clip.sourceIn, end: clip.sourceOut } });
  const mkWord = (said: string, clip: MediaClip, source: number, sourceEnd: number, track = "A1"): Heard => {
    const start = clip.timelineIn + (source - clip.sourceIn) / (clip.speed ?? 1);
    const end = clip.timelineIn + (sourceEnd - clip.sourceIn) / (clip.speed ?? 1);
    return {
      text: said.toLowerCase().replace(/[^a-z0-9]/g, ""),
      said, start, end, source, sourceEnd,
      mediaId: clip.mediaId, clip: clip.id, track,
      clipStart: clip.timelineIn, clipEnd: clip.timelineIn + (clip.sourceOut - clip.sourceIn) / (clip.speed ?? 1),
    };
  };
  const mkWaveform = (duration: number, at: (sourceTime: number) => number, pps = 100): WaveformLevelSource => ({
    pointsPerSecond: pps,
    rms: Float32Array.from({ length: Math.ceil(duration * pps) }, (_, i) => at((i + 0.5) / pps)),
  });

  it("catches a muttered clip isolated between two tight dialogue cuts", () => {
    // Mirrors the real failure mode: full-voice speech -> cut -> muttered "and so much more." -> cut -> full-voice speech.
    const c1 = mkClip("c1", "mic", 0, 283, 285.3);
    const c2 = mkClip("c2", "mic", 2.3, 286.3, 287.4);
    const c3 = mkClip("c3", "mic", 3.4, 291.6, 294.5);
    const current = [c1, c2, c3].map(c => mkPlacement(c));
    const spoken = [
      mkWord("keeping", c1, 283.6, 284.1), mkWord("your", c1, 284.1, 284.4),
      mkWord("data", c1, 284.4, 284.8), mkWord("safe", c1, 284.8, 285.2),
      mkWord("and", c2, 286.38, 286.58), mkWord("so", c2, 286.58, 286.78),
      mkWord("much", c2, 286.78, 287.02), mkWord("more.", c2, 287.02, 287.32),
      mkWord("Now", c3, 291.74, 292.1), mkWord("what's", c3, 292.1, 292.6),
      mkWord("kind", c3, 292.6, 293.0), mkWord("of", c3, 293.0, 293.2), mkWord("crazy", c3, 293.2, 294.2),
    ];
    const wf = mkWaveform(300, t => (t >= 286.3 && t <= 287.4 ? 0.007 : 0.04)); // -43 dBFS vs -28 dBFS
    const found = quietPhrasesLeft(current, new Set(["c1", "c2", "c3"]), spoken, new Map([["mic", wf]]));
    expect(found).toEqual([{
      id: expect.any(String),
      start: 2.38,
      end: 3.32,
      seconds: 0.94,
      mediaId: "mic",
      source: { start: 286.38, end: 287.32 },
      text: "and so much more.",
      before: "keeping your data safe",
      after: "Now what's kind of crazy",
      levelDbfs: -43,
      beforeDbfs: -28,
      afterDbfs: -28,
      atJoin: true,
    }]);
    // Out-of-scope clip is excluded.
    expect(quietPhrasesLeft(current, new Set(["c1", "c3"]), spoken, new Map([["mic", wf]]))).toEqual([]);
    // Missing waveform degrades cleanly without findings.
    expect(quietPhrasesLeft(current, new Set(["c1", "c2", "c3"]), spoken, new Map())).toEqual([]);
  });

  it("merges continuous punch-in splits and ignores quieter second microphones on the same track", () => {
    // Punch-in split inside a single loud sentence must not treat the second half as a separate phrase at a join.
    const a = mkClip("a", "host", 0, 0, 3);
    const b = mkClip("b", "host", 3, 3, 6);
    const guest = mkClip("g", "guest", 6, 10, 12);
    const c = mkClip("c", "host", 8, 6, 10);
    const current = [a, b, guest, c].map(clip => mkPlacement(clip));
    const spoken = [
      mkWord("First", a, 0.2, 1.5), mkWord("part", a, 1.5, 2.9),
      mkWord("still", b, 3.05, 4.5), mkWord("going.", b, 4.5, 5.8),
      // Guest mic sits 14 dB quieter than host mic, which is a mic-gain difference, not muttered dialogue.
      mkWord("Yeah,", guest, 10.2, 10.9), mkWord("totally.", guest, 10.9, 11.8),
      mkWord("Next", c, 6.2, 7.8), mkWord("thought.", c, 7.8, 9.6),
    ];
    const waveforms = new Map<string, WaveformLevelSource>([
      ["host", mkWaveform(15, () => 0.05)],  // -26 dBFS
      ["guest", mkWaveform(15, () => 0.01)], // -40 dBFS
    ]);
    expect(quietPhrasesLeft(current, new Set(["a", "b", "g", "c"]), spoken, waveforms)).toEqual([]);
  });

  it("uses a stricter 15 dB drop when speech only exists on one side, and respects clip volume", () => {
    const c1 = mkClip("c1", "mic", 0, 0, 3);
    const c2 = mkClip("c2", "mic", 3, 5, 6.5);
    const current = [c1, c2].map(clip => mkPlacement(clip));
    const spoken = [
      mkWord("Main", c1, 0.2, 1.4), mkWord("line.", c1, 1.4, 2.8),
      mkWord("okay", c2, 5.1, 5.6), mkWord("cut.", c2, 5.6, 6.2),
    ];
    // 10 dB drop at track end (-26 -> -36 dBFS): normal trailing drop, not flagged.
    expect(quietPhrasesLeft(current, new Set(["c1", "c2"]), spoken, new Map([["mic", mkWaveform(10, t => t < 4 ? 0.05 : 0.016)]]))).toEqual([]);
    // 18 dB drop at track end (-26 -> -44 dBFS): muttered tag at end, flagged.
    const wfMuttered = new Map([["mic", mkWaveform(10, t => t < 4 ? 0.05 : 0.0063)]]);
    expect(quietPhrasesLeft(current, new Set(["c1", "c2"]), spoken, wfMuttered)).toMatchObject([
      { text: "okay cut.", levelDbfs: -44, beforeDbfs: -26, atJoin: true },
    ]);
    // Boosting the quiet clip back up to speaking volume clears the finding.
    const boosted = [mkPlacement(c1), mkPlacement({ ...c2, volume: 6 })];
    expect(quietPhrasesLeft(boosted, new Set(["c1", "c2"]), spoken, wfMuttered)).toEqual([]);
  });

  it("reports removedBefore and removedAfter words on short pieces while omitting silence-only cuts", () => {
    const c1 = mkClip("c1", "mic", 0, 0, 5);
    const mid = mkClip("mid", "mic", 5, 7, 7.6);
    const c2 = mkClip("c2", "mic", 5.6, 8.2, 12);
    const current = [c1, mid, c2].map(clip => mkPlacement(clip));
    const spoken = [
      mkWord("higher", c1, 4.4, 4.9),
      mkWord("the", mid, 7.05, 7.25),
      mkWord("score", mid, 7.25, 7.55),
      mkWord("better", c2, 8.3, 8.7),
    ];
    const recordingWords = new Map([["mic", [
      { text: "higher", start: 4.4, end: 4.9 },
      { text: "the", start: 7.05, end: 7.25 },
      { text: "score", start: 7.25, end: 7.55 },
      { text: "is", start: 7.75, end: 7.95 },
      { text: "better", start: 8.3, end: 8.7 },
    ]]]);
    const pieces = piecesLeft(current, new Set(["c1", "mid", "c2"]), spoken, 1, recordingWords);
    expect(pieces).toHaveLength(1);
    expect(pieces[0]).toMatchObject({
      from: 5,
      to: 5.6,
      seconds: 0.6,
      plays: "the score",
      cutBefore: 2,
      cutAfter: 0.6,
      removedAfter: "is",
      silenceBefore: 2,
      silenceAfter: 0.15,
    });
    expect(pieces[0]).not.toHaveProperty("removedBefore");
  });
});
