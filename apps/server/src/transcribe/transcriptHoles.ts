/**
 * Speech a transcript left out. Whisper reads thirty seconds at a time, and after a long wait it can skip a short
 * remark and resume at the next sentence: on one recording “I don’t know. That’s kind of cute.” had no words at all,
 * ten seconds of the transcript read as a pause, and a cut resumed inside “cute” because nothing said a word was
 * there. The recording says where that happened: sound at speaking level that no word explains. Those stretches are
 * laid end to end, read once more on their own, and the words heard go back where they were said.
 */
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gapSound, roomLevel, speakingLevel, type GapLevels } from "@scarlet/mcp/gap-sound";
import { removeTemporary } from "@scarlet/render";
import { normalizeTranscriptToken } from "@scarlet/shared";
import { newId, type TimeRange, type TranscriptSegment, type TranscriptWord } from "@scarlet/timeline";
import { alignerHeard, FRAME_SECONDS, SAMPLE_RATE } from "./ctcAlign.js";
import { openWav, pcmWavHeader } from "./wordAlign.js";

/** A stretch without words is read again from this length. Shorter ones are the pauses inside a sentence. */
const HOLE_GAP = 1;
/** Sound at speaking level this long in all, with one run of at least HOLE_RUN, is more than a breath or a click. */
const HOLE_SOUND = 0.4, HOLE_RUN = 0.25;
/** Read this much either side of the sound, inside the gap. */
const HOLE_PAD = 0.3;
/** Silence laid between two stretches, so Whisper ends one before it begins the next. */
const SPACER = 1;
/** Whisper reads a dialogue window of at most a minute (`TranscribeInput.dialogueWindow`). */
const HOLE_BATCH_SECONDS = 58;
/** Levels are read in 20 ms steps, as the waveform a pass measures edges on. */
const STEP = 0.02;
/** The level speech sits at is taken five minutes at a time: a recording's level drifts over an hour. */
const LEVEL_CHUNK = 300;

const label = (text: string) => /^\s*[\[(*].*[\])*]\s*$/.test(text);
const spoken = (w: Pick<TranscriptWord, "text" | "start" | "end">) => w.end > w.start && !label(w.text) && !!normalizeTranscriptToken(w.text);

/** RMS of a 16 kHz mono WAV in 20 ms steps. */
export async function wavLevels(path: string, signal?: AbortSignal): Promise<GapLevels> {
  const wav = await openWav(path);
  try {
    const size = Math.round(STEP * SAMPLE_RATE), count = Math.floor(wav.samples / size);
    const rms = new Array<number>(count);
    const block = 3000;
    for (let from = 0; from < count; from += block) {
      signal?.throwIfAborted();
      const to = Math.min(count, from + block);
      const pcm = await wav.read(from * size, to * size);
      for (let i = from; i < to; i++) {
        let sum = 0;
        for (let k = (i - from) * size, end = k + size; k < end; k++) sum += pcm[k]! * pcm[k]!;
        rms[i] = Math.sqrt(sum / size);
      }
    }
    return { from: 0, to: count * STEP, rms };
  } finally { await wav.close(); }
}

/** The level speech sits at around a time, from the LEVEL_CHUNK of the recording it falls in, each chunk worked out once. */
function speakingLevels(levels: GapLevels, step: number): (t: number) => number {
  const speech = new Map<number, number>();
  return t => {
    const chunk = Math.floor(t / LEVEL_CHUNK);
    let db = speech.get(chunk);
    if (db === undefined) {
      const from = Math.max(0, Math.floor((chunk * LEVEL_CHUNK - levels.from) / step)), to = Math.min(levels.rms.length, Math.ceil(((chunk + 1) * LEVEL_CHUNK - levels.from) / step));
      db = speakingLevel({ from: 0, to: 1, rms: levels.rms.slice(from, to) });
      speech.set(chunk, db);
    }
    return db;
  };
}

/** Speech levels follow the recording in five-minute chunks. Its room floor is common to every gap. */
function recordingGapSound(levels: GapLevels, step: number) {
  const speechAt = speakingLevels(levels, step);
  let roomDb: number | undefined;
  return (gap: TimeRange) => gapSound(levels, gap, speechAt(gap.start), undefined, roomDb ??= roomLevel(levels));
}

/**
 * The stretches of a recording that hold sound at speaking level between two transcript words a second or more
 * apart, before the first word or after the last. Word times must be the aligned ones: Whisper's own stretch a word
 * across the wait beside it, which hides exactly these.
 */
export function transcriptHoles(segments: TranscriptSegment[], levels: GapLevels, short?: ShortEnding[]): TimeRange[] {
  const words = segments.flatMap(s => s.words).filter(spoken).sort((a, b) => a.start - b.start);
  const step = levels.rms.length ? (levels.to - levels.from) / levels.rms.length : 0;
  if (!step) return [];
  const readGap = recordingGapSound(levels, step);
  const holes: TimeRange[] = [];
  let previous: TranscriptWord | undefined;
  const consider = (start: number, end: number) => {
    if (end - start < HOLE_GAP) return;
    const sound = readGap({ start, end });
    const first = sound?.runs[0];
    if (!sound || !first) return;
    if (sound.seconds < HOLE_SOUND || !sound.runs.some(r => r.end - r.start >= HOLE_RUN)) {
      if (previous && first.start - start <= HOLE_PAD) short?.push({ previous, first, end });
      return;
    }
    holes.push({ start: Math.max(start, sound.runs[0]!.start - HOLE_PAD), end: Math.min(end, sound.runs.at(-1)!.end + HOLE_PAD) });
  };
  let cursor = levels.from;
  for (const w of words) {
    consider(cursor, Math.min(w.start, levels.to));
    if (w.end > cursor) { cursor = w.end; previous = w; }
  }
  if (words.length) consider(cursor, levels.to);
  return holes;
}

interface ShortEnding { previous: TranscriptWord; first: TimeRange; end: number }
type AcousticReading = (from: number, to: number) => Promise<TranscriptWord[][]>;

/**
 * A final word can be too short for the level check above. Look for a separate word in the aligner's
 * unprompted reading, immediately after the same timed word. Never join across a gap in the measurements.
 * The letters can be phonetic, so only a fresh transcription of the phrase can supply the spelling.
 */
async function restoreShortEndings(input: HoleInput, segments: TranscriptSegment[], short: ShortEnding[]) {
  const { acoustic, read, signal } = input;
  if (!acoustic || !read || !short.length) return segments;
  const pending = new Map<string, { gap: ShortEnding; segment: TranscriptSegment }>();
  for (const gap of short) {
    signal.throwIfAborted();
    const { previous, first, end } = gap;
    // Include the end of the phrase so the recognizer has context, even for a single syllable.
    const start = Math.max(0, previous.end - 2);
    const runs = await acoustic(start, Math.min(end, first.end + 1));
    const anchor = normalizeTranscriptToken(previous.text);
    for (const run of runs) {
      const at = run.findLastIndex(w => w.end > previous.start && w.start < previous.end);
      const extra = at < 0 ? undefined : run[at + 1];
      if (!extra || extra.start < previous.end || extra.start >= first.end || extra.end <= first.start ||
          extra.end + HOLE_PAD > end || !spoken(extra)) continue;
      const laid = join(input.tmpDir, newId("ending") + ".wav");
      try {
        await writeHoleAudio(input.wav, [{ start, end: extra.end + HOLE_PAD }], laid);
        signal.throwIfAborted();
        const words = (await read(laid)).flatMap(s => s.words).filter(spoken);
        const last = words.at(-1), before = words.at(-2);
        if (last && before && normalizeTranscriptToken(before.text) === anchor &&
            normalizeTranscriptToken(last.text) === normalizeTranscriptToken(extra.text)) {
          const id = newId("seg");
          const word = { text: last.text, start: extra.start, end: extra.end };
          // Align the pair together. On its own a short word can borrow letters from the one before it.
          pending.set(id, { gap, segment: { id, start: previous.start, end: word.end,
            text: previous.text + " " + word.text, words: [{ ...previous }, word] } });
        }
      } finally { await removeTemporary(laid); }
      break;
    }
  }
  if (!pending.size) return segments;
  // Require the timing search to find that word at the original sound, wholly between the existing words.
  const additions = new Map<TranscriptWord, TranscriptWord>();
  for (const placed of await input.align([...pending.values()].map(p => p.segment))) {
    const gap = pending.get(placed.id)?.gap, word = placed.words[1];
    // The aligner leads a word's first letter by one frame. Don't borrow that frame from its neighbor.
    if (!gap || !word || !alignerHeard.get(word) || !spoken(word) || word.start < gap.previous.end - FRAME_SECONDS - 1e-6 || word.end > gap.end ||
        word.start >= gap.first.end || word.end <= gap.first.start) continue;
    additions.set(gap.previous, { ...word, start: Math.max(gap.previous.end, word.start) });
  }
  if (!additions.size) return segments;
  input.log(`[transcribe] recovered ${additions.size} short phrase ${additions.size === 1 ? "ending" : "endings"}`);
  // The two readings distinguish a new word from a shared suffix ("position on"). Keep it in its own phrase.
  return segments.map(s => {
    if (!s.words.some(w => additions.has(w))) return s;
    const words = s.words.flatMap(w => additions.has(w) ? [w, additions.get(w)!] : [w]);
    return { ...s, words, text: words.map(w => w.text).join(" "), end: Math.max(s.end, words.at(-1)!.end) };
  });
}

/** This many words in a row, said in less than this each on average, weren't said there: nobody says 14 words a second. */
const SQUASHED_WORDS = 5, SQUASHED_WORD = 0.07;
/** Two segments that share this much time read the same sound twice. */
const SAME_SOUND = 0.2;
/** A stretch grown wider than this is read again only around its squeezed words. */
const LONGEST_STRETCH = 60, SQUASHED_PAD = 3;

/**
 * The stretches of a transcript whose words the aligner squeezed into times nobody could say them in, to be read again.
 * Whisper can loop on a burst of retakes and write a line more times than it was said; the aligner then has more words
 * than sound and packs the rest into a few milliseconds each, late and out of order. On one recording “I think we're
 * gonna see a lot more open math problems being solved” stood ten times in segments sharing one start, words of 2–30 ms
 * stood 7 s from where they were said, a pass cut by them, and its sign-off began mid-sentence; the dialogue scan,
 * reading that minute on its own, had every word where it was said (2026-11-30). A stretch is the segments the squeezed
 * words are in and every segment reading the same sound as them.
 */
export function squashedStretches(segments: TranscriptSegment[]): TimeRange[] {
  const words = segments.flatMap(s => s.words).filter(spoken).sort((a, b) => a.start - b.start);
  const seeds: TimeRange[] = [];
  for (let i = 0; i + SQUASHED_WORDS <= words.length; i++) {
    const first = words[i]!, last = words[i + SQUASHED_WORDS - 1]!;
    if (last.end - first.start < SQUASHED_WORDS * SQUASHED_WORD) seeds.push({ start: first.start, end: last.end });
  }
  if (!seeds.length) return [];
  const spans = segments.map(s => {
    const own = s.words.filter(spoken);
    return own.length ? { start: Math.min(s.start, ...own.map(w => w.start)), end: Math.max(s.end, ...own.map(w => w.end)) } : { start: s.start, end: s.end };
  }).filter(s => s.end > s.start);
  const overlap = (a: TimeRange, b: TimeRange) => Math.min(a.end, b.end) - Math.max(a.start, b.start);
  const found: TimeRange[] = [];
  for (const seed of mergeTouching(seeds)) {
    // The segments the squeezed words are in, then every segment that reads the same sound as one of those.
    let stretch = { ...seed };
    for (let grew = true; grew;) {
      grew = false;
      for (const s of spans) {
        const joins = overlap(s, stretch) > SAME_SOUND || (overlap(s, seed) > 0);
        if (joins && (s.start < stretch.start || s.end > stretch.end)) {
          stretch = { start: Math.min(stretch.start, s.start), end: Math.max(stretch.end, s.end) };
          grew = true;
        }
      }
    }
    found.push(stretch.end - stretch.start > LONGEST_STRETCH ? { start: Math.max(0, seed.start - SQUASHED_PAD), end: seed.end + SQUASHED_PAD } : stretch);
  }
  return mergeTouching(found);
}

function mergeTouching(ranges: TimeRange[]): TimeRange[] {
  const out: TimeRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end);
    else out.push({ ...r });
  }
  return out;
}

/** The transcript without the words whose middle is in one of `stretches`, and a segment left with none goes. */
export function withoutStretches(segments: TranscriptSegment[], stretches: TimeRange[]): TranscriptSegment[] {
  const inside = (w: TranscriptWord) => stretches.some(r => (w.start + w.end) / 2 >= r.start && (w.start + w.end) / 2 <= r.end);
  return segments.flatMap(s => {
    if (!s.words.some(inside)) return [s];
    const words = s.words.filter(w => !inside(w));
    return words.length ? [{ ...s, words, text: words.map(w => w.text).join(" "), start: words[0]!.start, end: words.at(-1)!.end }] : [];
  });
}

/** A word edge resting on this much quiet is a wait the word's time covers, not the word. A stop consonant's closure is far shorter. */
const EDGE_QUIET = 0.25;
/** Quiet is this far under the level speech sits at, and never louder than WORD_QUIET_DBFS. A soft word's own tail stays above it. */
const BELOW_SPEECH_QUIET_DB = 30, WORD_QUIET_DBFS = -50;
/** What is left of a word once its quiet edges are off. Less than this and the word keeps its times. */
const MIN_WORD = 0.05;

/**
 * Words whose times reach over quiet in the recording, brought in to the sound. The aligner keeps Whisper's own times
 * for a word it can't place (a mumble, a quiet aside), and Whisper stretches a word across the wait beside it: on one
 * recording “okay” ran 1.36 s over 1.3 s of digital silence, so the pause before it read as 0.57 s, no tool showed the
 * wait, and the quiet aside it began merged with the loud words before it. Only a quarter second or more of quiet at a
 * word's start or end moves; a word that is quiet throughout keeps its times.
 */
export function wordsOnSound(segments: TranscriptSegment[], levels: GapLevels): { segments: TranscriptSegment[]; moved: number } {
  const step = levels.rms.length ? (levels.to - levels.from) / levels.rms.length : 0;
  if (!step) return { segments, moved: 0 };
  const speechAt = speakingLevels(levels, step);
  const quietBelow = (t: number) => Math.min(speechAt(t) - BELOW_SPEECH_QUIET_DB, WORD_QUIET_DBFS);
  const quiet = (i: number, floor: number) => 20 * Math.log10(Math.max(levels.rms[i]!, 1e-10)) < floor;
  let moved = 0;
  const out = segments.map(seg => {
    let changed = false;
    const words = seg.words.map(w => {
      if (!spoken(w) || w.end - w.start < EDGE_QUIET + MIN_WORD || w.start < levels.from || w.end > levels.to) return w;
      const floor = quietBelow(w.start);
      // Steps wholly inside the word: a step the word only touches can hold the next word's onset.
      const first = Math.ceil((w.start - levels.from) / step - 1e-6), last = Math.min(levels.rms.length, Math.floor((w.end - levels.from) / step + 1e-6));
      let lead = first;
      while (lead < last && quiet(lead, floor)) lead++;
      let tail = last;
      while (tail > lead && quiet(tail - 1, floor)) tail--;
      const start = lead - first >= EDGE_QUIET / step ? levels.from + lead * step : w.start;
      const end = last - tail >= EDGE_QUIET / step ? levels.from + tail * step : w.end;
      if ((start === w.start && end === w.end) || end - start < MIN_WORD) return w;
      changed = true;
      moved++;
      return { ...w, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000 };
    });
    return changed ? { ...seg, words } : seg;
  });
  return { segments: moved ? out : segments, moved };
}

/**
 * A Whisper segment whose loudest moment stays this far under the recording's typical line wasn't said. On one
 * recording the lines Whisper wrote over waits ("Thank you." fourteen times, "I don't know.") peaked 14.5–48 dB under
 * the median line, and the quietest line spoken 7.2 dB under it (2026-11-15).
 */
const UNHEARD_BELOW_LINES_DB = 11;
/** Under this a segment wasn't said, whatever the recording's level: a silent track's lines all sit far below it. */
export const UNHEARD_DBFS = -60;
/** A recording needs this many segments for its median line to say what its speech sounds like. */
const LINES_FOR_LEVEL = 5;
/** Read this much either side of a segment's words: a word's edge can sit a step inside its sound. */
const LINE_PAD = 0.05;

/**
 * The segments Whisper wrote over quiet, taken out. Whisper writes a line where nothing was said, "Thank you." most
 * often: on one recording fourteen of them stood over waits of up to 40 s, a pass read each as a line and kept the
 * wait around it, and the editor's cut had none of them. A spoken line's loudest moment reaches near the level the
 * recording's other lines reach, so a segment quiet throughout is taken out whole; a segment with one loud word keeps
 * all its words. A quiet line is also a muttered aside, though: "You can get a screenshot of that." sat 25 dB under
 * the speech on the same recording. The aligner tells them apart (`heard`): it finds the letters of an aside in the
 * sound and none of an invented line's, so a quiet segment whose words it placed stays. Without the aligner's word,
 * only a segment under UNHEARD_DBFS goes. `heardBefore`: it placed words of this recording before a restart, which
 * have no verdict any more.
 */
export function withoutUnheardSegments(segments: TranscriptSegment[], levels: GapLevels,
  heard: (word: TranscriptWord) => boolean | undefined = () => undefined, heardBefore = false): { segments: TranscriptSegment[]; dropped: TranscriptSegment[] } {
  const step = levels.rms.length ? (levels.to - levels.from) / levels.rms.length : 0;
  if (!step) return { segments, dropped: [] };
  const peakOf = (seg: TranscriptSegment) => {
    const words = seg.words.filter(w => !label(w.text) && normalizeTranscriptToken(w.text));
    const spanStart = words.length ? Math.min(...words.map(w => w.start))
      : !label(seg.text) && normalizeTranscriptToken(seg.text) ? seg.start : undefined;
    const spanEnd = words.length ? Math.max(...words.map(w => w.end))
      : spanStart !== undefined ? seg.end : undefined;
    if (spanStart === undefined || spanEnd === undefined) return undefined;
    const from = Math.max(0, Math.floor((spanStart - LINE_PAD - levels.from) / step));
    const to = Math.min(levels.rms.length, Math.ceil((spanEnd + LINE_PAD - levels.from) / step));
    if (to <= from) return undefined;
    let peak = 0;
    for (let i = from; i < to; i++) peak = Math.max(peak, levels.rms[i]!);
    return 20 * Math.log10(Math.max(peak, 1e-10));
  };
  const peaks = segments.map(peakOf);
  const measured = peaks.filter((p): p is number => p !== undefined).sort((a, b) => a - b);
  const typical = measured.length >= LINES_FOR_LEVEL ? measured[Math.floor(measured.length / 2)]! : undefined;
  const notHeard = (seg: TranscriptSegment) => {
    const verdicts = seg.words.map(heard).filter((v): v is boolean => v !== undefined);
    return verdicts.length > 0 && verdicts.filter(Boolean).length * 2 < verdicts.length;
  };
  // A recording none of whose words the aligner heard holds no speech, however loud it is: a music bed came back as
  // "Thank you." twice, each word stretched over 18 s, the aligner placed none of its words, and the one stray word
  // split the first sentence of the video in the transcript (2026-11-26). A line it couldn't spell has no say. One
  // word heard anywhere is speech: talk the aligner follows badly (an accent, another language, a voice over music)
  // has under half of every line heard, and would otherwise lose its whole transcript.
  const judged = segments.filter(seg => seg.words.some(w => heard(w) !== undefined));
  const noSpeech = !heardBefore && judged.length > 0 && !judged.some(seg => seg.words.some(w => heard(w)));
  const unheard = segments.map((seg, i) => (noSpeech && judged.includes(seg)) || (peaks[i] !== undefined &&
    (peaks[i]! < UNHEARD_DBFS || (typical !== undefined && peaks[i]! <= typical - UNHEARD_BELOW_LINES_DB && notHeard(seg)))));
  const dropped = segments.filter((_, i) => unheard[i]);
  return dropped.length ? { segments: segments.filter((_, i) => !unheard[i]), dropped } : { segments, dropped };
}

/** Where a stretch of the recording sits in the audio laid end to end. */
export interface HolePiece { source: number; at: number; length: number }

/** Lay the holes end to end in one 16 kHz mono WAV, silence between them. */
export async function writeHoleAudio(wavPath: string, holes: TimeRange[], out: string): Promise<HolePiece[]> {
  const wav = await openWav(wavPath);
  try {
    const pieces: HolePiece[] = [];
    const parts: Buffer[] = [];
    const spacer = Buffer.alloc(Math.round(SPACER * SAMPLE_RATE) * 2);
    let samples = 0;
    for (const hole of holes) {
      const from = Math.max(0, Math.round(hole.start * SAMPLE_RATE)), to = Math.min(wav.samples, Math.round(hole.end * SAMPLE_RATE));
      if (to <= from) continue;
      const pcm = await wav.read(from, to);
      const bytes = Buffer.alloc(pcm.length * 2);
      for (let i = 0; i < pcm.length; i++) bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i]! * 32768))), i * 2);
      parts.push(spacer, bytes);
      samples += spacer.length / 2;
      pieces.push({ source: from / SAMPLE_RATE, at: samples / SAMPLE_RATE, length: pcm.length / SAMPLE_RATE });
      samples += pcm.length;
    }
    parts.push(spacer);
    const data = Buffer.concat(parts);
    const handle = await open(out, "w");
    try { await writeFile(handle, Buffer.concat([pcmWavHeader(data.length), data])); } finally { await handle.close(); }
    return pieces;
  } finally { await wav.close(); }
}

/**
 * The words read from the laid-out audio, each back at the time it was said, one segment for each hole that held
 * any. A sound Whisper only labels is no word. A word that only repeats the one beside the hole is that word's own
 * tail or onset, read twice.
 */
export function heardInHoles(read: TranscriptSegment[], pieces: HolePiece[], segments: TranscriptSegment[]): TranscriptSegment[] {
  const existing = segments.flatMap(s => s.words).filter(spoken).sort((a, b) => a.start - b.start);
  const byPiece = new Map<HolePiece, TranscriptWord[]>();
  for (const w of read.flatMap(s => s.words)) {
    if (!spoken(w)) continue;
    const middle = (w.start + w.end) / 2;
    // The nearest stretch: a time Whisper put in the silence between two belongs to the one it is closer to.
    let piece: HolePiece | undefined, distance = Infinity;
    for (const p of pieces) {
      const d = middle < p.at ? p.at - middle : middle > p.at + p.length ? middle - (p.at + p.length) : 0;
      if (d < distance) { piece = p; distance = d; }
    }
    if (!piece || distance > SPACER / 2) continue;
    const inside = (t: number) => piece!.source + Math.min(piece!.length, Math.max(0, t - piece!.at));
    const start = inside(w.start), end = Math.max(inside(w.end), start + 0.02);
    byPiece.set(piece, [...(byPiece.get(piece) ?? []), { ...w, start, end }]);
  }
  const found: TranscriptSegment[] = [];
  for (const piece of pieces) {
    let words = (byPiece.get(piece) ?? []).sort((a, b) => a.start - b.start);
    const before = existing.filter(w => w.end <= piece.source + 0.05).at(-1), after = existing.find(w => w.start >= piece.source + piece.length - 0.05);
    const same = (a: TranscriptWord, b?: TranscriptWord) => !!b && normalizeTranscriptToken(a.text) === normalizeTranscriptToken(b.text);
    if (words.length && before && same(words[0]!, before) && piece.source - before.end < 0.5) words = words.slice(1);
    if (words.length && after && same(words.at(-1)!, after) && after.start - (piece.source + piece.length) < 0.5) words = words.slice(0, -1);
    if (!words.length) continue;
    found.push({ id: newId("seg"), start: words[0]!.start, end: words.at(-1)!.end, text: words.map(w => w.text).join(" "), words });
  }
  return found;
}

/** A found word this close to the word beside its hole can be that word's own sound. */
const READ_TWICE_GAP = 0.5;

/**
 * The transcript with the found words in it, in the order said. Words found inside a segment's own span join that segment.
 * The aligner can't spell a number, so it can end "$7.63" before the "three" is said: the hole after it then reads "3",
 * and the line reads "$7.63. 3," as if the 3 were said again. A found word that is only the end of the word before its
 * hole, or the start of the word after it, is that word's sound read twice: the word takes in its time instead.
 */
export function withHoleWords(segments: TranscriptSegment[], found: TranscriptSegment[]): TranscriptSegment[] {
  const out = segments.map(s => ({ ...s, words: s.words.map(w => ({ ...w })) }));
  const home = new Map(out.flatMap(s => s.words.map(w => [w, s] as const)));
  const existing = [...home.keys()].filter(spoken).sort((a, b) => a.start - b.start);
  const part = (piece: TranscriptWord, whole: TranscriptWord, end: boolean) => {
    const p = normalizeTranscriptToken(piece.text), w = normalizeTranscriptToken(whole.text);
    return !!p && w.length > p.length && (end ? w.endsWith(p) : w.startsWith(p));
  };
  // The aligner can place a found word outside its hole, over words already there: "…beating", read in a hole of
  // music, landed on "When I woke up". It was heard in the hole, not there.
  const covered = (w: TranscriptWord) => existing.reduce((sum, e) => sum + Math.max(0, Math.min(e.end, w.end) - Math.max(e.start, w.start)), 0);
  found = found.flatMap(f => {
    let words = f.words.filter(w => covered(w) <= (w.end - w.start) / 2);
    const before = words[0] && existing.filter(w => w.end <= words[0]!.start + 0.05).at(-1);
    if (before && part(words[0]!, before, true) && words[0]!.start - before.end < READ_TWICE_GAP) {
      before.end = Math.max(before.end, words[0]!.end);
      home.get(before)!.end = Math.max(home.get(before)!.end, before.end);
      words = words.slice(1);
    }
    const after = words.length ? existing.find(w => w.start >= words.at(-1)!.end - 0.05) : undefined;
    if (after && part(words.at(-1)!, after, false) && after.start - words.at(-1)!.end < READ_TWICE_GAP) {
      after.start = Math.min(after.start, words.at(-1)!.start);
      home.get(after)!.start = Math.min(home.get(after)!.start, after.start);
      words = words.slice(0, -1);
    }
    if (words.length === f.words.length) return [f];
    return words.length ? [{ ...f, start: words[0]!.start, end: words.at(-1)!.end, text: words.map(w => w.text).join(" "), words }] : [];
  });
  for (const f of found) {
    const host = out.find(s => s.words.some(w => w.end <= f.start + 1e-6) && s.words.some(w => w.start >= f.end - 1e-6));
    if (host) {
      host.words = [...host.words, ...f.words].sort((a, b) => a.start - b.start);
      host.text = host.words.map(w => w.text).join(" ");
    } else out.push(f);
  }
  return out.sort((a, b) => (a.words[0]?.start ?? a.start) - (b.words[0]?.start ?? b.start));
}

interface HoleInput {
  wav: string; segments: TranscriptSegment[]; tmpDir: string; signal: AbortSignal;
  /** Whole words decoded independently of the transcript, from the cached English alignment. */
  acoustic?: AcousticReading;
  /** The aligner placed words of this recording before a restart, so it holds speech whatever is heard of the rest. */
  heardBefore?: boolean;
  /** Without `read`, the words are only brought in to the sound. */
  read?(wav: string): Promise<TranscriptSegment[]>;
  align(found: TranscriptSegment[]): Promise<TranscriptSegment[]>;
  log(message: string): void;
}

/**
 * Read the holes of an aligned transcript once more and return it with the words found. `read` transcribes the
 * laid-out audio and `align` places the found words on the recording, as the caller does for the transcript itself.
 */
export async function fillTranscriptHoles(input: HoleInput) {
  const { wav, signal } = input;
  const levels = await wavLevels(wav, signal);
  const heardOnly = withoutUnheardSegments(input.segments, levels, word => alignerHeard.get(word), input.heardBefore);
  if (heardOnly.dropped.length) {
    const lines = heardOnly.dropped.map(s => `“${s.text.trim()}” at ${(s.words[0]?.start ?? s.start).toFixed(1)} s`);
    input.log(`[transcribe] took out ${lines.length} ${lines.length === 1 ? "line" : "lines"} Whisper wrote where nobody spoke: ${lines.slice(0, 6).join(", ")}${lines.length > 6 ? ", …" : ""}`);
  }
  // Placed on the sound first: a word stretched over a wait would hide the stretch the holes are looked for in.
  const { segments: fitted, moved } = wordsOnSound(heardOnly.segments, levels);
  let segments = fitted;
  if (moved) input.log(`[transcribe] brought ${moved} ${moved === 1 ? "word" : "words"} in from the quiet beside ${moved === 1 ? "it" : "them"}`);
  if (!input.read) return segments;
  // Words squeezed into times nobody could say them in are taken out, so their stretch is read again with the holes
  // (including stretches under HOLE_GAP that transcriptHoles alone wouldn't flag). Only stretches whose second reading
  // produces usable, non-squashed words replace the originals; any other stretch keeps its original segments untouched.
  const squashed = squashedStretches(segments);
  const reading = squashed.length ? withoutStretches(segments, squashed) : segments;
  const short: ShortEnding[] = [];
  const gaps = transcriptHoles(reading, levels, short);
  const keptWords = squashed.length ? reading.flatMap(s => s.words).filter(spoken).sort((a, b) => a.start - b.start) : [];
  const squashedTargets = squashed.map(r => {
    const before = keptWords.filter(w => w.end <= r.start + 1e-6).at(-1);
    const after = keptWords.find(w => w.start >= r.end - 1e-6);
    const start = Math.max(levels.from, before ? Math.max(before.end, r.start - HOLE_PAD) : r.start - HOLE_PAD);
    const end = Math.min(levels.to, after ? Math.min(after.start, r.end + HOLE_PAD) : r.end + HOLE_PAD);
    return { start, end };
  }).filter(r => r.end > r.start);
  const holes = mergeTouching([...gaps, ...squashedTargets]);
  try {
    const candidates = short.filter(s => !squashedTargets.some(h => h.start < s.end && h.end > s.previous.end));
    segments = await restoreShortEndings(input, segments, candidates);
  } catch (error) {
    signal.throwIfAborted();
    input.log(`[transcribe] couldn't check short endings: ${String(error)}`);
  }
  if (!holes.length) return segments;
  if (squashed.length) input.log(`[transcribe] read ${squashed.length} ${squashed.length === 1 ? "stretch" : "stretches"} again whose words were squeezed into times nobody could say them in: ${squashed.map(r => `${r.start.toFixed(1)}–${r.end.toFixed(1)} s`).join(", ")}`);
  // Keep each laid-out WAV within dialogueWindow's 60 s contract.
  const batches: TimeRange[][] = [];
  for (const h of holes) {
    const len = h.end - h.start;
    const last = batches.at(-1);
    if (last && last.reduce((s, x) => s + (x.end - x.start) + SPACER, SPACER) + len + SPACER <= HOLE_BATCH_SECONDS) last.push(h);
    else batches.push([h]);
  }
  const heard: TranscriptSegment[] = [];
  for (const batch of batches) {
    const laid = join(input.tmpDir, newId("holes") + ".wav");
    try {
      const pieces = await writeHoleAudio(wav, batch, laid);
      signal.throwIfAborted();
      heard.push(...heardInHoles(await input.read(laid), pieces, reading));
    } finally { await removeTemporary(laid); }
  }
  const seconds = holes.reduce((sum, h) => sum + h.end - h.start, 0);
  const chronological = () => squashed.length
    ? [...segments].sort((a, b) => (a.words[0]?.start ?? a.start) - (b.words[0]?.start ?? b.start))
    : segments;
  if (!heard.length) {
    input.log(`[transcribe] read ${holes.length} stretches without words again (${seconds.toFixed(0)} s): no speech in them`);
    return chronological();
  }
  // The stretches are a cough, a laugh, music or the end of a word the aligner closed early, where Whisper most often
  // writes a word nobody said. A found word goes in only where the aligner hears it; one it couldn't spell (a number)
  // has no verdict and stays.
  let unheard = 0;
  const placed = (await input.align(heard)).map(s => {
    const words = s.words.filter(w => alignerHeard.get(w) !== false);
    unheard += s.words.length - words.length;
    return words.length === s.words.length ? s
      : { ...s, words, text: words.map(w => w.text).join(" "), ...(words.length && { start: words[0]!.start, end: words.at(-1)!.end }) };
  }).filter(s => s.words.length);
  input.log(`[transcribe] read ${holes.length} stretches without words again (${seconds.toFixed(0)} s) and found ${placed.reduce((n, s) => n + s.words.length, 0)} words in ${placed.length} of them${unheard ? `, leaving out ${unheard} the aligner didn't hear` : ""}`);
  if (!squashed.length) return withHoleWords(segments, placed);
  const step = levels.rms.length ? (levels.to - levels.from) / levels.rms.length : 0;
  const readGap = step ? recordingGapSound(levels, step) : undefined;
  const overlaps = (seg: TranscriptSegment, r: TimeRange) => seg.start < r.end && seg.end > r.start;
  const replaced: TimeRange[] = [];
  const rejected: TimeRange[] = [];
  for (const r of squashed) {
    const inStretch = placed.filter(seg => overlaps(seg, r));
    const inWords = inStretch.flatMap(seg => seg.words).filter(spoken);
    const hasWord = inWords.some(w => w.start < r.end && w.end > r.start);
    // Check all segments in this stretch together so a loop split across two short segments is still caught.
    const stillSquashed = squashedStretches(inStretch).length > 0;
    const sound = readGap?.(r);
    const wordTime = inWords.reduce((sum, w) => sum + Math.max(0, w.end - w.start), 0);
    const tinyPartial = !!sound && sound.seconds >= 3 && inWords.length < 3 && wordTime < sound.seconds * 0.2;
    if (hasWord && !stillSquashed && !tinyPartial) replaced.push(r);
    else rejected.push(r);
  }
  const settled = rejected.length ? placed.filter(seg => !rejected.some(r => overlaps(seg, r))) : placed;
  if (!settled.length) return chronological();
  const base = replaced.length ? withoutStretches(segments, replaced) : segments;
  return withHoleWords(base, settled);
}
