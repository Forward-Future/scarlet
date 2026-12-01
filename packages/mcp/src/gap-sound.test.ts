import { describe, expect, it } from "vitest";
import { describeGapSound, gapSound, quietBuckets, quietPeak, quietPhrases, quietRms, roomRms, speakingLevel, type GapLevels } from "./gap-sound.js";

/** Ten seconds at 50 levels a second: speech at .1, room tone at .001, and whatever `at` says in between. */
function levels(at: (t: number) => number | undefined): GapLevels {
  const speech = [[0, 2.9], [4.6, 9]];
  return { from: 0, to: 10, rms: Array.from({ length: 500 }, (_, i) => {
    const t = (i + .5) / 50;
    return at(t) ?? (speech.some(([a, b]) => a! <= t && t < b!) ? .1 : .001);
  }) };
}

describe("what sounds between two words", () => {
  it("finds speech the transcript left out of a gap, and calls an empty gap quiet", () => {
    // “You can” ends at 2.9 s and “see” starts at 4.6 s. In between: a first “see” and a second “you can”.
    const said = levels(t => (t >= 3.1 && t < 3.5) || (t >= 4.2 && t < 4.5) ? .08 : undefined);
    expect(speakingLevel(said)).toBe(-20);
    const sound = gapSound(said, { start: 2.9, end: 4.6 })!;
    expect(sound).toEqual({ seconds: .7, runs: [{ start: 3.1, end: 3.5 }, { start: 4.2, end: 4.5 }] });
    expect(describeGapSound(sound)).toBe("0.70 s of it sound at speaking level that no word explains (3.10–3.50, 4.20–4.50)");
    expect(describeGapSound(gapSound(levels(() => undefined), { start: 2.9, end: 4.6 })!)).toBe("quiet");
  });

  it("reads a range that starts on a level's edge, where rounding leaves the first level no width", () => {
    // 300 s at 20000 levels: the edge at 464.16 s computes as 464.15999999999997, the start the gate passed.
    const rms = Array.from({ length: 20000 }, (_, i) => { const t = 300 + (i + .5) * .015; return (t >= 464.24 && t < 464.37) || (t >= 464.52 && t < 464.85) ? .015 : .0005; });
    const start = 464.15999999999997;
    expect(300 + 10944 * .015).toBe(start);
    expect(gapSound({ from: 300, to: 600, rms }, { start, end: 465.1 }, -37, 0)!.runs.length).toBe(2);
  });

  it("leaves out a sibilant's hiss, a click and each word's own edge", () => {
    // Hiss at -44 dBFS through the gap, a 40 ms click, and the words' sound running 40 ms past their timings.
    const hiss = levels(t => t >= 2.9 && t < 2.94 ? .1 : t >= 4.56 && t < 4.6 ? .1 : t >= 3.7 && t < 3.74 ? .2 : t >= 2.94 && t < 4.56 ? .006 : undefined);
    expect(gapSound(hiss, { start: 2.9, end: 4.6 })).toEqual({ seconds: 0, runs: [] });
    // Levels that do not reach the gap say nothing either way.
    expect(gapSound(hiss, { start: 9.5, end: 10.5 })).toBeUndefined();
  });
});

describe("a voice over a noisy room", () => {
  /** A soft speaker (speech at .018, -35 dBFS) over noise at `noise`, which swings a few dB as noise does; `at` as in levels. */
  const room = (noise: number, at: (t: number) => number | undefined = () => undefined) => {
    const spoken = levels(t => at(t) ?? (t < 2.9 || t >= 4.6 ? .018 : undefined));
    return { ...spoken, rms: spoken.rms.map((v, i) => v === .001 ? noise * (1 + .15 * Math.sin(i * 1.7)) : v) };
  };

  it("doesn't take the noise in a pause for sound no word explains, and still finds a word said there", () => {
    // Pink noise 10 dB under the voice, at -42 dBFS: every pause of a pass read as holding sound, and none was trimmed (2026-11-22).
    const cafe = room(.008);
    expect(gapSound(cafe, { start: 2.9, end: 4.6 })).toEqual({ seconds: 0, runs: [] });
    const missed = room(.008, t => t >= 3.4 && t < 3.8 ? .018 : undefined);
    expect(gapSound(missed, { start: 2.9, end: 4.6 })!.runs).toEqual([{ start: 3.4, end: 3.8 }]);
  });

  it("keeps quiet under the level that counts as speech, so a word's soft end over the noise isn't quiet", () => {
    // Noise at -54 dBFS under a voice at -35: QUIET_RMS (-40 dBFS) alone let a word's end at -42 read as quiet.
    const noisy = room(.002);
    expect(20 * Math.log10(roomRms(noisy.rms, .02))).toBeCloseTo(-55.3, 0);
    expect(quietRms(noisy.rms, .02)).toBeLessThan(10 ** (-42 / 20));
    expect(quietRms(noisy.rms, .02)).toBeGreaterThan(noisy.rms.filter((_, i) => i >= 150 && i < 225).reduce((a, b) => Math.max(a, b)));
  });

  it("reads a quiet studio as it did", () => {
    // Room tone at -60 dBFS, far under speech at -20: quiet is 20 dB over the room, and sound is 12 dB under the voice.
    const studio = levels(() => undefined);
    expect(quietRms(studio.rms, .02)).toBeCloseTo(.01, 6);
    const hushed = { ...studio, rms: studio.rms.map(v => v === .001 ? .0002 : v) };
    expect(quietRms(hushed.rms, .02)).toBeCloseTo(.002, 6);
    expect(gapSound(levels(t => t >= 3.1 && t < 3.5 ? .026 : undefined), { start: 2.9, end: 4.6 })!.runs).toEqual([{ start: 3.1, end: 3.5 }]);
  });

  it("finds quiet pauses in noisy rooms whose floor sits above -40 dBFS, without calling continuous speech quiet", () => {
    // HVAC / street noise at -34 dBFS (RMS ~0.02, peaks ~0.07) under normal speech at -16 dBFS (RMS 0.16, peaks 0.45).
    const hvacRms = Array.from({ length: 500 }, (_, i) => {
      const t = (i + .5) / 50;
      return t < 2.9 || t >= 4.6 ? .16 : .02 * (1 + .2 * Math.sin(i * 1.9));
    });
    const hvacPeaks = hvacRms.map(v => v * 3.2);
    const q = quietRms(hvacRms, .02);
    expect(q).toBeGreaterThan(.025);
    expect(q).toBeLessThan(.06);
    expect(quietPeak(q)).toBeGreaterThan(.08);
    const voice = [{ start: 0, end: 2.9 }, { start: 4.6, end: 9 }];
    const still = quietBuckets(hvacRms, hvacPeaks, 0, .02, voice, q);
    // Pause buckets (3.0..4.5 s) read as quiet; spoken buckets (0..2.9 s) stay sound.
    expect(still.slice(155, 220).every(Boolean)).toBe(true);
    expect(still.slice(10, 140).some(Boolean)).toBe(false);

    // Continuous speech with no pauses (flat 0.10 RMS) must never lift quiet above QUIET_RMS.
    const nonstop = Array.from({ length: 500 }, (_, i) => .10 * (1 + .1 * Math.sin(i)));
    expect(quietRms(nonstop, .02)).toBeCloseTo(.01, 6);
  });

  it("gives a steady hiss less headroom than a room whose noise swings, so soft word ends over the hiss stay sound", () => {
    // The same speech over -34 dBFS of noise: a hiss that barely moves, and rumble that swings ~6 dB like brown noise.
    const room = (swing: (i: number) => number) => Array.from({ length: 500 }, (_, i) => {
      const t = (i + .5) / 50;
      return t < 2.9 || t >= 4.6 ? .16 : .02 * swing(i);
    });
    const hiss = room(() => 1), rumble = room(i => 10 ** ((3 * Math.sin(i * 1.3) + 3) / 20) / 1.41);
    // Hiss: 3 dB over its level. Rumble: the full 6 dB over its quietest.
    expect(20 * Math.log10(quietRms(hiss, .02) / roomRms(hiss, .02))).toBeCloseTo(3, 1);
    expect(20 * Math.log10(quietRms(rumble, .02) / roomRms(rumble, .02))).toBeCloseTo(6, 1);
    // A soft word end 4 dB over the hiss is sound, not quiet a cut could end in.
    const softEnd = .02 * 10 ** (4 / 20);
    expect(softEnd).toBeGreaterThan(quietRms(hiss, .02));
  });
});

describe("quiet transcribed phrases", () => {
  const words = [
    { text: "Watch", start: .8, end: 1.2 }, { text: "here.", start: 1.2, end: 1.6 },
    { text: "move", start: 2.4, end: 2.65 }, { text: "it", start: 2.65, end: 2.65 },
    { text: "over", start: 2.7, end: 3 }, { text: "Ready.", start: 5, end: 5.5 },
  ];
  const recording = (before: number, phrase: number, after: number) => levels(t => {
    if (!words.some(w => w.start <= t && w.end > t)) return 0;
    return t < 2 ? before : t < 4 ? phrase : after;
  });

  it("reports a soft phrase with both local levels, its whole text and stable word references", () => {
    const measured = recording(.1, .004, .08);
    expect(quietPhrases(words, measured)).toEqual([{ start: 2.4, end: 3, text: "move it over", fromWord: 2, toWord: 4,
      levelDbfs: -48, beforeDbfs: -20, afterDbfs: -22 }]);
    // A silent pause on a quiet microphone is commonplace; the neighboring speech needs to be louder on both sides.
    expect(quietPhrases(words, recording(.006, .004, .005))).toEqual([]);
    expect(quietPhrases(words, recording(.1, .004, .008))).toEqual([]);
    expect(quietPhrases(words, recording(.1, .07, .08))).toEqual([]);
    // The waits on either side of ordinary speech are silent even in the last case.
    expect(quietPhrases(words, { ...measured, rms: [] })).toEqual([]);
    expect(quietPhrases(words, { ...measured, rms: measured.rms.filter((_, i) => i % 10 === 0) })).toEqual([]);
  });

  it("requires measured speech on both sides of a candidate within the available reading", () => {
    const full = recording(.1, .004, .08);
    expect(quietPhrases(words, { from: 2, to: 10, rms: full.rms.slice(100) })).toEqual([]);
    expect(quietPhrases(words, { from: 0, to: 4, rms: full.rms.slice(0, 200) })).toEqual([]);
    // A cached reading can reach the following word before its alignment is final.
    expect(quietPhrases(words, full, 5.2)).toEqual([]);
    expect(quietPhrases(words, full, 5.5)).toHaveLength(1);
  });

  it("catches muttered dialogue 12+ dB quieter than neighbors even above -45 dBFS, and ignores normal < 12 dB drops", () => {
    // -28 dBFS (~0.04) normal speech around -41 dBFS (~0.0089) muttered cue: 13 dB drop, louder than -45 dBFS.
    const muttered = recording(0.04, 0.0089, 0.045);
    expect(quietPhrases(words, muttered)).toEqual([{ start: 2.4, end: 3, text: "move it over", fromWord: 2, toWord: 4,
      levelDbfs: -41, beforeDbfs: -28, afterDbfs: -27 }]);
    // Hotter mic: -18 dBFS (~0.126) around -32 dBFS (~0.025) muttered phrase: 14 dB drop.
    expect(quietPhrases(words, recording(0.126, 0.025, 0.112))).toEqual([{ start: 2.4, end: 3, text: "move it over", fromWord: 2, toWord: 4,
      levelDbfs: -32, beforeDbfs: -18, afterDbfs: -19 }]);
    // Ordinary conversational drop of ~10 dB (-28 dBFS around -38 dBFS) stays unflagged.
    expect(quietPhrases(words, recording(0.04, 0.0126, 0.04))).toEqual([]);
  });

  it("walks past an adjacent short quiet phrase to find neighboring full-voice speech", () => {
    const seq = [
      { text: "Normal", start: 0.2, end: 1.0 }, { text: "before.", start: 1.0, end: 2.2 },
      { text: "uh", start: 2.8, end: 3.1 },
      { text: "and", start: 3.7, end: 4.0 }, { text: "more.", start: 4.0, end: 4.5 },
      { text: "Normal", start: 5.1, end: 6.2 }, { text: "after.", start: 6.2, end: 7.4 },
    ];
    const measured = levels(t => {
      if (!seq.some(w => w.start <= t && w.end > t)) return 0;
      return t >= 2.7 && t < 4.7 ? 0.007 : 0.04;
    });
    expect(quietPhrases(seq, measured)).toEqual([
      { start: 2.8, end: 3.1, text: "uh", fromWord: 2, toWord: 2, levelDbfs: -43, beforeDbfs: -28, afterDbfs: -28 },
      { start: 3.7, end: 4.5, text: "and more.", fromWord: 3, toWord: 4, levelDbfs: -43, beforeDbfs: -28, afterDbfs: -28 },
    ]);
  });
});
