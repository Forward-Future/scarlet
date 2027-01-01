/**
 * Silence filtering for short voice dictation recordings (`/speech` and voice notes).
 * Whisper often hallucinates short sign-offs ("Thank you.", "Thanks for watching.") when fed
 * silence or steady room tone with no speech. Combining per-segment loudness (`withoutUnheardSegments`)
 * with WebRTC voice activity detection keeps genuine speech while dropping silent hallucinations.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { removeTemporary, speechActivityOf } from "@scarlet/render";
import { newId, type TranscriptSegment } from "@scarlet/timeline";
import { clip } from "../logText.js";
import { extractWav } from "../render/ffmpeg.js";
import { isPcmMonoWav } from "../util.js";
import { SAMPLE_RATE } from "./ctcAlign.js";
import { spokenText, type TranscriptionProvider } from "./index.js";
import { isPromptEcho, spokenTimesToClocks } from "./dictationHints.js";
import { editorFirst } from "../services/editorFirst.js";
import { cpuBusy, cpuTicks, graphicsLoad, loadText } from "../services/machine.js";
import { UNHEARD_DBFS, wavLevels, withoutUnheardSegments } from "./transcriptHoles.js";
import { openWav, pcmWavHeader } from "./wordAlign.js";

/** Quiet room tone ceiling (dBFS) under which zero voice activity means nobody spoke. */
const QUIET_ROOM_DBFS = -45;
/** Minimum WebRTC VAD speech duration (seconds) to treat a recording as containing voice. */
const MIN_VOICE_SECONDS = 0.06;
/** Warm-up frames (0.3 s) fed to WebRTC VAD from the recording's quietest frames so steady room noise adapts before frame 0. */
const VAD_WARMUP_SECONDS = 0.3;
/** Maximum speech window length `speechActivityOf` accepts per call (leaving room for warm-up). */
const VAD_WINDOW_SECONDS = 59;
/** Padding kept on either side when trimming dead air from the start/end of a dictation. */
const TRIM_PAD_SECONDS = 0.25;
/** Only write a trimmed copy when doing so removes at least this much leading/trailing silence. */
const MIN_TRIM_SAVED_SECONDS = 0.5;
/** Never trim a recording shorter than this. */
const MIN_TRIMMED_SECONDS = 0.3;

type DictationLevels = Awaited<ReturnType<typeof wavLevels>>;

/** Common Whisper silence hallucinations (normalized: lowercased, no punctuation). */
const SILENCE_HALLUCINATIONS = new Set([
  "thank you",
  "thank you very much",
  "thank you so much",
  "thanks",
  "thanks for watching",
  "thank you for watching",
  "thanks for listening",
  "thank you for listening",
  "thanks for viewing",
  "thank you for viewing",
  "please subscribe",
  "like and subscribe",
  "see you next time",
  "you",
]);

/** Whether `text` matches a known Whisper silence hallucination once punctuation and casing are stripped. */
export function isSilenceHallucination(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return true;
  if (SILENCE_HALLUCINATIONS.has(normalized)) return true;
  // Whisper can write back the example it was prompted with (dictationHints.ts) when nobody spoke.
  if (isPromptEcho(text)) return true;
  return /^(?:subtitles|captions|translated|transcribed) by\b/.test(normalized);
}

const reason = (error: unknown) => clip(error instanceof Error ? error.message : String(error));

async function totalVoiceSeconds(wavPath: string, signal?: AbortSignal, log?: (message: string) => void): Promise<number | undefined> {
  const wav = await openWav(wavPath);
  try {
    if (wav.samples === 0) return 0;
    const frameSamples = SAMPLE_RATE / 50; // 20 ms
    const warmupSamples = Math.round(VAD_WARMUP_SECONDS * SAMPLE_RATE);
    // Estimate the room's noise floor from the quietest 20 ms frame in the first chunk so WebRTC VAD
    // adapts to steady mic hiss/AC hum before classifying frame 0 (matching waveform.ts's 0.3 s warm-up).
    const probeLen = Math.min(wav.samples, VAD_WINDOW_SECONDS * SAMPLE_RATE);
    const probeFloats = await wav.read(0, probeLen);
    let quietStart = 0, quietEnergy = Infinity;
    for (let off = 0; off + frameSamples <= probeFloats.length; off += frameSamples) {
      let e = 0;
      for (let k = off; k < off + frameSamples; k++) e += probeFloats[k]! * probeFloats[k]!;
      if (e < quietEnergy) { quietEnergy = e; quietStart = off; }
    }
    const warmup = new Int16Array(warmupSamples);
    if (probeFloats.length >= frameSamples) {
      for (let i = 0; i < warmupSamples; i++) {
        const s = probeFloats[quietStart + (i % frameSamples)]!;
        warmup[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32768)));
      }
    }

    let voiceSeconds = 0;
    const chunkSamples = VAD_WINDOW_SECONDS * SAMPLE_RATE;
    for (let offset = 0; offset < wav.samples; offset += chunkSamples) {
      signal?.throwIfAborted();
      const end = Math.min(wav.samples, offset + chunkSamples);
      const floats = offset === 0 && end === probeLen ? probeFloats : await wav.read(offset, end);
      const pcm = new Int16Array(warmupSamples + floats.length);
      pcm.set(warmup, 0);
      for (let i = 0; i < floats.length; i++) {
        pcm[warmupSamples + i] = Math.max(-32768, Math.min(32767, Math.round(floats[i]! * 32768)));
      }
      const duration = floats.length / SAMPLE_RATE;
      if (duration <= 0) continue;
      // `start = 0`, `from = VAD_WARMUP_SECONDS`, `to = VAD_WARMUP_SECONDS + duration` warms up on the noise floor
      // and reports speech spans strictly within the actual recording window.
      const spans = await speechActivityOf(pcm, 0, VAD_WARMUP_SECONDS, VAD_WARMUP_SECONDS + duration);
      for (const span of spans) voiceSeconds += span.end - span.start;
    }
    return voiceSeconds;
  } catch (error) {
    if (!signal?.aborted) log?.(`[transcribe] dictation: couldn't detect voice, so loudness alone decides: ${reason(error)}`);
    return undefined;
  } finally {
    await wav.close();
  }
}

function peakDbfsOf(levels: DictationLevels): number {
  let peak = 0;
  for (let i = 0; i < levels.rms.length; i++) {
    if (levels.rms[i]! > peak) peak = levels.rms[i]!;
  }
  return 20 * Math.log10(Math.max(peak, 1e-10));
}

/**
 * Find a trimmed window that removes dead air from the start/end of a dictation while keeping
 * `TRIM_PAD_SECONDS` of natural lead-in/tail. Returns undefined when trimming wouldn't save meaningfully.
 */
export function trimSilenceBounds(levels: DictationLevels, peakDb: number): { startIdx: number; endIdx: number; start: number; end: number } | undefined {
  if (!levels.rms.length) return undefined;
  const total = levels.to - levels.from;
  const step = total / levels.rms.length;
  if (!(step > 0)) return undefined;
  const floorDb = Math.max(UNHEARD_DBFS, Math.min(peakDb - 30, -48));
  const floorRms = 10 ** (floorDb / 20);
  let first = -1, last = -1;
  for (let i = 0; i < levels.rms.length; i++) {
    if (levels.rms[i]! >= floorRms) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0 || last < 0) return undefined;
  const padSteps = Math.ceil(TRIM_PAD_SECONDS / step);
  const startIdx = Math.max(0, first - padSteps);
  const endIdx = Math.min(levels.rms.length, last + 1 + padSteps);
  const trimmed = (endIdx - startIdx) * step;
  if (total - trimmed < MIN_TRIM_SAVED_SECONDS || trimmed < MIN_TRIMMED_SECONDS) return undefined;
  return { startIdx, endIdx, start: levels.from + startIdx * step, end: levels.from + endIdx * step };
}

async function writeWavSlice(wavPath: string, start: number, end: number, outPath: string): Promise<void> {
  const wav = await openWav(wavPath);
  try {
    const from = Math.max(0, Math.round(start * SAMPLE_RATE));
    const to = Math.min(wav.samples, Math.round(end * SAMPLE_RATE));
    if (to <= from) return;
    const pcm = await wav.read(from, to);
    const bytes = Buffer.alloc(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) {
      bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i]! * 32768))), i * 2);
    }
    const handle = await open(outPath, "w");
    try {
      await writeFile(handle, Buffer.concat([pcmWavHeader(bytes.length), bytes]));
    } finally {
      await handle.close();
    }
  } finally {
    await wav.close();
  }
}

/**
 * Filter a short dictation recording's Whisper segments against the recorded audio so silent recordings
 * stay empty instead of returning hallucinations such as "Thank you.".
 */
export async function filterDictationText(input: {
  audioPath: string;
  segments: TranscriptSegment[];
  tmpDir: string;
  signal?: AbortSignal;
  wavPath?: string;
  /** Pre-measured 20 ms RMS levels matching `wavPath`, avoiding a duplicate disk read. */
  levels?: DictationLevels;
  /** Where a dictation left empty, and checks that couldn't run, go. Never its words. The engine's log is its console. */
  log?: (message: string) => void;
}): Promise<string> {
  const log = input.log ?? ((message: string) => console.log(message));
  const initial = spokenText(input.segments);
  if (!initial || /^[\s\p{P}]+$/u.test(initial)) return "";

  let wav = input.wavPath && existsSync(input.wavPath) ? input.wavPath : undefined;
  let ownedWav = false;
  if (!wav && !input.levels) {
    const scratch = join(input.tmpDir, `${newId("dict")}.wav`);
    try {
      await extractWav(input.audioPath, scratch, { signal: input.signal });
      wav = scratch;
      ownedWav = true;
    } catch (error) {
      // If ffmpeg isn't available or fails, check whether the input itself is already a readable 16 kHz mono WAV;
      // unreadable fixture blobs in mocked tests fall back to text-only filtering.
      const usable = input.audioPath.toLowerCase().endsWith(".wav") && existsSync(input.audioPath);
      if (!input.signal?.aborted) {
        log(`[transcribe] dictation: couldn't decode the recording, ${usable ? "so it is read as it is" : "so its words are kept unchecked"}: ${reason(error)}`);
      }
      if (usable) wav = input.audioPath;
      else return initial;
    }
  }

  try {
    let levels = input.levels;
    if (!levels) {
      try {
        levels = await wavLevels(wav!, input.signal);
      } catch (error) {
        if (!input.signal?.aborted) log(`[transcribe] dictation: couldn't measure the recording's loudness, so its words are kept unchecked: ${reason(error)}`);
        return initial;
      }
    }
    const audible = checkAudiblePeak(levels, log);
    if (!audible) return "";
    const { peakDb, loudest } = audible;

    const { segments, dropped } = withoutUnheardSegments(input.segments, levels);
    const text = spokenText(segments);
    if (!text || /^[\s\p{P}]+$/u.test(text)) {
      log(`[transcribe] dictation: every line was over silence (${loudest}), so it is left empty`);
      return "";
    }
    if (dropped.length) log(`[transcribe] dictation: left out ${dropped.length} of ${input.segments.length} lines written over silence`);

    // A tap can trip the voice detector and make Whisper echo its example.
    // Require at least the same minimum amount of actual signal for those words.
    const possibleEcho = isSilenceHallucination(text);
    if (possibleEcho) {
      const step = (levels.to - levels.from) / levels.rms.length;
      const floor = 10 ** (UNHEARD_DBFS / 20);
      let audible = 0;
      for (const rms of levels.rms) {
        if (rms >= floor) audible += step;
        if (audible >= MIN_VOICE_SECONDS) break;
      }
      if (audible < MIN_VOICE_SECONDS) return "";
    }

    // Only run WebRTC VAD when the recording is quiet room tone or the transcript matches a known Whisper
    // silence hallucination — for clear spoken commands the VAD result is never needed.
    if ((peakDb < QUIET_ROOM_DBFS || possibleEcho) && wav && await hasNoVoice(wav, loudest, input.signal, log)) {
      return "";
    }
    return text;
  } finally {
    if (ownedWav && wav) await removeTemporary(wav);
  }
}

function checkAudiblePeak(levels: DictationLevels, log: (message: string) => void): { peakDb: number; loudest: string } | undefined {
  if (!levels.rms.length) {
    log("[transcribe] dictation: the recording held no audio, so it is left empty");
    return undefined;
  }
  const peakDb = peakDbfsOf(levels);
  const loudest = `loudest ${peakDb.toFixed(0)} dBFS`;
  if (peakDb < UNHEARD_DBFS) {
    log(`[transcribe] dictation: heard nothing (${loudest}), so it is left empty`);
    return undefined;
  }
  return { peakDb, loudest };
}

async function hasNoVoice(wav: string, loudest: string, signal: AbortSignal | undefined, log: (message: string) => void): Promise<boolean> {
  const voiceSeconds = await totalVoiceSeconds(wav, signal, log);
  if (voiceSeconds !== undefined && voiceSeconds < MIN_VOICE_SECONDS) {
    log(`[transcribe] dictation: no voice detected (${loudest}), so it is left empty`);
    return true;
  }
  return false;
}

// At most one short preview per engine and settings revision. Only reuse recognition
// when the *entire* WAV going into Whisper is identical after the usual silence trim.
// Always check the final recording's levels and voice activity separately.
type Recognition = ReturnType<TranscriptionProvider["transcribe"]>;
const previews = new WeakMap<AbortSignal, { digest: string; result: Recognition; expires: NodeJS.Timeout }>();

async function recognizeLocal(policy: AbortSignal, preview: boolean, path: string, recognize: () => Recognition, signal?: AbortSignal) {
  policy.throwIfAborted();
  if (!preview && !previews.has(policy)) return recognize();
  const digest = (await stat(path)).size <= 512_000
    ? createHash("sha256").update(await readFile(path)).digest("hex") : undefined;
  const previous = previews.get(policy);
  if (previous) {
    if (!preview || previous.digest !== digest) {
      clearTimeout(previous.expires);
      previews.delete(policy);
    }
    if (previous.digest === digest) {
      try {
        const result = await previous.result;
        policy.throwIfAborted();
        // Time in the preview does not belong to the final recording's latency.
        return { ...result, timing: undefined };
      } catch {
        // A failed or interrupted preview never prevents a fresh final reading.
      }
    } else if (!preview) {
      // A second cold model costs more than letting a short preview finish. Bound
      // the wait on slower machines and never use the words of a different WAV.
      await Promise.race([previous.result.catch(() => {}), delay(350, undefined, { signal, ref: false })]);
    }
  }
  signal?.throwIfAborted();
  policy.throwIfAborted();
  if (!preview || !digest) return recognize();
  const result = recognize();
  const forget = () => { if (previews.get(policy)?.result === result) previews.delete(policy); };
  const expires = setTimeout(forget, 10_000).unref();
  previews.set(policy, { digest, result, expires });
  try { return await result; } catch (error) {
    clearTimeout(expires);
    forget();
    throw error;
  }
}

/** A dictation that took this long gets a second line on how busy the graphics chip was, where the computer can say. */
const SLOW_DICTATION_MS = 10_000;

/**
 * Read what the editor just said to Scarlet, as the one thing they are waiting on: background work yields while it
 * is read (`editorFirst.wait`), and the log gets one line on how long each step took and how busy the computer was,
 * never the words. That line is what a report of a slow dictation is read from: on 2026-11-29 one took 48 s where
 * most took 2 s, and the log could say only that the request was slow. Its fields are ones the log export lets
 * through (`support_field` in apps/desktop/src-tauri/src/logs/sanitize.rs).
 */
export async function readDictation(ctx: { paths: { tmp: string }; log(message: string): void }, provider: TranscriptionProvider,
  recording: { audioPath: string; wavPath: string; signal?: AbortSignal; localPolicy?: AbortSignal; preview?: boolean }): Promise<string> {
  const release = editorFirst.wait("dictation");
  const started = performance.now(), ticks = cpuTicks();
  const beside = editorFirst.snapshot().length;
  let timing: Awaited<ReturnType<TranscriptionProvider["transcribe"]>>["timing"];
  let read: number | undefined;
  let outcome = "failed", chars = 0;
  let preparedWav: string | undefined;
  let trimmedWav: string | undefined;
  let preDecodeMs = 0;
  try {
    // Prepare a 16 kHz mono WAV once up front when possible so we can reject silent recordings before
    // invoking Whisper or OpenAI, trim dead air at the edges, and avoid decoding or reading levels twice.
    if (await isPcmMonoWav(recording.audioPath, SAMPLE_RATE)) {
      preparedWav = recording.audioPath;
    } else if (provider.name === "whispercpp") {
      const decodeStart = performance.now();
      try {
        await extractWav(recording.audioPath, recording.wavPath, { signal: recording.signal });
        preDecodeMs = performance.now() - decodeStart;
        preparedWav = recording.wavPath;
      } catch {
        recording.signal?.throwIfAborted();
        // Leave preparedWav undefined so provider.transcribe (or mocked tests) handles the original input.
      }
    }

    let levels: DictationLevels | undefined;
    let activeLevels: DictationLevels | undefined;
    if (preparedWav) {
      try {
        levels = await wavLevels(preparedWav, recording.signal);
      } catch {
        recording.signal?.throwIfAborted();
      }
      if (levels) {
        const log = (message: string) => ctx.log(message);
        const audible = checkAudiblePeak(levels, log);
        if (!audible || (audible.peakDb < QUIET_ROOM_DBFS && await hasNoVoice(preparedWav, audible.loudest, recording.signal, log))) {
          outcome = "empty";
          return "";
        }
        const { peakDb } = audible;
        const trim = trimSilenceBounds(levels, peakDb);
        if (trim) {
          const candidate = join(ctx.paths.tmp, `${newId("trim")}.wav`);
          try {
            await writeWavSlice(preparedWav, trim.start, trim.end, candidate);
            if (existsSync(candidate)) {
              trimmedWav = candidate;
              const step = (levels.to - levels.from) / levels.rms.length;
              activeLevels = { from: 0, to: (trim.endIdx - trim.startIdx) * step, rms: levels.rms.slice(trim.startIdx, trim.endIdx) };
            }
          } catch {
            recording.signal?.throwIfAborted();
            await rm(candidate, { force: true }).catch(() => {});
          }
        }
      }
    }

    const inputPath = trimmedWav ?? (provider.name === "whispercpp" && preparedWav ? preparedWav : recording.audioPath);
    const recognize = () => provider.transcribe({
      path: inputPath,
      tmpDir: ctx.paths.tmp,
      keepWavAt: preparedWav ? undefined : recording.wavPath,
      signal: recording.signal,
      dictation: true,
      ...(recording.preview && { preview: true }),
    });
    const result = recording.localPolicy && preparedWav
      ? await recognizeLocal(recording.localPolicy, !!recording.preview, inputPath, recognize, recording.signal)
      : await recognize();
    recording.signal?.throwIfAborted();
    timing = result.timing && preDecodeMs > 0
      ? { ...result.timing, decodeMs: result.timing.decodeMs + preDecodeMs }
      : result.timing;
    read = performance.now();
    const text = await filterDictationText({
      audioPath: recording.audioPath,
      segments: result.segments,
      tmpDir: ctx.paths.tmp,
      signal: recording.signal,
      wavPath: trimmedWav ?? preparedWav ?? recording.wavPath,
      levels: activeLevels ?? levels,
      log: message => ctx.log(message),
    });
    // Times said as words or loose digits ("at five twelve", "at 512") are written as clocks the box reads as times.
    const clocked = spokenTimesToClocks(text);
    outcome = clocked ? "read" : "empty";
    chars = clocked.length;
    return clocked;
  } finally {
    release();
    if (trimmedWav) await rm(trimmedWav, { force: true }).catch(() => {});
    if (!recording.preview) {
      const ended = performance.now(), ms = (span: number) => Math.round(span);
      // 16 kHz, 16-bit, one channel: 32,000 bytes a second after the file's header.
      const statPath = preparedWav ?? recording.wavPath;
      const said = await stat(statPath).then(file => ` seconds=${Math.max(0, (file.size - 78) / 32_000).toFixed(1)}`, () => "");
      const steps = read === undefined ? ""
        : `${timing ? ` decode_ms=${ms(timing.decodeMs)} whisper_ms=${ms(timing.recognizeMs)}${timing.build ? ` whisper_build=${timing.build}` : ""}` : ` read_ms=${ms(read - started)}`} check_ms=${ms(ended - read)}`;
      ctx.log(`[transcribe] dictation outcome=${outcome} provider=${provider.name}${said} chars=${chars} ms=${ms(ended - started)}${steps} ${loadText(cpuBusy(ticks))} background=${beside}`);
      if (ended - started >= SLOW_DICTATION_MS) {
        void graphicsLoad().then(chips => { for (const chip of chips) ctx.log(`[transcribe] dictation_graphics ${chip}`); });
      }
    }
  }
}
