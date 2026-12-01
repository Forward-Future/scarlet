/**
 * What the recording holds between two transcript words. A transcript says nothing there, and a pass that reads only
 * the transcript takes every such stretch for a pause: on one pass "You can <1.7 s> see" was trimmed as a pause that
 * held two bursts of speech the transcript had missed, a first "see" and a second "you can", and half the restart
 * stayed in the cut. An editor cutting by ear and waveform sees it at once. Scarlet measures; the model decides.
 */
import { QUIET_PHRASE_DROP_DB } from "@scarlet/shared";
import type { TimeRange, TranscriptWord } from "@scarlet/timeline";
import { dbfs, isTag, round2 } from "./analysis.js";

export interface GapLevels { from: number; to: number; rms: number[] }
export interface GapSound { seconds: number; runs: TimeRange[] }

/**
 * Where a recording is quiet: RMS and peak at most these (0..1 per bucket), RMS within QUIET_ABOVE_FLOOR_DB of the
 * recording's own floor (quietRms), and no voice detected. Cut edges go in such quiet (dialogue_check_join). Word
 * alignment keeps the words it can't confirm on sound louder than QUIET_RMS.
 */
export const QUIET_RMS = .01, QUIET_PEAK = .05;
/**
 * Quiet sits no more than this above the recording's floor. On a recording whose room tone is near -70 dBFS, a fixed
 * -40 dBFS took the dip between two words said in one breath, 38 dB above the room, for quiet: a pass's cut ended
 * there, between "this game" and "let me", and the gate applied it (2026-11-15).
 */
export const QUIET_ABOVE_FLOOR_DB = 20;
/** No floor is taken as lower than this: digital silence would leave nothing quiet. */
const LOWEST_FLOOR_RMS = 1e-4;

/** The bucket length the floor is read at, whatever the levels' own. */
const FLOOR_BUCKET = .02;

/**
 * The most the quiet ceiling sits above the room on a noisy recording. How far it goes follows how much the room's own
 * level moves: 3 dB, plus twice the rise from the room (2nd percentile) to the 10th percentile, up to 6 dB. A steady hiss
 * barely moves, so a fixed 6 dB sat 5 dB over all of it and the soft ends of words just over the hiss read as quiet;
 * rumble and traffic swing 6–9 dB, and a 3 dB ceiling missed most of their pauses. Mixed under four real recordings
 * (2026-11-23), at -40 dBFS of white noise the soft word ends called quiet fell from 58% to 8% with the same 66% of
 * pauses found, and pink and brown noise kept 75% and 58% of pauses against 49% and 28% before the headroom.
 */
const NOISE_HEADROOM_DB = { least: 3, most: 6, perSpreadDb: 2 };
/** Only lift the quiet ceiling above QUIET_RMS when speech sits clearly above the room floor and the floor is plausible room noise. */
const MIN_NOISY_ROOM_SNR_DB = 8;
const MAX_NOISY_FLOOR_RMS = 0.063; // -24 dBFS

/**
 * The RMS at or under which a bucket of these levels is quiet: QUIET_RMS on a studio recording, less on a recording
 * with a very low floor, and up to NOISE_HEADROOM_DB above the room on a noisy recording whose speech sits clearly
 * above that room (never reaching speaking level, soundFloor).
 * `step` is the levels' bucket length. The floor is read on 20 ms buckets whatever it is: finer buckets catch quieter
 * instants, and at 10 ms the floor read 2 dB lower and a breath's soft tail after a word, quiet before, became sound;
 * the edges moved past it and the joins played a quarter-second longer (2026-11-16).
 */
export function quietRms(rms: ArrayLike<number>, step = FLOOR_BUCKET): number {
  if (!rms.length) return QUIET_RMS;
  const floor = floorLevels(rms, step);
  const room = floorAt(floor, .02);
  const speechDb = typicalLevel(Array.from(rms));
  const roomDb = dbfs(room);
  // Never as loud as sound at speaking level (soundFloor): over a noisy room the fixed QUIET_RMS sat 5 dB under a soft
  // speaker's voice, and the soft ends of words, over the noise, read as quiet a cut could end in (2026-11-22).
  const speech = 10 ** (soundFloor(speechDb, roomDb) / 20);
  const spread = dbfs(floorAt(floor, .1)) - roomDb;
  const headroom = Math.min(NOISE_HEADROOM_DB.most, NOISE_HEADROOM_DB.least + NOISE_HEADROOM_DB.perSpreadDb * spread);
  const noisyHeadroom = room * 10 ** (headroom / 20);
  const ceiling = noisyHeadroom > QUIET_RMS && room <= MAX_NOISY_FLOOR_RMS && speechDb - roomDb >= MIN_NOISY_ROOM_SNR_DB
    ? noisyHeadroom
    : QUIET_RMS;
  return Math.min(ceiling, room * 10 ** (QUIET_ABOVE_FLOOR_DB / 20), speech);
}

/**
 * The peak ceiling paired with `quietBelow`: QUIET_PEAK on a quiet studio recording, scaling with the same 14 dB
 * crest factor when a noisy room lifts `quietBelow` above QUIET_RMS.
 */
export function quietPeak(quietBelow: number): number {
  return Math.max(QUIET_PEAK, quietBelow * (QUIET_PEAK / QUIET_RMS));
}

/**
 * The level of the room these levels were recorded in, as RMS (0..1): the quietest fiftieth of 20 ms buckets, whatever
 * the levels' own bucket length (`step`). A minute of dense speech still has a second of pauses, and a tenth of it is
 * already words' tails. In a quiet studio it is room tone; in a café or outdoors it is the noise the voice sits over.
 */
export function roomRms(rms: ArrayLike<number>, step = FLOOR_BUCKET): number {
  if (!rms.length) return LOWEST_FLOOR_RMS;
  return floorAt(floorLevels(rms, step), .02);
}

/** The levels on 20 ms buckets, whatever their own bucket length (`step`), quietest first. */
function floorLevels(rms: ArrayLike<number>, step: number): Float64Array {
  const k = Math.max(1, Math.round(FLOOR_BUCKET / step));
  const merged = new Float64Array(Math.ceil(rms.length / k));
  for (let i = 0; i < merged.length; i++) {
    let power = 0, n = 0;
    for (let j = i * k; j < Math.min(rms.length, (i + 1) * k); j++) { power += rms[j]! ** 2; n++; }
    merged[i] = Math.sqrt(power / n);
  }
  return merged.sort();
}

/** The level at fraction `q` of sorted floor levels, never under LOWEST_FLOOR_RMS. */
function floorAt(sorted: Float64Array, q: number): number {
  return Math.max(LOWEST_FLOOR_RMS, sorted[Math.floor(sorted.length * q)]!);
}

/** A sound this quiet and this brief, with room tone either side, is a lip tick, not a word: it does not end a silence. */
const TICK_RMS = .0056, TICK_SECONDS = .02;
/** The furthest a detector's early start is followed while the level stays quiet. */
const DETECTOR_LEAD = .75;
/** Through a detector's early start the level stays within this of the room just before it: 8 dB. A breath or a soft consonant rises past it. */
const LEAD_ABOVE_ROOM = 2.5;
/**
 * Which buckets of a reading are quiet: at room level (`quietBelow`, quietPeak) with no voice detected.
 * Two things a silence holds do not end it (2026-11-16, a 90-cut pass whose cuts waited up to 0.6 s before the voice):
 * - A tick. After a breath the quiet before a word was split by three ticks into pieces too short to trust, and the
 *   cut went before the breath instead, half a second early.
 * - The start of a detected voice, for as long as the level has not left the room it was in. A speech detector hears a
 *   word coming and began up to half a second before any sound. The level says where the word starts.
 * Given the transcript's `words`, the quiet after a word starts where the word's sound is back down at room level: what
 * sounds after that, under speaking level and in no word, up to the quiet, is a breath, and part of the pause. After
 * “yeah, it's okay” the level was at the room 0.1 s after the word, then a breath 30 dB under the voice ran 0.2 s more
 * with the detector still on. The quiet began after it, every way of asking for the cut put its edge there, and the
 * editor was already looking away from the camera (2026-11-18).
 */
export function quietBuckets(rms: ArrayLike<number>, peaks: ArrayLike<number>, from: number, step: number, voice: ReadonlyArray<{ start: number; end: number }>, quietBelow = quietRms(rms, step), words?: ReadonlyArray<TimeRange>): boolean[] {
  return quietReading(rms, peaks, from, step, voice, quietBelow, words).quiet;
}

/** A breath the quiet beside a word holds: the sound over the room between the word and the quiet, and its loudest level in dBFS. */
export interface HeldBreath extends TimeRange { db: number; side?: "after" | "before" }

/**
 * quietBuckets, and the breaths that quiet holds. The quiet is the same; the breaths it counted as part of a pause are
 * a measurement too. Whether a cut beside the word plays the breath is the model's call (`breath` on a word reference,
 * 2026-11-21): with the breath folded into the quiet, the edge padded from the word cut it whatever was asked, and nothing
 * said one was there.
 */
export function quietReading(rms: ArrayLike<number>, peaks: ArrayLike<number>, from: number, step: number, voice: ReadonlyArray<{ start: number; end: number }>, quietBelow = quietRms(rms, step), words?: ReadonlyArray<TimeRange>): { quiet: boolean[]; breaths: HeldBreath[] } {
  const n = rms.length;
  const peakBelow = quietPeak(quietBelow);
  const tickCeiling = quietBelow > QUIET_RMS ? quietBelow * 1.25 : TICK_RMS;
  const breathCeiling = Math.max(QUIET_RMS, quietBelow);
  const level = Array.from({ length: n }, (_, i) => rms[i]! <= quietBelow && peaks[i]! <= peakBelow);
  // Ticks: a short run above the room, still far under speech, between two buckets at room level.
  const most = Math.max(1, Math.round(TICK_SECONDS / step));
  for (let i = 1; i < n; i++) {
    if (level[i] || !level[i - 1]) continue;
    let k = i;
    while (k < n && k - i < most && !level[k] && rms[k]! <= tickCeiling && peaks[k]! <= peakBelow) k++;
    if (k < n && k > i && level[k]) for (let t = i; t < k; t++) level[t] = true;
  }
  const quiet: boolean[] = [], recent: number[] = [];
  let v = 0, leading = -1, led = 0, ceiling = 0;
  for (let i = 0; i < n; i++) {
    const start = from + i * step, end = start + step;
    // A span that only touches a bucket boundary (within float error) does not voice it.
    while (v < voice.length && voice[v]!.end <= start + 1e-6) v++;
    if (!(v < voice.length && voice[v]!.start < end - 1e-6)) {
      quiet.push(level[i]!);
      if (quiet[i] && rms[i]! <= quietBelow) { recent.push(rms[i]!); if (recent.length > 10) recent.shift(); } else if (!quiet[i]) recent.length = 0;
      continue;
    }
    // The detector is on. The quiet before it carries on while the level stays in that room.
    if (leading !== v) {
      leading = quiet[i - 1] && recent.length ? v : -2 - v;
      led = 0;
      ceiling = Math.min(quietBelow, LEAD_ABOVE_ROOM * recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length));
    }
    // Above that room only as a tick is: briefly, with the room after it.
    const brief = () => {
      let k = i;
      while (k < n && k - i < most && level[k] && rms[k]! > ceiling) k++;
      return k < n && level[k]! && rms[k]! <= ceiling;
    };
    const still = leading === v && led < DETECTOR_LEAD - 1e-9 && level[i]! && (rms[i]! <= ceiling || brief());
    if (!still) leading = -2 - v;
    led += step;
    quiet.push(still);
  }
  const breaths: HeldBreath[] = [];
  if (words?.length) {
    const spoken = (k: number) => words.some(w => w.start < from + (k + 1) * step - 1e-6 && w.end > from + k * step + 1e-6);
    for (let i = 1; i < n; i++) {
      if (!quiet[i] || quiet[i - 1]) continue;
      // Back from the quiet over sound under speaking level, to the earliest bucket at room level: where the word ended.
      // A soft sound between two silences, with no word or speech before it, stays sound: it may be a word nobody timed.
      let room = i, k = i - 1;
      for (; k >= 0 && !quiet[k] && rms[k]! <= breathCeiling && !spoken(k); k--) if (rms[k]! <= quietBelow && peaks[k]! <= peakBelow) room = k;
      if (k < 0 || quiet[k]) continue;
      for (let j = room; j < i; j++) quiet[j] = true;
      // What rises over the room in that stretch, a tick aside, is the breath the quiet now holds.
      let first = -1, last = -1, loudest = 0;
      for (let j = room; j < i; j++) if (!level[j]) { if (first < 0) first = j; last = j; loudest = Math.max(loudest, rms[j]!); }
      if (first >= 0) breaths.push({ start: from + first * step, end: from + (last + 1) * step, db: dbfs(loudest) });
    }
    // Symmetric forward pass: from where quiet ends, over an intake breath under speaking level and in no word,
    // to the latest stretch back at the room level that preceded it before the incoming word starts. Requiring a
    // return to the room's own level (within LEAD_ABOVE_ROOM, not merely quietBelow) for at least 0.04 s protects
    // both soft word-initial consonants and end edges padded back by quietMargin (0.02 s) from landing on the breath.
    const minTail = Math.max(1, Math.round(.04 / step));
    for (let i = n - 2; i >= 0; i--) {
      if (!quiet[i] || quiet[i + 1]) continue;
      let sum = 0, count = 0;
      for (let r = i; r >= 0 && count < 10 && quiet[r]; r--) if (rms[r]! <= quietBelow) { sum += rms[r]!; count++; }
      const roomCeiling = count ? Math.min(quietBelow, LEAD_ABOVE_ROOM * sum / count) : quietBelow;
      let room = i, runRoom = 0, k = i + 1;
      for (; k < n && !quiet[k] && rms[k]! <= breathCeiling && !spoken(k); k++) {
        if (rms[k]! <= roomCeiling && peaks[k]! <= peakBelow) {
          runRoom++;
          if (runRoom >= minTail) room = k;
        } else runRoom = 0;
      }
      if (k >= n || quiet[k] || room === i) continue;
      for (let j = i + 1; j <= room; j++) quiet[j] = true;
      let first = -1, last = -1, loudest = 0;
      for (let j = i + 1; j <= room; j++) if (rms[j]! > roomCeiling || peaks[j]! > peakBelow) { if (first < 0) first = j; last = j; loudest = Math.max(loudest, rms[j]!); }
      if (first >= 0) breaths.push({ start: from + first * step, end: from + (last + 1) * step, db: dbfs(loudest), side: "before" });
    }
  }
  return { quiet, breaths };
}

/** A gap between two words is described from this length. */
export const GAP_SECONDS = 0.4;
/** Sound counts when it is within this of the level speech sits at. A sibilant's hiss and room tone fall well under it. */
const BELOW_SPEECH_DB = 12;
/** In a stretch with little speech the 85th percentile is room tone. Nothing quieter than this counts as sound. */
const QUIETEST_SOUND_DBFS = -45;

/**
 * The level from which sound counts as at speaking level, in dBFS: within BELOW_SPEECH_DB of the level speech sits at
 * (`speechDb`), and nearer that level than the room's (`roomDb`, roomRms). In a quiet studio the room is far under the
 * voice and the first holds. Over a noisy room the noise itself is within a few dB of a quiet speaker: with pink noise
 * 10 dB under a recording that spoke at -35 dBFS, the noise read as sound no word explains in 99 of a pass's 107 pause
 * trims, and none of them was saved (2026-11-22).
 */
export function soundFloor(speechDb: number, roomDb: number): number {
  return Math.max(speechDb - BELOW_SPEECH_DB, QUIETEST_SOUND_DBFS, (speechDb + roomDb) / 2);
}
const MIN_RUN = 0.1;
/** A word's sound runs a little past its timing either way. */
const WORD_EDGE = 0.05;

/** The level speech sits at in a stretch of a recording: the 85th percentile of its levels, in dBFS. */
export function speakingLevel(levels: GapLevels): number {
  return typicalLevel([...levels.rms]);
}

function typicalLevel(samples: number[]) {
  samples.sort((a, b) => a - b);
  return dbfs(samples[Math.floor(samples.length * 0.85)] ?? 0);
}

export interface QuietPhrase extends TimeRange {
  text: string;
  fromWord: number;
  toWord: number;
  /** 85th-percentile RMS during the timed words, in dBFS. The comparisons use the nearest two seconds of speech on each side. */
  levelDbfs: number;
  beforeDbfs: number;
  afterDbfs: number;
}

const NEIGHBOR_SECONDS = 2, MAX_NEIGHBOR_GAP = 12;
export const MAX_PHRASE_SECONDS = 8;
const isSpoken = (text: string) => !!text.trim() && !isTag(text);
/** Enough overlap to compare a phrase at the boundary of two level readings. */
export const QUIET_PHRASE_CONTEXT = MAX_PHRASE_SECONDS + MAX_NEIGHBOR_GAP + NEIGHBOR_SECONDS;

/** Count each measured bucket inside a spoken word once, so waits between words cannot lower the phrase's level. */
function wordSamples(words: readonly TranscriptWord[], fromWord: number, toWord: number, levels: GapLevels, step: number, from: number, to: number): number[] {
  const samples: number[] = [];
  const index = (t: number) => Math.ceil((t - levels.from) / step - .5);
  let next = Math.max(0, index(from));
  for (let i = fromWord; i <= toWord; i++) {
    const w = words[i]!;
    if (!isSpoken(w.text)) continue;
    next = Math.max(next, index(w.start));
    const until = Math.min(index(Math.min(to, w.end)), levels.rms.length);
    while (next < until) samples.push(levels.rms[next++]!);
  }
  return samples;
}

/** 85th-percentile RMS in dBFS for spoken words[fromWord..toWord] inside `levels`, or undefined if too brief to measure. */
export function measureWordRangeLevel(words: readonly TranscriptWord[], fromWord: number, toWord: number, levels: GapLevels): number | undefined {
  const step = (levels.to - levels.from) / levels.rms.length;
  if (!(step > 0 && step <= .031)) return undefined;
  const samples = wordSamples(words, fromWord, toWord, levels, step, levels.from, levels.to);
  return samples.length * step >= MIN_RUN - 1e-6 ? typicalLevel(samples) : undefined;
}

/** Short transcribed phrases between pauses that are much softer (muttered or aside) than the speech on both sides. */
export function quietPhrases(words: readonly TranscriptWord[], levels: GapLevels, settledThrough = Infinity): QuietPhrase[] {
  const step = (levels.to - levels.from) / levels.rms.length;
  if (!(step > 0 && step <= .031)) return [];
  const until = Math.min(levels.to, settledThrough);
  type Phrase = TimeRange & { fromWord: number; toWord: number };
  const phrases: Phrase[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w.start >= until) break;
    if (w.start < levels.from || w.end > until || w.end < w.start || !isSpoken(w.text)) continue;
    const previous = phrases.at(-1);
    if (previous && w.start - previous.end < GAP_SECONDS - 1e-6) {
      previous.toWord = i;
      previous.end = Math.max(previous.end, w.end);
    } else phrases.push({ fromWord: i, toWord: i, start: w.start, end: w.end });
  }
  const phraseRms = phrases.map(p => wordSamples(words, p.fromWord, p.toWord, levels, step, p.start, p.end));
  const target = Math.max(1, Math.round(NEIGHBOR_SECONDS / step));
  // Gather up to NEIGHBOR_SECONDS of nearby speech within MAX_NEIGHBOR_GAP so two short quiet phrases do not mask each other.
  const neighborLevel = (i: number, dir: -1 | 1) => {
    const samples: number[] = [];
    const anchor = dir < 0 ? phrases[i]!.start : phrases[i]!.end;
    for (let j = i + dir; j >= 0 && j < phrases.length && samples.length < target; j += dir) {
      const q = phrases[j]!;
      const gap = dir < 0 ? anchor - q.end : q.start - anchor;
      if (gap > MAX_NEIGHBOR_GAP) break;
      const qs = phraseRms[j]!;
      const take = Math.min(qs.length, target - samples.length);
      if (dir < 0) {
        for (let k = qs.length - take; k < qs.length; k++) samples.push(qs[k]!);
      } else {
        for (let k = 0; k < take; k++) samples.push(qs[k]!);
      }
    }
    return samples.length * step >= MIN_RUN - 1e-6 ? typicalLevel(samples) : undefined;
  };
  const found: QuietPhrase[] = [];
  for (let i = 1; i < phrases.length - 1; i++) {
    const p = phrases[i]!;
    if (p.end - p.start > MAX_PHRASE_SECONDS) continue;
    const own = phraseRms[i]!;
    if (own.length * step < MIN_RUN - 1e-6) continue;
    const levelDbfs = typicalLevel(own.slice());
    const beforeDbfs = neighborLevel(i, -1);
    const afterDbfs = neighborLevel(i, 1);
    // At least QUIET_PHRASE_DROP_DB (12 dB, ~4x quieter in amplitude) below both neighboring deliveries.
    if (beforeDbfs === undefined || afterDbfs === undefined || Math.min(beforeDbfs, afterDbfs) - levelDbfs < QUIET_PHRASE_DROP_DB) continue;
    const text = words.slice(p.fromWord, p.toWord + 1).filter(w => isSpoken(w.text)).map(w => w.text.trim()).join(" ");
    found.push({ ...p, text, levelDbfs, beforeDbfs, afterDbfs });
  }
  return found;
}

/** The room level of this recording in dBFS, shared by gaps measured from the same RMS buckets. */
export function roomLevel(levels: GapLevels): number {
  return dbfs(roomRms(levels.rms, (levels.to - levels.from) / levels.rms.length));
}

/**
 * Sound at speaking level between two words: every run of a tenth of a second or more, clear of each word's own
 * edge. A stretch that does not end on words, such as a range being removed, is read whole with `edge` 0. Undefined
 * when the levels do not cover the gap.
 */
export function gapSound(levels: GapLevels, gap: TimeRange, speechDb = speakingLevel(levels), edge = WORD_EDGE, roomDb?: number): GapSound | undefined {
  const step = (levels.to - levels.from) / levels.rms.length;
  const start = gap.start + edge, end = gap.end - edge;
  if (!levels.rms.length || step <= 0 || gap.start < levels.from - 1e-6 || gap.end > levels.to + 1e-6) return undefined;
  const floor = soundFloor(speechDb, roomDb ?? roomLevel(levels));
  const runs: TimeRange[] = [];
  let open: number | undefined;
  const close = (at: number) => {
    if (open !== undefined && at - open >= MIN_RUN - 1e-6) runs.push({ start: round2(open), end: round2(at) });
    open = undefined;
  };
  for (let i = Math.max(0, Math.floor((start - levels.from) / step)); i < levels.rms.length; i++) {
    const from = Math.max(start, levels.from + i * step), to = Math.min(end, levels.from + (i + 1) * step);
    // A start on a bucket's edge can round into the bucket before it, which then has no width here: read on. Stopping
    // there read the “five point five” after “Opus” as quiet, and a pause trim took it out (2026-11-16).
    if (to <= from) {
      if (levels.from + i * step >= end) break;
      continue;
    }
    if (dbfs(levels.rms[i]!) >= floor) open ??= from;
    else close(from);
  }
  close(end);
  return { seconds: round2(runs.reduce((sum, r) => sum + r.end - r.start, 0)), runs };
}

/** One clause for the model: how much of a gap is sound, and where. */
export function describeGapSound(sound: GapSound): string {
  return sound.runs.length
    ? `${sound.seconds.toFixed(2)} s of it sound at speaking level that no word explains (${sound.runs.map(r => `${r.start.toFixed(2)}–${r.end.toFixed(2)}`).join(", ")})`
    : "quiet";
}
