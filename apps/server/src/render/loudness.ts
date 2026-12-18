import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { audioMapArgs, heardAudioKey, LOCAL_MEDIA_INPUT, resolveFfmpeg, type HeardAudio } from "@scarlet/render";
import type { SoundLevels } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { logId } from "../logText.js";
import { AnalysisCache } from "../services/analysisCache.js";
import { ffmpegPosition } from "./ffmpeg.js";

export type { SoundLevels };
export interface Loudness { integratedLufs: number | null; loudnessRangeLu: number | null; truePeakDbtp: number | null }

/** Read ffmpeg's ebur128 summary. Silence reports -inf, which JSON cannot carry, so it becomes null. */
export function parseEbur128(stderr: string): Loudness {
  const summary = stderr.slice(stderr.lastIndexOf("Summary:"));
  const value = (re: RegExp) => {
    const m = re.exec(summary);
    const n = m ? Number(m[1]) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  return {
    integratedLufs: value(/\bI:\s+(-?[\d.]+|-inf)\s+LUFS/),
    loudnessRangeLu: value(/\bLRA:\s+(-?[\d.]+)\s+LU\b/),
    truePeakDbtp: value(/\bPeak:\s+(-?[\d.]+|-inf)\s+dBFS/),
  };
}

function measureLoudness(file: string, from: number | undefined, to: number | undefined, signal: AbortSignal, audio?: HeardAudio,
  onMoment?: (end: number, lufs: number) => void): Promise<Loudness> {
  const args = ["-hide_banner", "-nostats", "-nostdin"];
  if (from !== undefined) args.push("-ss", ffmpegPosition(from));
  if (to !== undefined) args.push("-t", String(to - (from ?? 0)));
  args.push(...LOCAL_MEDIA_INPUT, "-i", file, "-vn", ...audioMapArgs(audio, { filters: `ebur128=peak=true:framelog=${onMoment ? "info" : "verbose"}` }), "-f", "null", "-");
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(resolveFfmpeg(), args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const onAbort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", onAbort, { once: true });
    let partial = "";
    child.stderr.on("data", (d: Buffer) => {
      const chunk = d.toString("utf8");
      stderr = (stderr + chunk).slice(-8192);
      if (!onMoment) return;
      // Each EBU frame describes the preceding 400 ms. Parse complete lines as they arrive,
      // keeping constant memory even for an hours-long program.
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!.slice(-1024);
      for (const line of lines) {
        const frame = /\bt:\s*([\d.]+).*?\bM:\s*(-?[\d.]+)/.exec(line);
        if (frame) onMoment(Math.round(Number(frame[1]) * 10) / 10, Number(frame[2]));
      }
    });
    child.on("error", reject);
    child.on("close", code => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error(`ffmpeg ebur128 exited with ${code}: ${stderr.slice(-400)}`));
      else resolve(parseEbur128(stderr));
    });
  });
}

/** Measure the delivery audio in a single pass. A fully silent program has a true peak
 * of -inf. EBU's -70 LUFS floor is not a measured integrated level for silence. */
export async function programLoudness(file: string, start: number, end: number, signal: AbortSignal): Promise<Loudness & {
  silent: boolean; loudest: { start: number; end: number; momentaryLufs: number } | null;
}> {
  let loudest: { start: number; end: number; momentaryLufs: number } | null = null;
  const levels = await measureLoudness(file, undefined, undefined, signal, undefined, (at, lufs) => {
    if (at < 0.4 || start + at > end + 1e-6 || lufs <= -120 || (loudest && lufs <= loudest.momentaryLufs)) return;
    loudest = { start: +(start + at - 0.4).toFixed(6), end: +(start + at).toFixed(6), momentaryLufs: lufs };
  });
  if (levels.loudnessRangeLu === null) throw new Error("The final mix has no readable EBU R128 measurement.");
  const silent = levels.truePeakDbtp === null;
  return { ...levels, silent, integratedLufs: silent || end - start < 0.4 - 1e-6 ? null : levels.integratedLufs,
    loudest: silent ? null : loudest };
}

// The cache also charges for each key, and this one carries the file's path and fingerprint:
// about 600 bytes a result. Keep a few hundred; a budget under one entry keeps none.
const caches = new WeakMap<Ctx, AnalysisCache<Loudness>>();

/**
 * EBU R128 loudness of a file's heard audio (`audio`: its chosen track or every track mixed, else its first), optionally over a range, measured once for the file as it is now
 * (`identity` is what changes when the file does: its size and times, its hash). `stop` ends the measurement for
 * everyone waiting on it; `signal` stops only this caller's wait.
 */
export function measuredLoudness(ctx: Ctx, file: string, identity: unknown[],
  opts: { projectId?: string; from?: number; to?: number; audio?: HeardAudio; stop?: AbortSignal; signal?: AbortSignal } = {}): Promise<Loudness> {
  let cache = caches.get(ctx);
  // A pass asks for each recording's loudness at once, so measure a few files side by side rather than in turn.
  if (!cache) caches.set(ctx, cache = new AnalysisCache<Loudness>(() => 24, 256 * 1024, 3));
  const { projectId, from, to, audio, stop, signal } = opts;
  // The first track keeps the name its measurement always had.
  const heard = heardAudioKey(audio);
  const key = JSON.stringify(["ebur128", file, ...identity, from, to, ...heard === null ? [] : [heard]]);
  // A file's loudness doesn't change while its identity holds, so keep it beside the project's waveforms across restarts.
  const saved = projectId ? join(ctx.paths.waveforms(projectId), `loudness-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`) : undefined;
  return cache.get(key, async work => {
    if (saved) {
      // A kept figure cut short or damaged (a crash mid-write, a full disk) is measured again, as a missing one is.
      const kept = await readFile(saved, "utf8").then(text => JSON.parse(text) as Loudness | null).catch(() => undefined);
      if (kept && typeof kept === "object" && "integratedLufs" in kept) return kept;
    }
    const measured = await ctx.track(measureLoudness(file, from, to, stop ? AbortSignal.any([work, stop]) : work, audio), projectId);
    if (saved) {
      const temp = `${saved}.${process.pid}.tmp`;
      // Measured again next time instead; the figure in hand is still right.
      await writeFile(temp, JSON.stringify(measured)).then(() => rename(temp, saved))
        .catch(error => ctx.log(`[render] loudness-cache-write-failed project=${logId(projectId!)} ${error instanceof Error ? error.message : String(error)}`));
    }
    return measured;
  }, signal ? { signal } : {});
}

const SOUND_LEVEL_RATE = 24_000;
const SOUND_LEVEL_BLOCK_SAMPLES = Math.round(SOUND_LEVEL_RATE * 0.05); // 50 ms catches brief pauses between tight cuts
const SOUND_LEVEL_BLOCK_BYTES = SOUND_LEVEL_BLOCK_SAMPLES * 2 * 4; // 2 channels (broadband + >2 kHz) * float32
const SOUND_LEVEL_SILENCE_DB = -90;
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = <T>(sorted: readonly T[], p: number): T =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))]!;

/**
 * Summarize 50 ms `[broadbandDb, highFreqDb]` frames (excluding digital silence) into room floor (p5),
 * >2 kHz hiss floor (p25 of the quietest 15% frames, avoiding speech sibilance), active speech level (p90), and SNR.
 */
export function computeSoundLevels(blocks: ReadonlyArray<readonly [number, number]>): SoundLevels {
  const active = blocks.filter(([bb]) => Number.isFinite(bb) && bb > SOUND_LEVEL_SILENCE_DB);
  if (!active.length) return { roomToneDbfs: null, hissDbfs: null, speechDbfs: null, snrDb: null };
  const byBroadband = [...active].sort((a, b) => a[0] - b[0]);
  const room = pct(byBroadband, 0.05)[0];
  const speech = pct(byBroadband, 0.9)[0];
  const quietCount = Math.max(1, Math.ceil(byBroadband.length * 0.15));
  const quietHighFreq = byBroadband.slice(0, quietCount).map(b => b[1]).filter(Number.isFinite).sort((a, b) => a - b);
  const hiss = quietHighFreq.length ? pct(quietHighFreq, 0.25) : null;
  return {
    roomToneDbfs: round1(room),
    hissDbfs: hiss !== null ? round1(hiss) : null,
    speechDbfs: round1(speech),
    snrDb: round1(speech - room),
  };
}

function measureSoundLevels(file: string, from: number | undefined, to: number | undefined, signal: AbortSignal, audio?: HeardAudio): Promise<SoundLevels> {
  const args = ["-hide_banner", "-nostats", "-nostdin"];
  if (from !== undefined) args.push("-ss", ffmpegPosition(from));
  if (to !== undefined) args.push("-t", String(to - (from ?? 0)));
  const filters = "aformat=channel_layouts=mono,asplit=2[bb][hf];[hf]highpass=f=2000[hf2];[bb][hf2]amerge=inputs=2";
  args.push(...LOCAL_MEDIA_INPUT, "-i", file, "-vn", ...audioMapArgs(audio, { filters }), "-ar", String(SOUND_LEVEL_RATE), "-ac", "2", "-f", "f32le", "pipe:1");
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(resolveFfmpeg(), args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const blocks: Array<[number, number]> = [];
    let leftover = Buffer.alloc(0);
    let stderr = "";
    const pushBlock = (buf: Buffer, off: number, samples: number) => {
      let sumBB = 0, sumHF = 0;
      for (let i = 0; i < samples; i++) {
        const p = off + i * 8;
        const bb = buf.readFloatLE(p);
        const hf = buf.readFloatLE(p + 4);
        sumBB += bb * bb;
        sumHF += hf * hf;
      }
      const bbDb = 10 * Math.log10(sumBB / samples + 1e-12);
      const hfDb = 10 * Math.log10(sumHF / samples + 1e-12);
      if (bbDb > SOUND_LEVEL_SILENCE_DB) blocks.push([bbDb, hfDb]);
    };
    const onAbort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
      let off = 0;
      while (off + SOUND_LEVEL_BLOCK_BYTES <= buf.length) {
        pushBlock(buf, off, SOUND_LEVEL_BLOCK_SAMPLES);
        off += SOUND_LEVEL_BLOCK_BYTES;
      }
      leftover = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
    });
    child.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString("utf8")).slice(-4096); });
    child.on("error", reject);
    child.on("close", code => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) reject(signal.reason);
      else if (code !== 0) reject(new Error(`ffmpeg sound-levels exited with ${code}: ${stderr.slice(-400)}`));
      else {
        if (!blocks.length && leftover.length >= 8) pushBlock(leftover, 0, Math.floor(leftover.length / 8));
        resolve(computeSoundLevels(blocks));
      }
    });
  });
}

const levelCaches = new WeakMap<Ctx, AnalysisCache<SoundLevels>>();

/**
 * Post-processing room floor, >2 kHz hiss floor, speech level and SNR of a file's heard audio, cached beside loudness.
 */
export function measuredSoundLevels(ctx: Ctx, file: string, identity: unknown[],
  opts: { projectId?: string; from?: number; to?: number; audio?: HeardAudio; stop?: AbortSignal; signal?: AbortSignal } = {}): Promise<SoundLevels> {
  let cache = levelCaches.get(ctx);
  if (!cache) levelCaches.set(ctx, cache = new AnalysisCache<SoundLevels>(() => 24, 256 * 1024, 3));
  const { projectId, from, to, audio, stop, signal } = opts;
  const heard = heardAudioKey(audio);
  const key = JSON.stringify(["sound-levels-v1", file, ...identity, from, to, ...heard === null ? [] : [heard]]);
  const saved = projectId ? join(ctx.paths.waveforms(projectId), `sound-levels-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.json`) : undefined;
  return cache.get(key, async work => {
    if (saved) {
      const kept = await readFile(saved, "utf8").then(text => JSON.parse(text) as SoundLevels | null).catch(() => undefined);
      if (kept && typeof kept === "object" && "roomToneDbfs" in kept && "hissDbfs" in kept) return kept;
    }
    const measured = await ctx.track(measureSoundLevels(file, from, to, stop ? AbortSignal.any([work, stop]) : work, audio), projectId);
    if (saved) {
      const temp = `${saved}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(measured)).then(() => rename(temp, saved))
        .catch(error => ctx.log(`[render] sound-levels-cache-write-failed project=${logId(projectId!)} ${error instanceof Error ? error.message : String(error)}`));
    }
    return measured;
  }, signal ? { signal } : {});
}
