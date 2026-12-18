import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TranscriptSegment, TranscriptWord } from "@scarlet/timeline";
import { alignerHeard } from "./ctcAlign.js";
import { fillTranscriptHoles, heardInHoles, squashedStretches, transcriptHoles, wavLevels, withHoleWords, withoutStretches, withoutUnheardSegments, wordsOnSound, writeHoleAudio } from "./transcriptHoles.js";

const RATE = 16000;
const seg = (...words: Array<[string, number, number]>): TranscriptSegment => ({ id: "s" + words[0]![1], start: words[0]![1], end: words.at(-1)![2],
  text: words.map(w => w[0]).join(" "), words: words.map(([text, start, end]) => ({ text, start, end })) });

/** A 16 kHz mono WAV: a tone wherever `loud` says someone speaks, near silence elsewhere. */
async function recording(path: string, seconds: number, loud: Array<[number, number]>) {
  const data = Buffer.alloc(seconds * RATE * 2);
  for (let i = 0; i < seconds * RATE; i++) {
    const t = i / RATE, on = loud.some(([a, b]) => t >= a && t < b);
    data.writeInt16LE(Math.round(Math.sin(i * .2) * (on ? 6000 : 6)), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii"); header.writeUInt32LE(36 + data.length, 4); header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii"); header.writeUInt32LE(data.length, 40);
  await writeFile(path, Buffer.concat([header, data]));
}

// Someone speaks 1–3 s, again 5–6.5 s with no words for it, and 9–11 s. A quiet wait runs 12–20 s before the last words.
const spoke: Array<[number, number]> = [[1, 3], [5, 6.5], [9, 11], [20, 21]];
const transcript = [seg(["it", 1, 1.5], ["uses", 1.6, 2.2], ["Blender", 2.3, 3]), seg(["that", 9, 9.6], ["matters", 9.7, 11]), seg(["next", 20, 21])];

it("finds the sound at speaking level a transcript has no word for, and leaves a quiet wait alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    const levels = await wavLevels(join(dir, "a.wav"));
    expect(levels.rms).toHaveLength(22 * 50);
    const holes = transcriptHoles(transcript, levels);
    expect(holes).toHaveLength(1);
    expect(holes[0]!.start).toBeCloseTo(4.7, 1);
    expect(holes[0]!.end).toBeCloseTo(6.8, 1);
    // The same sound with words on it is no hole.
    expect(transcriptHoles([...transcript, seg(["which", 5, 5.6], ["includes", 5.7, 6.5])], levels)).toEqual([]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("measures the recording's room floor once across many gaps", () => {
  // Bucket zero is inside the first word, so only a whole-recording or speech-level measurement reads it.
  const rms = Array<number>(600).fill(.1);
  let reads = 0;
  Object.defineProperty(rms, 0, { get() { reads++; return .1; } });
  const levels = { from: 0, to: 12, rms };
  const first = seg(["one", 0, 1]);
  expect(transcriptHoles([first], levels)).toHaveLength(1);
  const oneGap = reads;
  reads = 0;
  expect(transcriptHoles([first, seg(["two", 3, 4]), seg(["three", 6, 7])], levels)).toHaveLength(3);
  expect(reads).toBe(oneGap);
});

it("lays the holes end to end and puts each word heard back where it was said", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    const pieces = await writeHoleAudio(join(dir, "a.wav"), [{ start: 4.7, end: 6.8 }, { start: 14, end: 15 }], join(dir, "laid.wav"));
    expect(pieces).toEqual([{ source: 4.7, at: 1, length: expect.closeTo(2.1, 3) }, { source: 14, at: expect.closeTo(4.1, 3), length: 1 }]);
    expect((await wavLevels(join(dir, "laid.wav"))).to).toBeCloseTo(6.1, 1);
    // Whisper's times are in the laid-out audio. A sound it only labels is no word, and "matters" again beside
    // the kept “matters” is that word's own onset.
    const read = [seg(["which", 1.3, 1.9], ["includes", 2, 2.8], ["matters", 2.9, 3.05]), seg(["[BLANK_AUDIO]", 4.2, 5]), seg(["far", 9, 9.4])];
    const found = heardInHoles(read, [{ source: 4.7, at: 1, length: 2.1 }, { source: 14, at: 4.1, length: 1 }], [seg(["Blender", 2.3, 3]), seg(["matters", 6.9, 8])]);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ text: "which includes", start: expect.closeTo(5, 3), end: expect.closeTo(6.5, 3) });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("adds found words inside the segment they interrupt and as their own segment between two", () => {
  const between = withHoleWords(transcript, [seg(["which", 5, 5.6], ["includes", 5.7, 6.5])]);
  expect(between.map(s => s.text)).toEqual(["it uses Blender", "which includes", "that matters", "next"]);
  const inside = withHoleWords([seg(["it", 1, 1.5], ["matters", 9.7, 11])], [seg(["which", 5, 5.6])]);
  expect(inside).toHaveLength(1);
  expect(inside[0]).toMatchObject({ text: "it which matters", words: [{ text: "it" }, { text: "which" }, { text: "matters" }] });
});

it("gives a word back the end or start of its own sound that a hole read again, and keeps a word said again whole", () => {
  // From a recording: the aligner ended "$7.63." before the "three", and the hole after it read "3, now."
  const said = [seg(["expensive,", 1302.84, 1303.46], ["$7.63.", 1303.46, 1304.76]), seg(["Now,", 1309.48, 1309.7], ["Argon,", 1309.7, 1310.2])];
  const filled = withHoleWords(said, [seg(["3,", 1304.88, 1305.54], ["now.", 1305.92, 1306.2])]);
  expect(filled.map(s => s.text)).toEqual(["expensive, $7.63.", "now.", "Now, Argon,"]);
  expect(filled[0]).toMatchObject({ end: 1305.54, words: [{}, { text: "$7.63.", start: 1303.46, end: 1305.54 }] });
  expect(said[0]!.words[1]!.end).toBe(1304.76);
  // The start of the word after the hole, read again, goes to that word.
  const onset = withHoleWords([seg(["it", 1, 1.5]), seg(["Argon", 6, 6.6])], [seg(["which", 4.2, 4.6], ["Ar", 5.6, 5.8])]);
  expect(onset.map(s => s.text)).toEqual(["it", "which", "Argon"]);
  expect(onset[2]).toMatchObject({ start: 5.6, words: [{ start: 5.6, end: 6.6 }] });
  // A found segment that was nothing but that sound leaves no segment. A word said again whole, or one that only
  // shares letters with a word far from it, stays.
  expect(withHoleWords(said, [seg(["3", 1304.9, 1305.3])]).map(s => s.text)).toEqual(["expensive, $7.63.", "Now, Argon,"]);
  expect(withHoleWords(said, [seg(["$7.63", 1304.9, 1305.8])]).map(s => s.text)).toEqual(["expensive, $7.63.", "$7.63", "Now, Argon,"]);
  expect(withHoleWords(said, [seg(["3", 1305.4, 1305.8])]).map(s => s.text)).toEqual(["expensive, $7.63.", "3", "Now, Argon,"]);
  // A found word the aligner put over words already there was not heard there.
  const opening = [seg(["When", 8.16, 8.34], ["I", 8.34, 8.42], ["woke", 8.42, 8.66], ["up", 8.66, 8.78], ["this", 8.78, 8.96], ["morning,", 8.96, 9.28])];
  expect(withHoleWords(opening, [seg(["...beating", 8.16, 9.38])])).toEqual(opening);
  expect(withHoleWords(opening, [seg(["Five.", 5.4, 6.7], ["...beating", 8.16, 9.38])]).map(s => s.text)).toEqual(["Five.", "When I woke up this morning,"]);
});

it("reads the holes once, places what it heard, and returns the transcript unchanged when they held no speech", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    const log: string[] = [];
    const base = { wav: join(dir, "a.wav"), segments: transcript, tmpDir: dir, signal: new AbortController().signal, log: (m: string) => log.push(m) };
    let reads = 0;
    const filled = await fillTranscriptHoles({ ...base, read: async () => { reads++; return [seg(["which", 1.3, 1.9], ["includes", 2, 2.8])]; },
      align: async found => found.map(s => ({ ...s, words: s.words.map(w => ({ ...w, start: w.start + .01 })) })) });
    expect(reads).toBe(1);
    expect(filled.map(s => s.text)).toEqual(["it uses Blender", "which includes", "that matters", "next"]);
    expect(filled[1]!.words[0]!.start).toBeCloseTo(5.01, 2);
    expect(log.at(-1)).toContain("found 2 words");
    // A word the aligner didn't hear in the stretch, as Whisper writes over a cough or a laugh, stays out.
    const heardOnly = await fillTranscriptHoles({ ...base, read: async () => [seg(["which", 1.3, 1.9], ["includes", 2, 2.8])],
      align: async found => found.map(s => ({ ...s, words: s.words.map(w => {
        const out = { ...w };
        alignerHeard.set(out, w.text === "which");
        return out;
      }) })) });
    expect(heardOnly.map(s => s.text)).toEqual(["it uses Blender", "which", "that matters", "next"]);
    expect(log.at(-1)).toContain("found 1 words in 1 of them, leaving out 1 the aligner didn't hear");
    expect(await fillTranscriptHoles({ ...base, read: async () => [seg(["(coughs)", 1.3, 1.9])], align: async f => f })).toBe(transcript);
    // A transcript with a word on every sound never runs Whisper again.
    const whole = [...transcript, seg(["which", 5, 5.6], ["includes", 5.7, 6.5])];
    expect(await fillTranscriptHoles({ ...base, segments: whole, read: async () => { throw new Error("not read"); }, align: async f => f })).toBe(whole);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("recovers a short final word only when the recording and a fresh read agree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-ending-"));
  try {
    const wav = join(dir, "a.wav");
    const segments = [seg(["we", 1, 1.3], ["are", 1.3, 1.6]), seg(["next", 6, 6.4])];
    // Less speech than the usual gap check needs. The timing model also finds a separate word.
    await recording(wav, 8, [[1, 1.6], [1.68, 1.9], [6, 6.4]]);
    const anchor = { text: "are", start: 1.32, end: 1.56 };
    const extra = { text: "ready", start: 1.66, end: 1.94 };
    const base = { wav, segments, tmpDir: dir, signal: new AbortController().signal, log: () => {},
      acoustic: async () => [[anchor, extra]],
      read: async () => [seg(["are", 2.3, 2.6], ["Ready.", 2.66, 2.94])],
      align: async (found: TranscriptSegment[]) => found.map(s => {
        for (const w of s.words) alignerHeard.set(w, true);
        return s;
      }) };
    const filled = await fillTranscriptHoles(base);
    expect(filled.flatMap(s => s.words)).toEqual([...segments[0]!.words, { ...extra, text: "Ready." }, ...segments[1]!.words]);
    expect(filled[0]).toMatchObject({ text: "we are Ready.", end: 1.94 });
    expect(segments[0]!.text).toBe("we are");
    // Alignment sees both words and may lead the new word by one frame, without moving its neighbor.
    const alignPair = vi.fn(async (found: TranscriptSegment[]) => {
      const copy = structuredClone(found);
      copy[0]!.words.at(-1)!.start = 1.58;
      return base.align(copy);
    });
    const touching = await fillTranscriptHoles({ ...base, align: alignPair });
    expect(alignPair.mock.calls[0]![0][0]!.words.map(w => w.text)).toEqual(["are", "Ready."]);
    expect(touching[0]!.words.at(-1)).toMatchObject({ text: "Ready.", start: 1.6 });
    expect(await fillTranscriptHoles({ ...base, read: async () => [seg(["are", 1.3, 1.6], ["steady", 1.66, 1.94])] })).toBe(segments);
    expect(await fillTranscriptHoles({ ...base, read: async () => [seg(["not", 1.3, 1.6], ["ready", 1.66, 1.94])] })).toBe(segments);
    expect(await fillTranscriptHoles({ ...base, align: async found => found })).toBe(segments);
    for (const [start, end] of [[1.5, 1.9], [1.7, 6.1], [3, 3.3]] as const) {
      const align = async (found: TranscriptSegment[]) => {
        Object.assign(found[0]!.words.at(-1)!, { start, end });
        return base.align(found);
      };
      expect(await fillTranscriptHoles({ ...base, align })).toBe(segments);
    }
    const noRead = vi.fn(async () => []);
    expect(await fillTranscriptHoles({ ...base, acoustic: undefined, read: noRead })).toBe(segments);
    for (const runs of [[], [[anchor]], [[anchor], [extra]], [[anchor, { ...extra, start: 2, end: 2.4 }]]]) {
      expect(await fillTranscriptHoles({ ...base, acoustic: async () => runs, read: noRead })).toBe(segments);
    }
    expect(await fillTranscriptHoles({ ...base, segments: filled, read: noRead })).toBe(filled);
    expect(noRead).not.toHaveBeenCalled();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("recovers a short final word at the end of a recording even when it shares a suffix with the preceding word", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-last-word-"));
  try {
    const wav = join(dir, "a.wav");
    await recording(wav, 7, [[3.1, 3.8], [3.84, 4.02]]);
    const segments = [seg(["the", 3.1, 3.35], ["television", 3.35, 3.8])];
    const input = { wav, segments, tmpDir: dir, signal: new AbortController().signal, log: () => {},
      acoustic: async () => [seg(["television", 3.39, 3.75], ["on", 3.82, 4.04]).words],
      read: async () => [seg(["television", 2.55, 3], ["on", 3.02, 3.24])],
      align: async (found: TranscriptSegment[]) => { alignerHeard.set(found[0]!.words.at(-1)!, true); return found; } };
    expect((await fillTranscriptHoles(input))[0]!.text).toBe("the television on");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** Words packed `each` seconds apart from `at`, as the aligner squeezes words it has no sound for. */
const packed = (at: number, each: number, ...texts: string[]) => seg(...texts.map((t, i): [string, number, number] => [t, at + i * each, at + i * each + each * .9]));

it("finds words squeezed into times nobody could say them in, with every segment reading the same sound", () => {
  // Whisper looped on a burst of retakes: a line written again in segments sharing their time, its words 30 ms each.
  const looped = [seg(["Yeah.", 1, 1.3]), packed(5, .03, "and", "so", "I", "think", "we're", "gonna"),
    { ...seg(["I", 5.3, 5.5], ["think", 5.5, 5.8]), start: 5, end: 7.5 }, { ...seg(["see", 7.3, 7.6]), start: 6.9, end: 8.2 }, seg(["next", 12, 12.4])];
  expect(squashedStretches(looped)).toEqual([{ start: 5, end: 8.2 }]);
  // Five quick short words, as people say them, are speech.
  expect(squashedStretches([seg(["let's", 1, 1.06], ["see", 1.1, 1.14], ["if", 1.18, 1.22], ["I", 1.25, 1.32], ["can", 1.36, 1.5])])).toEqual([]);
  expect(withoutStretches(looped, [{ start: 5, end: 8.2 }]).map(s => s.text)).toEqual(["Yeah.", "next"]);
});

it("reads squeezed words again and puts what it hears in their place, or keeps them when it hears nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    // The transcript has the speech at 5–6.5 s squeezed into its first 0.2 s.
    const squeezed = [...transcript, packed(5, .03, "lot", "we're", "gonna", "open", "math", "a")];
    const log: string[] = [];
    const base = { wav: join(dir, "a.wav"), segments: squeezed, tmpDir: dir, signal: new AbortController().signal, log: (m: string) => log.push(m) };
    const filled = await fillTranscriptHoles({ ...base, read: async () => [seg(["that", 1.3, 1.6], ["we", 1.7, 1.9], ["have", 2, 2.3], ["today", 2.4, 2.8])], align: async f => f });
    expect(filled.map(s => s.text)).toEqual(["it uses Blender", "that we have today", "that matters", "next"]);
    expect(log.some(m => m.includes("squeezed into times nobody could say them in: 5.0–5.2 s"))).toBe(true);
    // Nothing heard there again, or heard as squeezed as before: the first words stay.
    const nothing = await fillTranscriptHoles({ ...base, read: async () => [], align: async f => f });
    expect(nothing.map(s => s.text)).toEqual(["it uses Blender", "lot we're gonna open math a", "that matters", "next"]);
    const again = await fillTranscriptHoles({ ...base, read: async () => [packed(1.3, .03, "lot", "we're", "gonna", "open", "math", "a")], align: async f => f });
    expect(again.map(s => s.text)).toEqual(["it uses Blender", "lot we're gonna open math a", "that matters", "next"]);
    // A squashed re-read split across two short segments is still rejected as squashed.
    const splitAgain = await fillTranscriptHoles({ ...base,
      read: async () => [packed(1.3, .03, "lot", "we're", "gonna"), packed(1.39, .03, "open", "math", "a")],
      align: async f => f });
    expect(splitAgain.map(s => s.text)).toEqual(["it uses Blender", "lot we're gonna open math a", "that matters", "next"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("re-reads a short (<1 s) squeezed stretch, keeps distant failed stretches separate, guards partial recovery, and batches past 58 s", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    // Tightly flanked squeezed stretch (0.8 s gap between normal words: shorter than HOLE_GAP = 1 s).
    await recording(join(dir, "short.wav"), 10, [[1, 3], [3.5, 4.3], [4.5, 6]]);
    const tight = [seg(["before", 1, 3.5]), packed(3.7, .03, "a", "b", "c", "d", "e"), seg(["after", 4.3, 6])];
    const fixedTight = await fillTranscriptHoles({ wav: join(dir, "short.wav"), segments: tight, tmpDir: dir, signal: new AbortController().signal, log: () => {},
      read: async () => [seg(["fixed", 1.1, 1.4], ["words", 1.4, 1.7])], align: async f => f });
    expect(fixedTight.map(s => s.text)).toEqual(["before", "fixed words", "after"]);

    // Two distant failed stretches stay separate original segments (never merged across the normal speech between them).
    await recording(join(dir, "two.wav"), 30, [[1, 2], [4, 6], [10, 14], [20, 22], [25, 27]]);
    const two = [seg(["one", 1, 2]), packed(4, .03, "a", "b", "c", "d", "e"), seg(["middle", 10, 14]),
      packed(20, .03, "f", "g", "h", "i", "j"), seg(["end", 25, 27])];
    const keptTwo = await fillTranscriptHoles({ wav: join(dir, "two.wav"), segments: two, tmpDir: dir, signal: new AbortController().signal, log: () => {},
      read: async () => [], align: async f => f });
    expect(keptTwo.map(s => s.text)).toEqual(["one", "a b c d e", "middle", "f g h i j", "end"]);
    expect(keptTwo[1]!.end).toBeLessThan(5);
    expect(keptTwo[3]!.start).toBeGreaterThan(19);

    // Partial recovery (1 stray word over 6 s of speaking-level sound) restores the original stretch instead of wiping it.
    await recording(join(dir, "partial.wav"), 15, [[1, 2], [4, 10], [12, 13]]);
    const longSquashed = [seg(["one", 1, 2]),
      { ...packed(4, .03, "a", "b", "c", "d", "e"), end: 10 }, seg(["end", 12, 13])];
    const keptPartial = await fillTranscriptHoles({ wav: join(dir, "partial.wav"), segments: longSquashed, tmpDir: dir, signal: new AbortController().signal, log: () => {},
      read: async () => [seg(["yeah", 1.2, 1.5])], align: async f => f });
    expect(keptPartial.map(s => s.text)).toEqual(["one", "a b c d e", "end"]);

    // Holes totaling > 58 s are split into multiple <= 58 s calls to `read`.
    await recording(join(dir, "long.wav"), 80, [[1, 2], [4, 38], [40, 41], [43, 75], [77, 78]]);
    let readCalls = 0;
    await fillTranscriptHoles({ wav: join(dir, "long.wav"),
      segments: [seg(["start", 1, 2]), seg(["mid", 40, 41]), seg(["end", 77, 78])],
      tmpDir: dir, signal: new AbortController().signal, log: () => {},
      read: async laid => {
        readCalls++;
        expect((await wavLevels(laid)).to).toBeLessThanOrEqual(60);
        return [];
      }, align: async f => f });
    expect(readCalls).toBe(2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("brings a word stretched over a wait in to its sound, and leaves words that sound throughout alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    const levels = await wavLevels(join(dir, "a.wav"));
    // "that" starts 0.6 s early, over the quiet before the sound at 9 s, and "matters" runs a second into the quiet after 11 s.
    // A word quiet throughout, as Whisper writes over a wait, keeps its times; so does a short word with a sliver of quiet.
    const stretched = [seg(["it", 1, 1.5], ["uses", 1.6, 2.2], ["Blender", 2.3, 3]), seg(["that", 8.4, 9.6], ["matters", 9.7, 12]),
      seg(["hmm", 14, 15]), seg(["next", 19.9, 21])];
    const { segments, moved } = wordsOnSound(stretched, levels);
    expect(moved).toBe(2);
    expect(segments[0]).toBe(stretched[0]);
    expect(segments[1]!.words).toEqual([{ text: "that", start: 9, end: 9.6 }, { text: "matters", start: 9.7, end: 11 }]);
    expect(segments.slice(2)).toEqual(stretched.slice(2));
    // The waits that now show are quiet, so the only stretch to read again is still the unexplained speech at 5–6.5 s.
    expect(transcriptHoles(segments, levels).map(h => Math.round(h.start * 10) / 10)).toEqual([4.7]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("only fits the words to their sound when there is no reader for the holes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    const log: string[] = [];
    const out = await fillTranscriptHoles({ wav: join(dir, "a.wav"), segments: [seg(["that", 8.4, 9.6])], tmpDir: dir, signal: new AbortController().signal,
      log: m => log.push(m), align: async () => { throw new Error("not aligned"); } });
    expect(out[0]!.words[0]).toMatchObject({ start: 9, end: 9.6 });
    expect(log).toEqual(["[transcribe] brought 1 word in from the quiet beside it"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("takes out a line with no words Whisper wrote over a wait, and still fits the other words to their sound", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-holes-"));
  try {
    await recording(join(dir, "a.wav"), 22, spoke);
    const log: string[] = [];
    const wordless: TranscriptSegment = { id: "quiet", start: 14, end: 15, text: "Thank you.", words: [] };
    const out = await fillTranscriptHoles({ wav: join(dir, "a.wav"), segments: [seg(["that", 8.4, 9.6]), wordless], tmpDir: dir,
      signal: new AbortController().signal, log: m => log.push(m), align: async () => { throw new Error("not aligned"); } });
    expect(out.map(s => s.text)).toEqual(["that"]);
    expect(out[0]!.words[0]).toMatchObject({ start: 9, end: 9.6 });
    expect(log[0]).toContain("“Thank you.” at 14.0 s");
    expect(log[1]).toBe("[transcribe] brought 1 word in from the quiet beside it");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** Levels in 20 ms steps: `db` wherever a range in `at` says so, the room's floor elsewhere. */
function levelsOf(seconds: number, at: Array<[number, number, number]>, floorDb = -70) {
  const rms = Array.from({ length: seconds * 50 }, (_, i) => {
    const t = i / 50, hit = at.find(([a, b]) => t >= a && t < b);
    return 10 ** ((hit ? hit[2] : floorDb) / 20);
  });
  return { from: 0, to: seconds, rms };
}

it("takes out a line Whisper wrote over a wait, and keeps a quiet line that was said", () => {
  // Five lines at speaking level, one said softly (8 dB under), a muttered aside 20 dB under that the aligner placed,
  // and "Thank you." over a wait that only reaches -45 dB, which it didn't.
  const aside = seg(["get", 14, 14.3], ["that", 14.4, 15]);
  const invented = seg(["Thank", 20, 20.4], ["you.", 30, 30.5]);
  const lines = [seg(["one", 1, 2]), seg(["two", 3, 4]), seg(["three", 5, 6]), seg(["four", 7, 8]), seg(["five", 9, 10]),
    seg(["softly", 11, 12]), aside, invented];
  const levels = levelsOf(40, [[1, 2, -26], [3, 4, -25], [5, 6, -27], [7, 8, -26], [9, 10, -24], [11, 12, -34], [14, 15, -46], [20, 20.4, -45], [30, 30.5, -47]]);
  const heard = (w: TranscriptWord) => invented.words.includes(w) ? false : true;
  const { segments, dropped } = withoutUnheardSegments(lines, levels, heard);
  expect(dropped.map(s => s.text)).toEqual(["Thank you."]);
  expect(segments.map(s => s.text)).toEqual(["one", "two", "three", "four", "five", "softly", "get that"]);
  // Without the aligner's word, a quiet line can't be told from an aside, and stays.
  expect(withoutUnheardSegments(lines, levels).dropped).toEqual([]);
});

it("keeps a segment whole when one of its words reaches speaking level", () => {
  const lines = [seg(["one", 1, 2]), seg(["two", 3, 4]), seg(["three", 5, 6]), seg(["four", 7, 8]),
    seg(["and", 9, 9.2], ["then", 9.3, 10])];
  const levels = levelsOf(12, [[1, 2, -26], [3, 4, -26], [5, 6, -26], [7, 8, -26], [9, 9.2, -50], [9.3, 10, -27]]);
  expect(withoutUnheardSegments(lines, levels, w => !["and", "then"].includes(w.text)).dropped).toEqual([]);
});

it("takes out every line of a recording the aligner heard none of, however loud: a music bed holds no speech", () => {
  // Whisper's "Thank you." over a music bed, each word stretched over the sound, loud throughout.
  const lines = [seg(["Thank", 0.57, 18.72], ["you.", 18.72, 29.98]), seg(["Thank", 30.57, 43.62], ["you.", 43.62, 59.98])];
  const levels = levelsOf(60, [[0, 60, -20]]);
  const { segments, dropped } = withoutUnheardSegments(lines, levels, () => false);
  expect(dropped).toHaveLength(2);
  expect(segments).toEqual([]);
  // One line it heard is speech: the recording keeps its loud lines.
  const spoken = [...lines, seg(["hello", 61, 62])];
  expect(withoutUnheardSegments(spoken, levelsOf(63, [[0, 63, -20]]), w => w.text === "hello").dropped).toEqual([]);
  // Without the aligner's word nothing is known, and nothing goes.
  expect(withoutUnheardSegments(lines, levels).dropped).toEqual([]);
  // Speech the aligner follows badly (an accent, another language, talk over music) is still speech: it heard a
  // word here and there, under half of each line, and the recording keeps its whole transcript.
  const hard = [seg(["no", 1, 1.3], ["lo", 1.4, 1.6], ["creo", 1.7, 2.2]), seg(["pero", 3, 3.3], ["es", 3.4, 3.5], ["verdad", 3.6, 4.2])];
  expect(withoutUnheardSegments(hard, levelsOf(5, [[0, 5, -20]]), w => w.text === "no" || w.text === "es").dropped).toEqual([]);
});

it("keeps the last line of a recording whose earlier words were placed before a restart, though the aligner hears none of it", () => {
  // Placed before Scarlet was closed, "hello" has no verdict any more: only the line that was left is judged.
  const lines = [seg(["hello", 1, 2]), seg(["adiós", 3, 4])];
  const levels = levelsOf(5, [[1, 2, -20], [3, 4, -20]]);
  const heard = (w: { text: string }) => w.text === "adiós" ? false : undefined;
  expect(withoutUnheardSegments(lines, levels, heard, true)).toEqual({ segments: lines, dropped: [] });
  // Nothing was placed before: the one line judged is what the aligner heard of the recording.
  expect(withoutUnheardSegments(lines, levels, heard).dropped).toEqual([lines[1]]);
});

it("takes out every line of a silent track, which has no level of its own to compare with", () => {
  const lines = [seg(["Thank", 0, 0], ["you.", 0, 0]), seg(["Thank", 30, 30], ["you.", 30, 30])];
  const { segments, dropped } = withoutUnheardSegments(lines, levelsOf(40, [], -91));
  expect(dropped).toHaveLength(2);
  expect(segments).toEqual([]);
});

it("compares a short recording's lines only with the floor nobody speaks under", () => {
  // Too few lines for a typical level: a line 15 dB under the other is still kept.
  const lines = [seg(["hello", 1, 2]), seg(["there", 3, 4])];
  expect(withoutUnheardSegments(lines, levelsOf(5, [[1, 2, -25], [3, 4, -40]])).dropped).toEqual([]);
});
