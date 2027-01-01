/**
 * The finished edit read back: each join's sound, as the edit plays it, transcribed afresh and set beside the words the
 * closing check takes it to play.
 *
 * Everything else the closing check reads comes from the recording: its transcript, the dialogue scan's pages, the
 * letters its speech model hears near an edge. When those are wrong, the edit they describe isn't the edit that plays.
 * On one recording the transcript put a burst of retakes 7 s late, a pass cut by it, and its sign-off played “…review
 * it. ‖ that we have today are going to need to be rethought in the era of AI”, the first half of the sentence gone;
 * every reading of the recording passed the join, and Whisper run on the finished edit heard the half sentence at once
 * (2026-11-30). This hears what the viewer hears at each join, on its own, so a join whose sound doesn't say what the
 * check was told goes back to the pass with both readings.
 */
import { createHash, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { heardAudio, heardAudioKey, removeTemporary, resolveMediaFileAsync } from "@scarlet/render";
import { canonicalTranscriptionLanguage, normalizeTranscriptToken, type ReadBackJoin } from "@scarlet/shared";
import type { MediaAsset, Project, TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { clip as clipText } from "../logText.js";
import { getReadBackProvider, type TranscriptionProvider } from "../transcribe/index.js";
import { pcmWavHeader } from "../transcribe/wordAlign.js";
import { round3 } from "../util.js";
import { pageWhisperLane, whisperLane, type AudioLane } from "./audioWork.js";
import { editorFirst } from "./editorFirst.js";
import { availableMemory } from "./machine.js";
import { recordingWav, type RecordingAudio } from "./recordingAudio.js";
import { transcriptLanguage } from "./transcriptReader.js";

const RATE = 16000;
/** Seconds of each side of a join read back: a sentence's worth either side, so a clause cut off reads as one. */
export const READ_BACK_SIDE = 3;
/** Silence between two joins laid end to end, so Whisper ends one before it begins the next. */
const SPACER = 1;
/** Stay inside one 30 s Whisper window so concatenated joins don't carry decoder context across chunks. */
const BATCH_SECONDS = 28;
/** Cap wall-clock time spent reading back in one check so slower CPUs or CrisperWhisper-only setups never hit tool timeouts. */
const MAX_READ_BACK_MS = 60_000;
/** Memory to have free before the second Whisper hears a batch too: a model of its own takes 1.1 GB. */
const SECOND_WHISPER_ROOM = 4 * 1024 ** 3;
/** A word this near the join, either side, is the join's: what plays there decides whether the join reads. */
const NEAR_JOIN = 1.2;
/** The words either side of the join the transcript says play, compared with what is heard. */
const NEAR_WORDS = 3;
/** Sounds, not words: neither reading is asked to agree on them. */
const FILLERS = new Set(["um", "uh", "uhm", "umm", "hmm", "mm", "mhm", "ah", "er", "erm", "eh", "oh"]);
/** Two ways to write what was said, which two transcriptions of one sound pick between. */
const SAID_AS: Record<string, string[]> = { gonna: ["going", "to"], wanna: ["want", "to"], gotta: ["got", "to"], kinda: ["kind", "of"], sorta: ["sort", "of"],
  alright: ["all", "right"], ok: ["okay"], cause: ["because"], cuz: ["because"], til: ["until"], till: ["until"] };
/** A heard word this near either end of a window is the edge of the sound read, half a word or a guess at what follows. */
const WINDOW_EDGE = .4;
/** The languages Whisper reads, by its own codes. */
const WHISPER_LANGUAGES: ReadonlySet<string> = new Set(("en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk " +
  "br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue").split(" "));
/** Its codes for Filipino and Javanese, which aren't the standard ones. */
const WHISPER_CODES: Record<string, string> = { fil: "tl", jv: "jw" };

/** A number said out (“sixty-five”, “point”): one transcription writes it in figures, the other in words. */
const NUMBER_WORD = /^(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:one|two|three|four|five|six|seven|eight|nine)?|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|hundred|thousand|million|billion|trillion|point|percent)$/;
/** One word as both readings are compared: its tokens, a written-out form standing for the same sound. Numbers aren't compared. */
const tokens = (text: string): string[] => {
  const t = normalizeTranscriptToken(text).replace(/['-]/g, "");
  if (!t || FILLERS.has(t) || /\d/.test(t) || NUMBER_WORD.test(t)) return [];
  return SAID_AS[t] ?? [t];
};

/** Edit distance between two short words. */
function distance(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length]!;
}
/**
 * Two spellings of one word: the same token, one a cut-off start of the other (“goi-”, “going”), or close enough that two
 * transcriptions of a name differ by them (“Kobaysi”, “Kobayese”).
 */
function sameWord(a: string, b: string) {
  if (a === b) return true;
  // A cut-off start has a syllable at least: “we” is a word of its own, not the start of “were”.
  if (Math.min(a.length, b.length) >= 3 && (a.startsWith(b) || b.startsWith(a))) return true;
  const longest = Math.max(a.length, b.length);
  if (longest < 4) return false;
  return distance(a, b) <= (longest < 5 ? 1 : Math.floor(longest / 3));
}

/** One side of a join as the read-back hears it: a stretch of one recording, where it plays and which clip plays it. */
export interface ReadBackSide { mediaId: string; clipId: string; trackId: string; timelineStart: number; timelineEnd: number; source: TimeRange; speed?: number }
/** A word the closing check takes the edit to play, in timeline seconds, with the clip that plays it. */
export interface ExpectedWord { said: string; start: number; end: number; clip: string }
/** A word heard in a join's read-back, in seconds from the start of the join's window (the out side first). */
interface HeardWord { text: string; start: number; end: number }

/** What a join's window holds: where its out side ends in the laid-out audio, and how long the window is. */
interface Window { key: string; out: ReadBackSide; in: ReadBackSide; outFrom: number; inTo: number; outLength: number; length: number; language?: string }

/** Each window read, by its sound: a later version that keeps the join reads it from here. `solo` marks a join read alone rather than concatenated with others. */
const heardWindows = new Map<string, { words: HeardWord[]; solo: boolean }>();
const HEARD_KEPT = 5000;

/** Longest common subsequence of two token lists, as the indices of each list it matches. */
export function matchWords(a: readonly string[], b: readonly string[]) {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) for (let j = n - 1; j >= 0; j--)
    dp[i]![j] = sameWord(a[i]!, b[j]!) ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const inA = new Set<number>(), inB = new Set<number>();
  for (let i = 0, j = 0; i < m && j < n;) {
    if (sameWord(a[i]!, b[j]!) && dp[i]![j] === dp[i + 1]![j + 1]! + 1) { inA.add(i); inB.add(j); i++; j++; }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return { inA, inB };
}

/**
 * Whether a join's read-back says what the closing check was told it plays. `expected` and `heard` are in seconds from
 * the window's start, with the join at `joinAt`, and `length` is the window's. `missing` are the words the transcript
 * says play beside the join that the read-back didn't hear, and `extra` the words heard beside it that the transcript
 * doesn't have. A join plays something else when the two readings disagree both ways there, by three words or more on
 * one count (`differs`): a word or two one of them drops, or hears another way (“one other thing”, “one of the thing”),
 * is how any two transcriptions differ, and Whisper reading a few seconds on their own drops a word at either end often
 * enough (on one 15-minute edit, 9 of 108 joins dropped two or more words beside the join with nothing else heard in
 * their place, 2026-11-30). A phrase heard twice isn't read here: Whisper repeats itself where a window's sound
 * stops, and the closing check's restart reading lists the repeats the edit plays.
 */
export function compareReadBack(expected: readonly HeardWord[], heard: readonly HeardWord[], joinAt: number, length = Infinity) {
  const spread = (list: readonly HeardWord[]) => list.flatMap(w => tokens(w.text).map(token => ({ ...w, token })));
  const e = spread(expected);
  // What the read-back heard beyond the first and last word the reading gives can't be checked against it: the window
  // cuts into a word there, and Whisper finishes the sentence it began.
  const from = (e[0]?.start ?? 0) - WINDOW_EDGE, to = (e.at(-1)?.end ?? length) + WINDOW_EDGE;
  const h = spread(heard).filter(w => (w.start + w.end) / 2 >= Math.max(from, 0) && (w.start + w.end) / 2 <= Math.min(to, length));
  const { inA, inB } = matchWords(e.map(w => w.token), h.map(w => w.token));
  const middle = (w: HeardWord) => (w.start + w.end) / 2;
  const before = e.map((w, i) => ({ w, i })).filter(({ w }) => middle(w) < joinAt).slice(-NEAR_WORDS);
  const after = e.map((w, i) => ({ w, i })).filter(({ w }) => middle(w) >= joinAt).slice(0, NEAR_WORDS);
  const words = (list: Array<HeardWord & { token: string }>) => list.filter((w, k) => k === 0 || list[k - 1]!.text !== w.text || list[k - 1]!.start !== w.start).map(w => w.text.trim());
  const missing = words([...before, ...after].filter(({ i }) => !inA.has(i)).map(({ w }) => w));
  const extra = words(h.filter((w, j) => !inB.has(j) && Math.abs(middle(w) - joinAt) <= NEAR_JOIN));
  return { missing, extra, differs: missing.length >= 2 && extra.length >= 2 && Math.max(missing.length, extra.length) >= 3 };
}

/** Lay the windows' sound end to end, silence between, and say where each window starts in it. */
async function layOut(windows: readonly Window[], audio: (mediaId: string) => Promise<RecordingAudio>) {
  const parts: Buffer[] = [], starts: number[] = [];
  const spacer = Buffer.alloc(Math.round(SPACER * RATE) * 2);
  let samples = 0;
  const add = (pcm: Int16Array) => {
    parts.push(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    samples += pcm.length;
  };
  for (const w of windows) {
    parts.push(spacer);
    samples += spacer.length / 2;
    starts.push(samples / RATE);
    const outPcm = await (await audio(w.out.mediaId)).pcm(w.outFrom, w.out.source.end);
    add(outPcm);
    // Silence for any of the out or in side the recording didn't have, so each side and the next window start where expected.
    const shortOut = Math.round(w.outLength * RATE) - outPcm.length;
    if (shortOut > 0) add(new Int16Array(shortOut));
    const inPcm = await (await audio(w.in.mediaId)).pcm(w.in.source.start, w.inTo);
    add(inPcm);
    const shortIn = Math.round((w.length - w.outLength) * RATE) - inPcm.length;
    if (shortIn > 0) add(new Int16Array(shortIn));
  }
  parts.push(spacer);
  return { data: Buffer.concat(parts), starts };
}

/** An unread join stays in the clock of the edit so a passage staged for review can be excluded. */
type UnreadJoin = { at: number; reason: "speed-or-media" | "language" | "time-cap" | { error: string } };

export function unreadPlaybackReason(unread: readonly UnreadJoin[]) {
  const reasons = new Set<string>();
  let skipped = 0, language = 0, timedOut = 0;
  for (const { reason } of unread) {
    if (reason === "speed-or-media") skipped++;
    else if (reason === "language") language++;
    else if (reason === "time-cap") timedOut++;
    else reasons.add(reason.error);
  }
  if (skipped) reasons.add(`${skipped} ${skipped === 1 ? "join used" : "joins used"} a different playback speed or had missing source media.`);
  if (language) reasons.add(`${language} ${language === 1 ? "join is" : "joins are"} in a language the local model doesn't read.`);
  if (timedOut) reasons.add(`${timedOut} ${timedOut === 1 ? "join was" : "joins were"} left unread at the time cap.`);
  return [...reasons].join(" ") || undefined;
}

const joinTime = (out: ReadBackSide, inn: ReadBackSide) =>
  round3(out.timelineEnd > inn.timelineStart ? (out.timelineEnd + inn.timelineStart) / 2 : inn.timelineStart);

/**
 * Read back every join in `joins` that hasn't been read on its sound before, and compare each with `expected`, the
 * words the check's own reading says the edit plays. Joins played faster or slower than they were recorded, or in a
 * language Whisper doesn't read, are named in `unread` instead, as are all of them when no local transcription is set up:
 * a cloud service would bill every read.
 */
export async function readBackJoins(ctx: Ctx, project: Project, joins: ReadonlyArray<[ReadBackSide, ReadBackSide]>, expected: readonly ExpectedWord[],
  signal: AbortSignal, opts: { provider?: TranscriptionProvider; budgetMs?: number } = {}): Promise<{ joins: ReadBackJoin[]; read: number; unread: UnreadJoin[] }> {
  if (!joins.length) return { joins: [], read: 0, unread: [] };
  const unavailable = (error: string) => ({ joins: [], read: 0, unread: joins.map(([out, inn]) => ({ at: joinTime(out, inn), reason: { error } })) });
  const chosen = opts.provider ? { provider: opts.provider } : await getReadBackProvider(ctx);
  const provider = chosen.provider;
  if (!provider || provider.name !== "whispercpp")
    return unavailable(chosen.reason ?? "The edit is read back only with local transcription.");
  const mediaOf = (id: string) => project.media.find(m => m.id === id);
  const label = provider.modelLabel ?? provider.localModel ?? provider.name;
  const configuredLang = ctx.settings().transcription.language;
  const readLanguage = (media: MediaAsset) => {
    const lang = transcriptLanguage(ctx, project.id, media) || (configuredLang === "auto" ? undefined : configuredLang);
    if (!lang || lang === "auto") return undefined;
    // Transcripts from ElevenLabs were saved with three letters (“deu”), which Whisper refuses.
    const code = lang.length === 3 ? canonicalTranscriptionLanguage(lang) : lang;
    return WHISPER_CODES[code] ?? code;
  };
  // Finding it reads through the whole transcript, and hundreds of joins share a few recordings.
  const languages = new Map<string, string | undefined>();
  const languageOf = (media: MediaAsset) => {
    if (!languages.has(media.id)) languages.set(media.id, readLanguage(media));
    return languages.get(media.id);
  };
  const stamp = (m: MediaAsset) => m.hash ?? m.path;
  const windows: Window[] = [];
  const unread: UnreadJoin[] = [];
  for (const [out, inn] of joins) {
    const outMedia = mediaOf(out.mediaId), inMedia = mediaOf(inn.mediaId);
    if ((out.speed ?? 1) !== 1 || (inn.speed ?? 1) !== 1 || !outMedia || !inMedia) {
      unread.push({ at: joinTime(out, inn), reason: "speed-or-media" });
      continue;
    }
    const outFrom = Math.max(out.source.start, out.source.end - READ_BACK_SIDE), inTo = Math.min(inn.source.end, inn.source.start + READ_BACK_SIDE);
    const language = languageOf(outMedia) ?? languageOf(inMedia);
    // Whisper takes a language's name too, but refuses a code it doesn't know, and with it every other join of the edit.
    if (language && /^[a-z]{2,3}$/i.test(language) && !WHISPER_LANGUAGES.has(language)) {
      unread.push({ at: joinTime(out, inn), reason: "language" });
      continue;
    }
    const key = JSON.stringify([label, language ?? "auto", out.mediaId, stamp(outMedia), heardAudioKey(heardAudio(outMedia)), round3(outFrom), round3(out.source.end),
      inn.mediaId, stamp(inMedia), heardAudioKey(heardAudio(inMedia)), round3(inn.source.start), round3(inTo)]);
    const outLength = out.source.end - outFrom;
    windows.push({ key, out, in: inn, outFrom, inTo, outLength, length: outLength + inTo - inn.source.start, language });
  }
  // Deduplicate identical join keys (e.g. reused footage) so the same sound is never transcribed twice in one call.
  const seenKeys = new Set<string>();
  const unheard = windows.filter(w => !heardWindows.has(w.key) && !seenKeys.has(w.key) && !!seenKeys.add(w.key));
  const recordings = new Map<string, Promise<RecordingAudio>>();
  const audio = (mediaId: string) => {
    let read = recordings.get(mediaId);
    if (!read) {
      const media = mediaOf(mediaId)!;
      read = resolveMediaFileAsync(ctx.paths.media(project.id), media).then(file => {
        if (!file) throw new Error("The source recording is unavailable.");
        return recordingWav(ctx, project.id, mediaId, file, signal, heardAudio(media));
      });
      recordings.set(mediaId, read);
    }
    return read;
  };
  const budgetMs = opts.budgetMs ?? MAX_READ_BACK_MS;
  const began = performance.now();
  let newlyRead = 0;
  let confirmedSolo = 0;
  let timedOut = 0;
  const found: ReadBackJoin[] = [];
  let readCount = 0;
  const lane = pageWhisperLane(ctx, provider.separateWhisperLane), spare = whisperLane(ctx, provider.separateWhisperLane);
  /** Whether a lane may hear a batch now. The spare one's Whisper is a second beside the first: only while nothing else wants it and the computer has room. */
  const open = (reader: AudioLane) => reader === lane || reader.idle && !editorFirst.editorActive() && (availableMemory() ?? 0) >= SECOND_WHISPER_ROOM;
  const readBatch = async (batch: readonly Window[], language: string | undefined, reader = lane, until = signal) => {
    const { data, starts } = await layOut(batch, audio);
    const wav = join(ctx.paths.tmp, `read-back-${randomUUID()}.wav`);
    try {
      await writeFile(wav, Buffer.concat([pcmWavHeader(data.length), data]));
      // Leave prompt empty so whisper-cli passes `-mc 0` and doesn't carry text context into a repetition loop across joins.
      // Asked again here: while the sound was laid out a transcript can have taken the lane, and it keeps it for minutes.
      const result = await (open(reader) ? reader : lane).run({ mediaId: batch[0]!.out.mediaId, kind: "page", asked: true }, until,
        () => provider.transcribe({ path: wav, tmpDir: ctx.paths.tmp, language, dialogueWindow: {}, signal: until }));
      const words = result.segments.flatMap(s => s.words).filter(w => w.text.trim());
      const heard = batch.map(() => [] as HeardWord[]);
      for (const w of words) {
        // The window the word's middle is in, or the nearest: a time Whisper put in the silence between belongs to the closer.
        const middle = (w.start + w.end) / 2;
        let best = -1, distance = Infinity;
        batch.forEach((win, i) => {
          const d = middle < starts[i]! ? starts[i]! - middle : middle > starts[i]! + win.length ? middle - starts[i]! - win.length : 0;
          if (d < distance) { best = i; distance = d; }
        });
        if (best < 0 || distance > SPACER / 2) continue;
        heard[best]!.push({ text: w.text, start: w.start - starts[best]!, end: w.end - starts[best]! });
      }
      const solo = batch.length === 1;
      batch.forEach((win, i) => heardWindows.set(win.key, { words: heard[i]!, solo }));
      while (heardWindows.size > HEARD_KEPT) heardWindows.delete(heardWindows.keys().next().value!);
      return heard;
    } finally { await removeTemporary(wav); }
  };

  try {
    // Joins laid end to end within one Whisper chunk per language, in the lane a pass's scan pages take.
    const byLanguage = new Map<string, Window[]>();
    for (const w of unheard) {
      const group = w.language ?? "";
      byLanguage.set(group, [...(byLanguage.get(group) ?? []), w]);
    }
    const batches: Array<{ language?: string; windows: Window[] }> = [];
    for (const [group, list] of byLanguage) {
      const language = group || undefined;
      for (const w of list) {
        const last = batches.at(-1);
        if (last && last.language === language && last.windows.reduce((s, x) => s + x.length + SPACER, SPACER) + w.length + SPACER <= BATCH_SECONDS)
          last.windows.push(w);
        else batches.push({ language, windows: [w] });
      }
    }
    // A batch is heard the same whichever Whisper reads it, so the one beside the pages' takes some while nothing else
    // wants it: 45 joins took a median 7.3 s so and 9.2 s one batch at a time (M3 Ultra, 2026-12-16).
    const stop = new AbortController(), until = AbortSignal.any([signal, stop.signal]);
    let next = 0;
    const readFrom = async (reader: AudioLane) => {
      while (next < batches.length && (next === 0 || performance.now() - began < budgetMs) && open(reader)) {
        until.throwIfAborted();
        const { language, windows: batch } = batches[next++]!;
        await readBatch(batch, language, reader, until);
        newlyRead += batch.length;
      }
    };
    // One that fails stops the other, and neither is left reading recordings that are let go of below.
    await Promise.all([...new Set([lane, spare])].map(reader => readFrom(reader).catch(error => stop.abort(error))));
    until.throwIfAborted();

    for (const w of windows) {
      let cached = heardWindows.get(w.key);
      if (!cached) {
        unread.push({ at: joinTime(w.out, w.in), reason: "time-cap" });
        timedOut++;
        continue;
      }
      readCount++;
      // The window's clock: the out side from its start, the in side from where the out side ends. A crossfade plays
      // both at once, so each word goes by the clip that plays it.
      const outAt = w.out.timelineEnd - w.outLength, inAt = w.in.timelineStart, inEnd = inAt + w.length - w.outLength;
      const middle = (x: ExpectedWord) => (x.start + x.end) / 2;
      const words = expected.flatMap(x => {
        if (x.clip === w.out.clipId && middle(x) >= outAt && middle(x) < w.out.timelineEnd) return [{ text: x.said, start: x.start - outAt, end: x.end - outAt }];
        if (x.clip === w.in.clipId && middle(x) >= inAt && middle(x) < inEnd) return [{ text: x.said, start: w.outLength + x.start - inAt, end: w.outLength + x.end - inAt }];
        return [];
      })
        // A word the window cuts into is only half heard.
        .filter(x => x.start >= -.05 && x.end <= w.length + .05)
        .sort((a, b) => a.start - b.start);
      let verdict = compareReadBack(words, cached.words, w.outLength, w.length);
      if (!verdict.differs) continue;
      // A concatenated batch can send Whisper into a repetition loop across unrelated joins: confirm any batch mismatch solo.
      if (!cached.solo) {
        signal.throwIfAborted();
        if (confirmedSolo > 0 && performance.now() - began >= budgetMs + 10_000) {
          unread.push({ at: joinTime(w.out, w.in), reason: "time-cap" });
          timedOut++;
          continue;
        }
        const [soloWords] = await readBatch([w], w.language);
        confirmedSolo++;
        cached = { words: soloWords!, solo: true };
        verdict = compareReadBack(words, cached.words, w.outLength, w.length);
        if (!verdict.differs) continue;
      }
      const text = (list: readonly HeardWord[]) => {
        const before = list.filter(x => (x.start + x.end) / 2 < w.outLength).map(x => x.text.trim()).join(" ");
        const after = list.filter(x => (x.start + x.end) / 2 >= w.outLength).map(x => x.text.trim()).join(" ");
        return `${before} ‖ ${after}`.trim();
      };
      const at = joinTime(w.out, w.in);
      found.push({ id: createHash("sha256").update(JSON.stringify(["read-back", w.out.trackId, w.out.mediaId, round3(w.out.source.end), w.in.mediaId, round3(w.in.source.start)])).digest("hex").slice(0, 20),
        at, mediaId: w.out.mediaId, out: round3(w.out.source.end), in: round3(w.in.source.start), ...(w.in.mediaId !== w.out.mediaId && { inMediaId: w.in.mediaId }),
        heard: text(cached.words), expected: text(words), missing: verdict.missing, extra: verdict.extra });
    }
  } catch (err) {
    signal.throwIfAborted();
    ctx.log(`[dialogue] couldn't read the edit back: ${clipText((err as Error)?.message ?? String(err))}`);
    return unavailable(`The edit couldn't be read back: ${(err as Error)?.message ?? String(err)}`);
  } finally {
    for (const read of recordings.values()) void read.then(r => r.release(), () => {});
  }
  if (newlyRead || confirmedSolo || timedOut) ctx.log(`[dialogue] read back ${newlyRead} of ${windows.length} joins of the edit with ${label} in ${Math.round(performance.now() - began)} ms${confirmedSolo ? ` (${confirmedSolo} confirmed solo)` : ""}${timedOut ? ` (${timedOut} left unread after time cap)` : ""}`);
  return { joins: found.sort((a, b) => a.at - b.at), read: readCount, unread };
}
