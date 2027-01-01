import { whisperCudaDevice } from "./whisperCuda.js";
import { copyFile, open, readFile, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, win32 } from "node:path";
import { z } from "zod/v3";
import { removeTemporary } from "@scarlet/render";
import { normalizeTranscriptToken } from "@scarlet/shared";
import { newId, type TranscriptSegment, type TranscriptWord } from "@scarlet/timeline";
import { extractWav, FfmpegError, run } from "../render/ffmpeg.js";
import { decodedRecording } from "../services/recordingAudio.js";
import { isPcmMonoWav, readWavDataLayout } from "../util.js";
import { SAMPLE_RATE } from "./ctcAlign.js";
import { localWorkerFailure, retryableDecodeFailure } from "./workerFailure.js";
import { clip } from "../logText.js";
import { crisperWorker } from "./crisperWorker.js";
import { dictationPrompt } from "./dictationHints.js";
import { whisperWorker } from "./whisperWorker.js";
import { LANGUAGE_SECONDS, SEAM_CONTEXT, savedWindows, segmentsWithin, speechStart } from "./seams.js";
import type { TranscribeInput, TranscribeResult, TranscriptionProvider } from "./index.js";

const offsets = z.object({ from: z.number().finite(), to: z.number().finite() });
const whisperOutput = z.object({
  result: z.object({
    language: z.string().optional(),
    // Older adapters may already use this optional field for their own metadata.
    model: z.string().trim().min(1).optional().catch(undefined),
  }).optional(),
  transcription: z.array(z.object({
    offsets, text: z.string(),
    tokens: z.array(z.object({ text: z.string(), offsets: offsets.optional(), p: z.number().finite().optional() })).optional(),
  })),
});
type WhisperJson = z.infer<typeof whisperOutput>;

function adapterModelLabel(name?: string) {
  if (!name || name.includes("://")) return undefined;
  // Preserve registry IDs such as owner/checkpoint. A filesystem path only contributes its filename.
  return /^[\w-][\w.-]*\/[\w.-]+$/.test(name) ? name : win32.basename(name);
}

/** A successful adapter process must explicitly report silence with an empty transcription array. */
function readOutput(source: string): WhisperJson {
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new Error("The local transcription adapter returned invalid JSON. Check its output format."); }
  const result = whisperOutput.safeParse(value);
  if (!result.success) {
    const field = result.error.issues[0]?.path.join(".") || "root";
    throw new Error(`The local transcription adapter returned an invalid field (${field}). Check its whisper.cpp JSON output format.`);
  }
  return result.data;
}

/**
 * whisper-cli uses 4 threads unless told otherwise. On a 24-thread Core Ultra 9, 8 threads transcribed
 * 10 minutes of dialogue about 10% faster than 4 (median of six runs) and a 52-minute recording 7% faster
 * (165 s against 178 s), while 16 took nearly three times as long: past the performance cores, efficiency
 * cores hold every step back. Same rule as the word aligner's ONNX session. A different thread count sums
 * in a different order, which can tip Whisper's close calls: the 52-minute transcripts differed in about
 * 3% of words, each an equally plausible reading, while the 10-minute ones matched exactly.
 */
export function whisperThreads(cores = availableParallelism()) {
  return Math.min(cores, cores >= 16 ? 8 : 4);
}

/**
 * Apple silicon's built-in Metal backend gets a separate work lane. Windows and Linux keep their GPU
 * builds in the shared lane because other audio models can use the same device.
 */
export function bundledWhisperOnGpu(platform: string = process.platform, arch: string = process.arch, binary?: string) {
  return platform === "darwin" && arch === "arm64" && !(binary && failedGpu.has(binary));
}

/** GPU builds that failed a run the CPU build then finished. Each falls back to the CPU build until the engine restarts. */
const failedGpu = new Set<string>();
/** Linux builds whose optimized instructions failed a reading the portable build completed. */
const failedOptimized = new Set<string>();
/** CrisperWhisper adapters that can't serve requests (crisperWorker.ts), each run once per window until the engine restarts. */
const oneShotAdapters = new Set<string>();
/** whisper-cli builds whose helper failed a reading a run of its own then finished (whisperWorker.ts): each runs once per reading until the engine restarts. */
const oneShotHelpers = new Set<string>();

/** whisper-cli's options for a run of its own, after the adapter's and the model's. */
function oneShotArgs(args: string[], wav: string, base: string, language: string, prompt: string | undefined, onProgress: unknown, threads: number) {
  args = [...args, "-f", wav, "-ojf", "-of", base, "-np", "-l", language, "-t", String(threads)];
  // Conditioning on earlier text can lock long recordings into repeating one sentence for minutes.
  // A prompt is part of that text context, so prompted dialogue windows keep it.
  if (prompt) args.push("--prompt", prompt);
  else args.push("-mc", "0");
  if (onProgress) args.push("-pp");
  return args;
}

/** whisper-cli's options for the helper, after the model's. A reading goes only to a helper started with the same ones in the same order. */
const helperArgs = (args: string[]) => ["--serve", ...args, "-ojf", "-np", "-t", String(whisperThreads())];

/**
 * Whether the helper gets this request exactly as a run would get it in its arguments. A request's text arrives as
 * UTF-8. So do the arguments of the Windows whisper-cli (takeUtf8Arguments in build-whisper.mjs), except on Windows 10
 * before version 1903, where they come in the system's code page. So on Windows text outside ASCII goes to a run.
 */
export function helperCanRead(wav: string, base: string, language: string, prompt?: string, platform: string = process.platform) {
  return platform !== "win32" || /^[\x20-\x7e]*$/.test(wav + base + language + (prompt ?? ""));
}

/** Save roughly two minutes per turn. Look for a pause either side before cutting the next WAV. */
const CHUNK_SECONDS = 120;
/**
 * The CrisperWhisper adapter reads a whole recording in one run, and each window it reads costs more than its words:
 * the eight seconds read again either side of a seam, and a new start for its context. It takes ten-minute windows:
 * an hour is 6 rather than 30, and a quit still keeps all but the window under way.
 */
const CRISPER_CHUNK_SECONDS = 600;
/** What the CrisperWhisper adapter says that goes to the log: the device it read on, a GPU it gave up, the quiet it left out, or a memory wait. */
const CRISPER_NOTE = /^(?:crisperwhisper (?:device = (?:mps|cuda|cpu)|fallback = (?:mps|cuda)|quiet = [\d.]+ s of [\d.]+ s not read|waiting for memory(?: \([^)]+\))?|memory slot claimed after [\d.]+ s)|local transcription waiting for memory)$/;
const SEARCH_SECONDS = 4;

/** Where a window that starts at `start` ends: the quietest 200 ms within a few seconds of `seconds` later. */
export async function chunkEnd(audio: Awaited<ReturnType<typeof decodedRecording>>, start: number, duration: number, seconds: number) {
  const target = start + seconds;
  if (target + SEARCH_SECONDS >= duration) return duration;
  const from = target - SEARCH_SECONDS;
  const pcm = await audio.pcm(from, target + SEARCH_SECONDS);
  // The middle of the lowest-energy 200 ms makes a natural break in speech. When several windows
  // are silent, choose the one nearest the target. Avoid a fixed split in the middle of a word.
  const width = SAMPLE_RATE / 5;
  const step = SAMPLE_RATE / 50;
  let best = target, bestEnergy = Infinity;
  for (let at = 0; at + width <= pcm.length; at += step) {
    let energy = 0;
    for (let i = at; i < at + width; i++) energy += pcm[i]! ** 2;
    const middle = from + (at + width / 2) / SAMPLE_RATE;
    if (energy < bestEnergy || (energy === bestEnergy && Math.abs(middle - target) < Math.abs(best - target))) {
      bestEnergy = energy;
      best = middle;
    }
  }
  return best;
}

/** Local whisper.cpp: `whisper-cli -m model -f wav -ojf -of prefix`. */
export class WhisperCppProvider implements TranscriptionProvider {
  readonly name = "whispercpp";
  constructor(private readonly opts: {
    binary: string; model?: string | ((signal?: AbortSignal) => Promise<string>); language?: string;
    crisperScript?: string;
    /** Only for Scarlet's presets. Custom adapters still report their own result and model. */
    skipSilentRecordings?: boolean;
    beforeRun?: () => void;
    /** Tried first. A run that fails there, for example without a Vulkan driver, runs again on `binary`. */
    gpuBinary?: string;
    gpuFallback?: string;
    /** The portable Linux build to try if the selected optimized CPU build crashes. */
    portableBinary?: string;
    /** Both builds are the bundled whisper-cli, which stays running between readings (whisperWorker.ts). */
    serve?: boolean;
    /** This computer has room for a second CrisperWhisper worker: a recording's next window is read while the one before it is. */
    readAhead?: boolean;
    /** The smaller model that reads a dictation on the CPU build, once it is on this computer. */
    dictationModel?: (signal?: AbortSignal) => Promise<string | undefined>;
    /** Told how long Whisper took on a dictation the large model read on the CPU (dictationSpeed.ts). */
    onLargeDictation?: (ms: number) => void;
    /** Returns the already-verified on-disk model path for pre-warming a dictation helper, without downloading. */
    warmModel?: (useGpu: boolean) => Promise<string | undefined>;
    log?: (message: string) => void;
  }) {}

  private gpuCandidates() {
    return [this.opts.gpuBinary, this.opts.gpuFallback].filter((file): file is string => !!file && !failedGpu.has(file));
  }

  private async cudaDevice(binary: string) {
    if (process.platform === "linux" && binary === this.opts.gpuBinary && binary.includes("/whisper-cuda/")) return whisperCudaDevice(this.opts.log);
  }

  /** Pre-start the bundled --serve helper so its model loads while the editor is still speaking. */
  async warm(signal?: AbortSignal): Promise<void> {
    if (!this.opts.serve || this.opts.crisperScript || signal?.aborted) return;
    const [gpu] = this.gpuCandidates();
    const useGpu = !!gpu;
    const portable = this.opts.portableBinary;
    const binary = useGpu ? gpu : portable && failedOptimized.has(this.opts.binary) ? portable : this.opts.binary;
    if (oneShotHelpers.has(binary)) return;
    const model = this.opts.warmModel ? await this.opts.warmModel(useGpu)
      : typeof this.opts.model === "string" ? this.opts.model : undefined;
    if (!model || signal?.aborted) return;
    const args = ["-m", model];
    if (this.usesMetal() && failedGpu.has(binary)) args.push("--no-gpu");
    const cudaDevice = await this.cudaDevice(binary);
    if (!signal?.aborted) whisperWorker.warm({ binary, args: helperArgs(args), cudaDevice, log: this.opts.log });
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    if (input.dialogueWindow) {
      return this.transcribeWav(input.path, input.tmpDir, input.signal, input.language, input.dialogueWindow.prompt, undefined, undefined, input.onHold, input.ahead);
    }
    const started = performance.now();
    // A dictation is read with an example of how its times are written (dictationHints.ts).
    const prompt = input.dictation ? dictationPrompt(input.language || this.opts.language) : undefined;
    // Skip FFmpeg completely when the caller already provided a 16 kHz mono 16-bit PCM WAV (e.g. local dictation).
    if (!input.audio && !input.checkpoint && await isPcmMonoWav(input.path, SAMPLE_RATE)) {
      let wav = input.path;
      if (input.keepWavAt && input.keepWavAt !== input.path) {
        await copyFile(input.path, input.keepWavAt);
        wav = input.keepWavAt;
      }
      const decoded = performance.now();
      const { result, build } = await this.recognize(wav, input.tmpDir, input.signal, input.language, prompt, input.onProgress, input.preview ? "preview" : input.dictation, input.onHold);
      return { ...result, timing: { decodeMs: decoded - started, recognizeMs: performance.now() - decoded, ...(build && { build }) } };
    }
    const wav = input.keepWavAt ?? join(input.tmpDir, newId("wcpp") + ".wav");
    try {
      // A decoder crash happens before Whisper's own recovery can help. Retry just the decode, replacing
      // any partial WAV. Only the successful attempt can tell us whether the recording was cut short.
      let cutShort = false;
      const decode = (singleThread: boolean) => extractWav(input.path, wav, {
        signal: input.signal, audio: input.audio, singleThread,
        onCutShort: input.onCutShort && (() => { cutShort = true; }),
      });
      try {
        await decode(false);
      } catch (error) {
        input.signal?.throwIfAborted();
        if (!input.checkpoint || !retryableDecodeFailure(error)) throw error;
        this.opts.log?.("[transcribe] The audio decoder stopped. Trying the same track again with one thread.");
        cutShort = false;
        await decode(true);
      }
      if (cutShort) input.onCutShort?.();
      if (input.checkpoint) return await this.transcribeChunks(wav, input, input.checkpoint);
      const decoded = performance.now();
      const { result, build } = await this.recognize(wav, input.tmpDir, input.signal, input.language, prompt, input.onProgress, input.preview ? "preview" : input.dictation, input.onHold);
      return { ...result, timing: { decodeMs: decoded - started, recognizeMs: performance.now() - decoded, ...(build && { build }) } };
    } finally { if (!input.keepWavAt) await removeTemporary(wav); }
  }

  private async transcribeChunks(wav: string, input: TranscribeInput, checkpoint: NonNullable<TranscribeInput["checkpoint"]>): Promise<TranscribeResult> {
    const audio = await decodedRecording(wav);
    const duration = audio.samples / SAMPLE_RATE;
    const { onProgress } = input;
    const result = { ...checkpoint.result, segments: [...checkpoint.result.segments] };
    const selectedLanguage = input.language || this.opts.language;
    // Only a fresh, entirely silent recording can skip recognition. Even one nonzero sample
    // keeps every window and seam on the usual path.
    if (this.opts.skipSilentRecordings && !checkpoint.through && !result.segments.length && await audio.isSilent(input.signal)) {
      input.signal?.throwIfAborted();
      if (selectedLanguage && selectedLanguage !== "auto") result.language = selectedLanguage;
      checkpoint.save(duration, result, 1);
      onProgress?.(1);
      return result;
    }
    const windows = savedWindows(checkpoint.through, (through, segments) => {
      checkpoint.save(through, { language: result.language, modelLabel: result.modelLabel, segments }, through / duration);
      result.segments.push(...segments);
    }, checkpoint.result.segments);
    // Stops a window read ahead of one that fails.
    const stop = new AbortController();
    const signal = this.opts.readAhead ? AbortSignal.any([...(input.signal ? [input.signal] : []), stop.signal]) : input.signal;
    /** [start, end) in a file of its own, or the recording's when it is all of it. */
    const cut = async (start: number, end: number) => {
      const whole = start === 0 && end === duration, file = whole ? wav : join(input.tmpDir, newId("wcpp") + ".wav");
      try { if (!whole) await audio.writeWindow(file, start, end); } catch (error) { await removeTemporary(file); throw error; }
      return { start, end, whole, file };
    };
    /** What Whisper writes for a cut, on the original recording's clock. The cut's file goes with it. */
    const read = async ({ start, end, whole, file }: Awaited<ReturnType<typeof cut>>, language: string | undefined, onHold: TranscribeInput["onHold"],
      onRead?: (fraction: number) => void, ahead?: boolean) => {
      try {
        const chunk = await this.transcribeWav(file, input.tmpDir, signal, language, undefined, onRead, undefined, onHold, ahead);
        input.signal?.throwIfAborted();
        // Whisper's 10 ms times can round past the last sample of a window. Keep its words inside the
        // audio it heard and place them on the original recording's clock.
        const at = (seconds: number) => Math.min(end, Math.max(start, start + seconds));
        return { ...chunk, segments: whole ? chunk.segments : chunk.segments.map(s => ({ ...s, start: at(s.start), end: at(s.end),
          words: s.words.map(w => ({ ...w, start: at(w.start), end: at(w.end) })) })) };
      } finally { if (!whole) await removeTemporary(file); }
    };
    type Held = Parameters<NonNullable<TranscribeInput["onHold"]>>[0];
    /** The windows being read, in the recording's order. Their words are added in that order too, whichever ends first. */
    const reading: Array<{ from: number; seam: number; readFrom: number; readTo: number; reach: number; read: number; held?: Held; onHold: TranscribeInput["onHold"];
      chunk?: Promise<TranscribeResult> }> = [];
    const progress = onProgress && (() => {
      if (reading[0]) onProgress((reading[0].from + reading.reduce((sum, w) => sum + (w.reach - w.from) * w.read, 0)) / duration);
    });
    // Only the window whose turn it is holds the recording up. One read ahead of its turn can wait without that.
    let held: Held;
    const tellHold = () => { if (reading[0]?.held !== held) input.onHold?.(held = reading[0]?.held); };
    const begin = async (from: number, language: string | undefined) => {
      const seam = await chunkEnd(audio, from, duration, this.opts.crisperScript ? CRISPER_CHUNK_SECONDS : CHUNK_SECONDS);
      const readFrom = Math.max(0, from - SEAM_CONTEXT), readTo = Math.min(duration, seam + SEAM_CONTEXT);
      // How far this window's words are saved once it is read: the last SEAM_CONTEXT waits for the next window.
      const reach = seam >= duration ? seam : Math.max(from, seam - SEAM_CONTEXT);
      const audible = await cut(readFrom, readTo);
      const window: (typeof reading)[number] = { from, seam, readFrom, readTo, reach, read: 0, onHold: input.onHold && (by => { window.held = by; tellHold(); }) };
      reading.push(window);
      window.chunk = read(audible, language, window.onHold, progress && (fraction => {
        // A window the second worker gave back starts again. What was shown of it stays.
        window.read = this.opts.readAhead ? Math.max(window.read, fraction) : fraction;
        progress();
      }), reading.length > 1 || undefined);
      // A window's failure is reported in its turn, once what comes before it is saved.
      window.chunk.catch(() => {});
      return window;
    };
    let from = checkpoint.through, told = false, guess: string | undefined;
    try {
      while (from < duration || reading.length) {
        input.signal?.throwIfAborted();
        const language = selectedLanguage && selectedLanguage !== "auto" ? selectedLanguage : result.language;
        if (language && !told) { told = true; input.onLanguage?.(language); }
        // On auto a window says which language the ones after it are read in, so each is read alone until one has.
        while (from < duration && reading.length < (this.opts.readAhead && language ? 2 : 1)) {
          // One that can't be begun early is begun in its turn.
          const window = await begin(from, language).catch(error => { if (!reading.length) throw error; });
          if (!window) break;
          from = window.seam;
        }
        const window = reading[0]!;
        const { readFrom, readTo, seam, onHold } = window;
        tellHold();
        const chunk = await window.chunk!;
        let { segments } = chunk;
        // Every later window is written in the language settled here. Named over music or silence it is a guess, so the
        // next window is asked again, and only the last one settles for it.
        guess ??= chunk.language;
        const speech = speechStart(segments);
        if (language || speech < readFrom + LANGUAGE_SECONDS) result.language ??= chunk.language;
        else if (chunk.language && speech < readTo) {
          // Words said later in this window are written in the guess too. Ask again where they start: if Whisper hears
          // another language there, it reads them again in it.
          const spoken = (await read(await cut(speech - 1, Math.min(duration, speech - 1 + LANGUAGE_SECONDS)), undefined, onHold)).language;
          if (spoken && spoken !== chunk.language) {
            const start = speech - SEAM_CONTEXT;
            segments = [...segmentsWithin(segments, -Infinity, start), ...(await read(await cut(start, readTo), spoken, onHold)).segments];
          }
          guess = spoken ?? guess;
        }
        if (seam >= duration) result.language ??= guess;
        result.modelLabel ??= chunk.modelLabel;
        const saved = windows.add(segments, window.from, seam, seam >= duration);
        reading.shift();
        if (reading.length) progress?.();
        else onProgress?.(saved / duration);
      }
      return result;
    } finally {
      // Nothing is left reading, or on disk, once this returns.
      stop.abort();
      await Promise.allSettled(reading.map(w => w.chunk));
    }
  }

  async transcribeWav(wav: string, tmpDir: string, signal?: AbortSignal, language?: string, prompt?: string, onProgress?: (fraction: number) => void,
    dictation?: boolean, onHold?: TranscribeInput["onHold"], ahead?: TranscribeInput["ahead"]) {
    return (await this.recognize(wav, tmpDir, signal, language, prompt, onProgress, dictation, onHold, ahead)).result;
  }

  /** The words of one WAV, and which of the bundled builds read it where there is a GPU one. */
  private async recognize(wav: string, tmpDir: string, signal?: AbortSignal, language?: string, prompt?: string, onProgress?: (fraction: number) => void,
    dictation?: boolean | "preview", onHold?: TranscribeInput["onHold"], ahead?: TranscribeInput["ahead"]):
  Promise<{ result: TranscribeResult; build?: "GPU" | "CPU" }> {
    // whisper-cli's WAV loader (miniaudio) exits with code 11 on a valid 0-sample WAV.
    if (await isEmptyWav(wav)) {
      onProgress?.(1);
      const selected = language && language !== "auto" ? language : this.opts.language && this.opts.language !== "auto" ? this.opts.language : undefined;
      return { result: { language: selected, segments: [] } };
    }
    const gpu = this.opts.gpuBinary;
    const candidates = this.gpuCandidates();
    // The editor's own words, where no GPU build reads them: the large model while it keeps up on this computer, and
    // otherwise the smaller one, which the CPU reads in a quarter of the time. The larger one isn't fetched for it.
    if (dictation && !candidates.length) {
      const quick = await this.opts.dictationModel?.(signal);
      if (quick) return { result: await this.runWhisper(this.opts.binary, quick, wav, tmpDir, signal, language, prompt, !!dictation, onProgress, onHold), ...(gpu && { build: "CPU" as const }) };
      // The large model, while it keeps up here: how long it took decides whether it reads the next one.
      if (this.opts.onLargeDictation) {
        const model = typeof this.opts.model === "function" ? await this.opts.model(signal) : this.opts.model;
        const started = performance.now();
        const result = await this.runWhisper(this.opts.binary, model, wav, tmpDir, signal, language, prompt, !!dictation, onProgress, onHold);
        if (dictation !== "preview") this.opts.onLargeDictation(performance.now() - started);
        return { result, ...(gpu && { build: "CPU" as const }) };
      }
    }
    // Fetch the model before either build runs. A download that fails is nothing the GPU did: it is thrown as it is,
    // and no build runs.
    const model = typeof this.opts.model === "function" ? await this.opts.model(signal) : this.opts.model;
    // Only a successful retry proves that a build failed. Cancellation or unreadable input must not disable it.
    const failed: string[] = [];
    for (const binary of candidates) {
      try {
        const result = await this.runWhisper(binary, model, wav, tmpDir, signal, language, prompt, !!dictation, onProgress, onHold);
        signal?.throwIfAborted();
        for (const file of failed) failedGpu.add(file);
        return { result, build: "GPU" };
      } catch (error) {
        signal?.throwIfAborted();
        failed.push(binary);
        this.opts.log?.(`[whisper] GPU transcription failed. Trying the next build: ${(error as Error).message}`);
      }
    }
    const result = await this.runWhisper(this.opts.binary, model, wav, tmpDir, signal, language, prompt, !!dictation, onProgress, onHold, ahead);
    signal?.throwIfAborted();
    for (const file of failed) failedGpu.add(file);
    if (failed.length) this.opts.log?.("[whisper] That run finished on the CPU build, so transcription uses the CPU until Scarlet restarts.");
    return { result, ...(gpu && { build: "CPU" as const }) };
  }

  // On both kinds of Mac, one executable contains both backends. Running the
  // same executable again without --no-gpu just selects Metal a second time.
  private usesMetal() {
    return this.opts.serve && !this.opts.crisperScript && !this.opts.gpuBinary && process.platform === "darwin";
  }

  private async runWhisper(binary: string, model: string | undefined, wav: string, tmpDir: string, signal: AbortSignal | undefined, language: string | undefined, prompt: string | undefined, dictation: boolean,
    onProgress?: (fraction: number) => void, onHold?: TranscribeInput["onHold"], ahead?: TranscribeInput["ahead"]) {
    const portable = binary === this.opts.binary ? this.opts.portableBinary : undefined;
    const read = (fallback: boolean) => this.readOnDevice(fallback && portable ? portable : binary, fallback && !portable,
      model, wav, tmpDir, signal, language, prompt, dictation, onProgress, onHold, ahead);
    if (!portable && !this.usesMetal()) return read(false);
    const failed = portable ? failedOptimized : failedGpu;
    if (failed.has(binary)) return read(true);
    try {
      return await read(false);
    } catch (error) {
      signal?.throwIfAborted();
      // A broken input, a missing model, or a full disk won't improve on CPU.
      if (localWorkerFailure(error) !== "crashed") throw error;
      this.opts.log?.(portable
        ? "[whisper] The optimized Linux worker stopped. Trying this audio on the portable CPU build."
        : "[whisper] The Mac transcription worker stopped. Trying this audio on the CPU.");
      const result = await read(true);
      signal?.throwIfAborted();
      failed.add(binary);
      this.opts.log?.(portable
        ? "[whisper] The portable CPU build finished the reading. Using it until Scarlet restarts."
        : "[whisper] The CPU finished the reading. Using it until Scarlet restarts.");
      return result;
    }
  }

  private async readOnDevice(binary: string, cpu: boolean, model: string | undefined, wav: string, tmpDir: string, signal: AbortSignal | undefined, language: string | undefined,
    prompt: string | undefined, dictation: boolean, onProgress?: (fraction: number) => void, onHold?: TranscribeInput["onHold"], ahead?: TranscribeInput["ahead"]) {
    const base = join(tmpDir, newId("wcpp"));
    let waiting = false;
    const hold = (now: boolean) => {
      if (now === waiting) return;
      waiting = now;
      onHold?.(now ? "memory" : undefined);
    };
    try {
      const onStderrLine = (line: string) => {
        const note = !!this.opts.crisperScript && CRISPER_NOTE.test(line);
        if (note) this.opts.log?.(`[transcribe] ${line}`);
        const percent = /progress\s*=\s*(\d+)%/.exec(line)?.[1];
        // The adapter says nothing more until it has the memory.
        if (note || percent) hold(line.includes("waiting for memory"));
        if (percent) onProgress?.(Math.min(1, Number(percent) / 100));
      };
      this.opts.beforeRun?.();
      const script = this.opts.crisperScript;
      if (script && model && !oneShotAdapters.has(script)) {
        // The adapter maps the dialogue prompt to its own verbatim mode, so a prompt changes nothing it reads.
        try {
          await crisperWorker.transcribe({ binary, args: ["-I", "-B", "-X", "utf8", script, "--serve", "-m", model, "-t", String(whisperThreads())], wav, out: base,
            language: language || this.opts.language || "auto", progress: !!onProgress, ahead, signal, onStderrLine, log: this.opts.log });
          return await this.readRun(base);
        } catch (error) {
          // A standalone adapter installed before the worker existed reads one file per run, and refuses --serve
          // without -f. It still reads that way.
          if (!(error instanceof FfmpegError && /unrecognized arguments: --serve|arguments are required: -f/.test(error.stderr))) throw error;
          oneShotAdapters.add(script);
          this.opts.log?.("[transcribe] This CrisperWhisper adapter can't stay running between readings, so it starts once for each window until Scarlet restarts.");
        }
      }
      if (ahead === "second") throw new Error("Only a CrisperWhisper adapter that stays running has a second worker.");
      const args = script ? ["-I", "-B", script] : [];
      if (model) args.push("-m", model);
      if (cpu) args.push("--no-gpu");
      const selected = language || this.opts.language || "auto";
      const cudaDevice = await this.cudaDevice(binary);
      signal?.throwIfAborted();
      let helperFailed = false;
      if (this.opts.serve && !script && !oneShotHelpers.has(binary) && helperCanRead(wav, base, selected, prompt)) {
        try {
          // The options a run of its own gets: the ones every reading shares start the helper, the rest go in the request.
          await whisperWorker.transcribe({ binary, cudaDevice, args: helperArgs(args), wav, out: base,
            language: selected, dictation, prompt: prompt ?? "", maxContext: prompt ? -1 : 0, progress: !!onProgress, signal, onStderrLine, log: this.opts.log });
          return await this.readRun(base);
        } catch (error) {
          signal?.throwIfAborted();
          await rm(base + ".json", { force: true });
          this.opts.log?.(`[whisper] The Whisper helper couldn't read this, so a run of its own reads it: ${clip((error as Error).message)}`);
          helperFailed = true;
        }
      }
      const once = (threads: number) => run(binary, oneShotArgs(args, wav, base, selected, prompt, onProgress, threads),
        { env: cudaDevice ? { ...process.env, CUDA_VISIBLE_DEVICES: cudaDevice } : undefined,
          signal, onStderrLine: onProgress || script ? onStderrLine : undefined });
      const threads = whisperThreads();
      try {
        await once(threads);
      } catch (error) {
        signal?.throwIfAborted();
        // The Mac's CPU fallback uses the same executable as Metal. If that process also dies by
        // signal, give it the same isolated, single-threaded attempt as the bundled Windows CPU build.
        const cpuStopped = cpu && error instanceof FfmpegError && /exited with (?:signal|code null)/i.test(error.message);
        if (!this.opts.serve || script || binary !== this.opts.binary || !(cpuStopped || /\.exe$/i.test(binary))
          || threads <= 1 || localWorkerFailure(error) !== "crashed") throw error;
        await rm(base + ".json", { force: true });
        signal?.throwIfAborted();
        this.opts.log?.("[whisper] The CPU worker stopped. Trying this audio with one thread.");
        await once(1);
      }
      const result = await this.readRun(base);
      if (helperFailed) {
        // Only a run of its own finishing the reading shows the failure was the helper's. One that fails too is the
        // recording's, and is thrown, and the next reading tries the helper again.
        oneShotHelpers.add(binary);
        this.opts.log?.("[whisper] That run finished, so this whisper-cli starts once for each reading until Scarlet restarts.");
      }
      return result;
    } finally {
      hold(false);
      await removeTemporary(base + ".json");
    }
  }

  private async readRun(base: string) {
    const json = readOutput(await readFile(base + ".json", "utf8"));
    const modelLabel = adapterModelLabel(json.result?.model);
    return { language: json.result?.language, segments: parseWhisperJson(json), ...(modelLabel && { modelLabel }) };
  }
}

/** True when `wav` is an existing RIFF/WAV file whose `data` chunk holds zero PCM samples. */
async function isEmptyWav(wav: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(wav, "r");
    const layout = await readWavDataLayout(handle);
    return layout !== undefined && layout.samples === 0;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

export function parseWhisperJson(json: Partial<WhisperJson>): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  const segments = json.transcription ?? [];
  for (const [index, seg] of segments.entries()) {
    const start = seg.offsets.from / 1000;
    const end = seg.offsets.to / 1000;
    const words: TranscriptWord[] = [];
    for (const tok of seg.tokens ?? []) {
      const text = tok.text;
      if (!tok.offsets || !text || /^\[_.*\]$/.test(text) || /^<\|.*\|>$/.test(text)) continue;
      const ws = tok.offsets.from / 1000;
      const we = tok.offsets.to / 1000;
      const prev = words[words.length - 1];
      // Sub-word pieces (no leading space) attach to the previous word.
      if (prev && !text.startsWith(" ")) {
        prev.text += text.trim();
        prev.end = Math.max(prev.end, we);
        continue;
      }
      words.push({ text: text.trim(), start: ws, end: Math.max(ws, we), confidence: tok.p });
    }
    const segment = { id: newId("seg"), start, end: Math.max(start, end), text: seg.text.trim(), words: words.filter((w) => w.text) };
    if (index === segments.length - 1 && repeatsTail(out.at(-1), segment)) continue;
    out.push(segment);
  }
  return out;
}

/** Words in the longest copy of a line's end that repeatsTail takes for Whisper's. */
const TAIL_COPY_WORDS = 4;

/**
 * Whisper can write the end of a line again over the quiet at the end of the audio it reads: "…coming in behind it at
 * $3.26." and then "$3.26.", two seconds after it was said. The aligner placed the copy on the price's sound and pulled
 * the words before it early. A last segment that is only the last few words of the one before, after it ends, is that
 * copy. A speaker who says them again mid-recording is in the middle of a window, so it stays.
 */
function repeatsTail(before: TranscriptSegment | undefined, segment: TranscriptSegment) {
  if (!before || !segment.words.length || segment.words.length > TAIL_COPY_WORDS || segment.start < before.end) return false;
  const said = (words: TranscriptWord[]) => words.map(w => normalizeTranscriptToken(w.text)).filter(Boolean);
  const copy = said(segment.words), last = said(before.words).slice(-copy.length);
  return copy.length > 0 && last.length === copy.length && copy.every((w, i) => w === last[i]);
}

