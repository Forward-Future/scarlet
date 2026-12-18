/**
 * How far a recording's sound runs ahead of or behind its own picture, measured from a talking face: how much the
 * mouth moves from frame to frame against how loud the sound is over the same frames. Speech is loud while the mouth
 * moves, so the two follow each other, and the shift that lines them up best is how far the sound is off. This is
 * evidence for the model: whether a shift is worth correcting is its call.
 */
import type { TimeRange } from "@scarlet/timeline";
import { FFMPEG_QUIET_ARGS, SOURCE_AUDIO_CLOCK, logReason, logRender, resolveFfmpeg, runCapture } from "./exec.js";
import { rangeInput } from "./mediaInput.js";
import { sampledInput } from "./pictureSeek.js";
import { audioMapArgs, type HeardAudio } from "./audioTrack.js";

/** The mouth's area of the frame: [left, top, right, bottom] as fractions. */
export type CropBox = readonly [number, number, number, number];

/** Width and height the mouth is shrunk to: enough to see it open and close, small enough to compare quickly. */
const MOUTH_W = 48, MOUTH_H = 32;
/** Sound is read at this rate: loudness per frame needs no more. */
const SOUND_RATE = 8000;
/** Speech band (Hz) kept for lip-sync correlation so room rumble and hiss don't mask syllables. */
const SPEECH_BAND_FILTERS = `${SOURCE_AUDIO_CLOCK},highpass=f=150,lowpass=f=3800`;
/** Minimum speech log-RMS modulation (p90 - p10, ~2.2 dB) so compressed speech or speech over music passes while flat hum/silence does not. */
export const MIN_SPEECH_DYNAMIC_RANGE = 0.25;
/** Minimum speech-band peak level (p90 log-RMS, ~-54 dBFS) so pure dead air with faint room rustles is treated as silent. */
export const MIN_SPEECH_LEVEL = Math.log(1e-4 + 0.002);

export interface LipSyncReading {
  /** Seconds the sound comes before the picture: positive is heard early, negative late. */
  soundLeads: number;
  /** How closely the mouth's movement follows the sound at that shift, as a correlation (-1..1). */
  match: number;
  /** The same at no shift, as the recording plays now. */
  matchInSync: number;
  /** Frames compared. */
  frames: number;
}

/** Subtract a centered moving average so multi-second speech/pause blocks don't flatten syllable-level correlation peaks. */
export function detrendSignal(values: ArrayLike<number>, windowFrames: number): Float32Array {
  const n = values.length;
  const out = new Float32Array(n);
  if (n === 0) return out;
  const w = Math.max(3, Math.round(windowFrames));
  const halfBefore = Math.floor(w / 2);
  const halfAfter = w - 1 - halfBefore;
  const padded = new Float64Array(n + w - 1);
  for (let i = 0; i < padded.length; i++) {
    const idx = Math.max(0, Math.min(n - 1, i - halfBefore));
    padded[i] = values[idx]!;
  }
  const prefix = new Float64Array(padded.length + 1);
  for (let i = 0; i < padded.length; i++) prefix[i + 1] = prefix[i]! + padded[i]!;
  for (let i = 0; i < n; i++) {
    const mean = (prefix[i + halfBefore + halfAfter + 1]! - prefix[i]!) / w;
    out[i] = values[i]! - mean;
  }
  return out;
}

/** Whether a stretch's speech-band loudness carries real audible speech modulation rather than dead air or flat hum. */
export function hasUsableSpeech(loudness: ArrayLike<number>): boolean {
  const n = loudness.length;
  if (n < 10) return false;
  const sorted = Float32Array.from(loudness).sort();
  const p10 = sorted[Math.floor(n * 0.1)]!;
  const p90 = sorted[Math.floor(n * 0.9)]!;
  return p90 >= MIN_SPEECH_LEVEL && p90 - p10 >= MIN_SPEECH_DYNAMIC_RANGE;
}

/**
 * Combined syllable-band shift curve from mouth aperture (inner-mouth vertical lip/teeth gradient) and log frame motion
 * against speech-band log-RMS loudness. Detrending removes multi-second speech/pause envelopes so offsets down to a
 * few frames produce sharp, repeatable peaks instead of a broad flat mound.
 */
export function lipSyncCurve(
  motion: ArrayLike<number>,
  aperture: ArrayLike<number>,
  loudness: ArrayLike<number>,
  fps: number,
  maxLag: number,
): number[] {
  const detAperture = detrendSignal(aperture, 0.4 * fps);
  const detLoudFast = detrendSignal(loudness, 0.4 * fps);
  const apertureCurve = shiftCurve(detAperture, detLoudFast, maxLag);

  const logMotion = new Float32Array(motion.length);
  for (let i = 0; i < motion.length; i++) logMotion[i] = Math.log(0.5 + Math.max(0, motion[i]!));
  const detMotion = detrendSignal(logMotion, 0.5 * fps);
  const detLoudMed = detrendSignal(loudness, 0.5 * fps);
  const motionCurve = shiftCurve(detMotion, detLoudMed, maxLag);

  const hasAperture = apertureCurve.some(v => Math.abs(v) > 1e-6);
  if (!hasAperture) return motionCurve;
  return apertureCurve.map((v, i) => 0.65 * v + 0.35 * motionCurve[i]!);
}

/** The correlation of `a` with `b` shifted `lag` frames: `a[i]` against `b[i + lag]`. */
export function correlationAt(a: ArrayLike<number>, b: ArrayLike<number>, lag: number): number {
  const from = Math.max(0, -lag), to = Math.min(a.length, b.length - lag);
  const n = to - from;
  if (n < 2) return 0;
  let ma = 0, mb = 0;
  for (let i = from; i < to; i++) { ma += a[i]!; mb += b[i + lag]!; }
  ma /= n; mb /= n;
  let ab = 0, aa = 0, bb = 0;
  for (let i = from; i < to; i++) {
    const x = a[i]! - ma, y = b[i + lag]! - mb;
    ab += x * y; aa += x * x; bb += y * y;
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/** The correlation of the mouth's movement with the sound's loudness at each shift from `-maxLag` to `maxLag` frames. */
export function shiftCurve(motion: ArrayLike<number>, loudness: ArrayLike<number>, maxLag: number): number[] {
  return Array.from({ length: 2 * maxLag + 1 }, (_, i) => correlationAt(motion, loudness, i - maxLag));
}

/**
 * Where a curve from `shiftCurve` peaks, to a fraction of a frame: the shift that lines the mouth and the sound up
 * best. `soundLeads` is positive when the sound comes first.
 */
export function curvePeak(curve: readonly number[], fps: number, frames: number): LipSyncReading {
  const maxLag = (curve.length - 1) / 2;
  let best = 0;
  for (let i = 1; i < curve.length; i++) if (curve[i]! > curve[best]!) best = i;
  // The peak between frames, from the scores either side of the best whole frame.
  let fine = best;
  const before = curve[best - 1], after = curve[best + 1];
  if (before !== undefined && after !== undefined) {
    const bend = before - 2 * curve[best]! + after;
    if (bend < 0) fine = best + Math.max(-0.5, Math.min(0.5, (before - after) / (2 * bend)));
  }
  const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places + 0;
  // Motion at frame i lines up with the sound at frame i + lag: a negative lag is sound that came first.
  return { soundLeads: round(-(fine - maxLag) / fps, 3), match: round(curve[best]!, 2), matchInSync: round(curve[maxLag]!, 2), frames };
}

/** The shift between the mouth's movement and the sound's loudness that lines them up best, within `maxLag` frames either way. */
export function bestShift(motion: ArrayLike<number>, loudness: ArrayLike<number>, fps: number, maxLag: number): LipSyncReading {
  return curvePeak(shiftCurve(motion, loudness, maxLag), fps, Math.min(motion.length, loudness.length));
}

/** Decode greyscale mouth frames once and compute frame-to-frame motion and (optionally) inner-mouth vertical aperture gradient. */
async function mouthSignals(file: string, range: TimeRange, opts: {
  box: CropBox; width: number; height: number; fps: number; decoder?: "videotoolbox" | "cuda"; signal?: AbortSignal;
  includeAperture?: boolean;
}): Promise<{ motion: Float32Array; aperture: Float32Array }> {
  const { box, width, height, fps, includeAperture = true } = opts;
  const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
  const left = even(Math.max(0, box[0]) * width), top = even(Math.max(0, box[1]) * height);
  const w = even(Math.min(width - left, (Math.min(1, box[2]) - Math.max(0, box[0])) * width));
  const h = even(Math.min(height - top, (Math.min(1, box[3]) - Math.max(0, box[1])) * height));
  // The mouth is a few hundred pixels: decoded frames come back to memory either way, so CUDA doesn't keep them.
  const hardware = opts.decoder ? ["-hwaccel", opts.decoder] : [];
  const { input, sample } = await sampledInput(file, range, fps, { signal: opts.signal });
  const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_QUIET_ARGS, "-loglevel", "error", ...hardware, ...input,
    "-map", "0:v:0", "-an", "-vf", `${sample},crop=${w}:${h}:${left}:${top},scale=${MOUTH_W}:${MOUTH_H}:flags=area,format=gray`,
    "-f", "rawvideo", "-"], { signal: opts.signal, maxStderr: 64 * 1024 });
  const size = MOUTH_W * MOUTH_H, count = Math.floor(stdout.length / size);
  const motion = new Float32Array(count);
  const aperture = new Float32Array(includeAperture ? count : 0);
  const y0 = 4, y1 = MOUTH_H - 5, x0 = 6, x1 = MOUTH_W - 6;
  const innerArea = (y1 - y0) * (x1 - x0);
  for (let f = 0; f < count; f++) {
    const base = f * size;
    if (f > 0) {
      let sum = 0;
      const prev = (f - 1) * size;
      for (let p = 0; p < size; p++) sum += Math.abs(stdout[base + p]! - stdout[prev + p]!);
      motion[f] = sum / size;
    }
    if (includeAperture) {
      let dySum = 0;
      for (let y = y0; y < y1; y++) {
        const row = base + y * MOUTH_W;
        const nextRow = row + MOUTH_W;
        for (let x = x0; x < x1; x++) dySum += Math.abs(stdout[nextRow + x]! - stdout[row + x]!);
      }
      aperture[f] = dySum / innerArea;
    }
  }
  return { motion, aperture };
}

/** How much the picture inside `box` changes from each frame to the next: mean grey difference, 0 for the first frame. */
export async function mouthMotion(file: string, range: TimeRange, opts: {
  box: CropBox; width: number; height: number; fps: number; decoder?: "videotoolbox" | "cuda"; signal?: AbortSignal;
}): Promise<Float32Array> {
  return (await mouthSignals(file, range, { ...opts, includeAperture: false })).motion;
}

/** The sound's speech-band loudness over each frame of `range` at `fps`, as the log of its RMS level. */
export async function frameLoudness(file: string, range: TimeRange, opts: { fps: number; frames: number; audio?: HeardAudio; signal?: AbortSignal }): Promise<Float32Array> {
  const { stdout } = await runCapture(resolveFfmpeg(), [...FFMPEG_QUIET_ARGS, "-loglevel", "error", ...rangeInput(file, range),
    ...audioMapArgs(opts.audio, { filters: SPEECH_BAND_FILTERS }), "-vn", "-ac", "1", "-ar", String(SOUND_RATE), "-f", "s16le", "-"],
    { signal: opts.signal, maxStderr: 64 * 1024 });
  const samples = new Int16Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 2));
  const loudness = new Float32Array(opts.frames);
  for (let f = 0; f < opts.frames; f++) {
    const a = Math.floor(f / opts.fps * SOUND_RATE), b = Math.min(samples.length, Math.floor((f + 1) / opts.fps * SOUND_RATE));
    let sum = 0;
    for (let i = a; i < b; i++) sum += (samples[i]! / 32768) ** 2;
    loudness[f] = Math.log(1e-4 + Math.sqrt(b > a ? sum / (b - a) : 0));
  }
  return loudness;
}

/** Measure one stretch of a recording: the mouth in `box` against the sound, shifted up to `maxShift` seconds either way. `curve` is the match at each shift, a frame apart. */
export async function lipSyncStretch(file: string, range: TimeRange, opts: {
  box: CropBox; width: number; height: number; fps: number; maxShift: number; decoder?: "videotoolbox" | "cuda"; signal?: AbortSignal;
  /** The sound to measure against: the recording's chosen track, or every track mixed. */
  audio?: HeardAudio;
}): Promise<LipSyncReading & { curve: number[]; usableSpeech: boolean }> {
  let signals: { motion: Float32Array; aperture: Float32Array };
  try { signals = await mouthSignals(file, range, opts); }
  catch (error) {
    opts.signal?.throwIfAborted();
    if (!opts.decoder) throw error;
    logRender(() => `[media] lip-sync: the ${opts.decoder} decoder couldn't read the mouth, so it was read on the CPU: ${logReason(error)}`, `lip-sync-decoder:${opts.decoder}`);
    signals = await mouthSignals(file, range, { ...opts, decoder: undefined });
  }
  // A frame's loudness is heard from it to the next, so the mouth is read over the same time: how it changes on the way there, and how open it is on average.
  const motion = signals.motion.subarray(1);
  const aperture = Float32Array.from(motion, (_, f) => (signals.aperture[f]! + signals.aperture[f + 1]!) / 2);
  const loudness = await frameLoudness(file, range, { fps: opts.fps, frames: motion.length, audio: opts.audio, signal: opts.signal });
  const curve = lipSyncCurve(motion, aperture, loudness, opts.fps, Math.max(1, Math.round(opts.maxShift * opts.fps)));
  return { ...curvePeak(curve, opts.fps, motion.length), curve: curve.map(n => Math.round(n * 1e4) / 1e4), usableSpeech: hasUsableSpeech(loudness) };
}
