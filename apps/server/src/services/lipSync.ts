/**
 * Whether a recording's sound keeps time with its own picture, from a face talking in it: a few stretches across the
 * recording, each measured on its own (render/lipSync.ts), so a steady offset shows as the same answer everywhere and
 * a drifting one as answers that grow. Each stretch is measured once and kept beside the waveform. This is evidence
 * for the model, never a verdict: whether and how far to shift the sound is its call.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { curvePeak, heardAudio, heardAudioKey, lipSyncStretch, resolveMediaFileAsync, type CropBox, type LipSyncReading } from "@scarlet/render";
import type { MediaAsset, TranscriptWord } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { atomicWriteFile, rememberLast } from "../util.js";
import { clip, humanDuration, logId } from "../logText.js";
import { editorFirst } from "./editorFirst.js";
import { faceSamples, type FaceSample } from "./faces.js";
import { r3, readingIdentity, type VideoMedia } from "./pictureReading.js";
import { pictureLane, readingDecoder } from "./pictureWork.js";
import { fromSameRecording, namesItsPictures } from "./sameRecording.js";

/** Bump when the measurement changes. Kept stretches are measured again. */
const LIP_SYNC_VERSION = 5;
/** Seconds either way a stretch looks for the sound's shift. */
const MAX_SHIFT = 1.5;
/** Stretches measured by default, and their length: six of 30 s found the same 0.65 s on a 35-minute recording, each 0.6-0.7 s. */
export const LIP_SYNC_STRETCHES = 6;
export const LIP_SYNC_SECONDS = 30;

export interface LipSyncStretch {
  /** Source seconds measured. */
  from: number; to: number;
  /** The face measured: where its mouth was looked at (fractions of the frame), roughly where it looks and its seconds in frame in the stretch. */
  face?: { mouth: [number, number, number, number]; yaw: number; seconds: number };
  /** The measurement, when there is one. */
  reading?: LipSyncReading;
  /** The match at each shift a frame apart, kept to read the stretches together. */
  curve?: number[];
  /** Why the stretch wasn't measured. */
  unmeasured?: string;
}

export interface LipSyncResult {
  mediaId: string;
  /** Seconds a frame lasts: a measurement finer than about half of it is noise. */
  frameSeconds: number;
  stretches: Array<Omit<LipSyncStretch, "curve">>;
  /**
   * The stretches measured, read together: the match at each shift averaged over them, and where that peaks. One
   * stretch's peak can wander a few tenths of a second where the speaker moves their head or pauses; together they
   * settle on the shift they share.
   */
  together?: LipSyncReading & { stretches: number };
  /** Whether every stretch has an answer. Stretches still being measured go on in the background: ask again. */
  done: boolean;
}

/** The stretches to measure across `from`-`to`: `count` of `seconds` each, spread evenly, or the whole range when it is shorter. */
export function lipSyncStretches(from: number, to: number, count = LIP_SYNC_STRETCHES, seconds = LIP_SYNC_SECONDS): Array<{ from: number; to: number }> {
  const length = to - from;
  if (!(length > 0)) return [];
  if (length <= seconds * count) {
    const n = Math.max(1, Math.min(count, Math.round(length / seconds)));
    return Array.from({ length: n }, (_, i) => ({ from: r3(from + i * length / n), to: r3(from + (i + 1) * length / n) }));
  }
  return Array.from({ length: count }, (_, i) => {
    const middle = from + (i + 0.5) * length / count;
    return { from: r3(middle - seconds / 2), to: r3(middle + seconds / 2) };
  });
}

/**
 * Shift each band's stretch onto active speech when transcript words exist, so raw recordings with long silent reads
 * or resets between takes don't waste lip-sync stretches on dead air. Uses O(N) 1-second prefix sums so long
 * recordings stay instant, and reuses any already-measured/in-flight stretch in a band (`reuseInBand`) so a
 * transcript arriving mid-check never discards finished work.
 */
export function talkingStretches(
  from: number,
  to: number,
  words: readonly Pick<TranscriptWord, "start" | "end">[] | undefined,
  count = LIP_SYNC_STRETCHES,
  seconds = LIP_SYNC_SECONDS,
  reuseInBand?: (bandStart: number, bandEnd: number, mid: { from: number; to: number }) => { from: number; to: number } | undefined,
): Array<{ from: number; to: number }> {
  const fallback = lipSyncStretches(from, to, count, seconds);
  if (to - from <= seconds * count) return fallback;
  const bandLen = (to - from) / count;
  const totalBins = Math.max(1, Math.ceil(to - from));
  let prefix: Float64Array | undefined;
  if (words?.length) {
    const bins = new Float64Array(totalBins);
    let any = false;
    for (const w of words) {
      if (!(w.end > w.start)) continue;
      const ws = Math.max(from, w.start), we = Math.min(to, w.end);
      if (we <= ws) continue;
      any = true;
      const b0 = Math.max(0, Math.floor(ws - from));
      const b1 = Math.min(totalBins - 1, Math.floor(we - from));
      for (let b = b0; b <= b1; b++) {
        const lo = from + b, hi = lo + 1;
        bins[b] = Math.min(1, bins[b]! + Math.max(0, Math.min(we, hi) - Math.max(ws, lo)));
      }
    }
    if (any) {
      prefix = new Float64Array(totalBins + 1);
      for (let b = 0; b < totalBins; b++) prefix[b + 1] = prefix[b]! + bins[b]!;
    }
  }
  const spokenDuration = (lo: number, hi: number) => {
    if (!prefix) return 0;
    const i0 = Math.max(0, Math.min(totalBins, Math.floor(lo - from)));
    const i1 = Math.max(i0, Math.min(totalBins, Math.ceil(hi - from)));
    return prefix[i1]! - prefix[i0]!;
  };
  return Array.from({ length: count }, (_, i) => {
    const bandStart = from + i * bandLen;
    const bandEnd = from + (i + 1) * bandLen;
    const mid = fallback[i]!;
    const reused = reuseInBand?.(bandStart, bandEnd, mid);
    if (reused) return reused;
    if (!prefix) return mid;
    let bestStart = mid.from;
    let bestSpeech = spokenDuration(mid.from, mid.from + seconds);
    // Keep the band midpoint when it already has generous speech (>= 40% spoken); otherwise pick the busiest window.
    if (bestSpeech < seconds * 0.4) {
      const maxStart = bandEnd - seconds;
      for (let s = bandStart; s <= maxStart + 1e-6; s += 2) {
        const clamped = Math.min(s, maxStart);
        const dur = spokenDuration(clamped, clamped + seconds);
        if (dur > bestSpeech + 0.5) {
          bestSpeech = dur;
          bestStart = clamped;
        }
      }
    }
    return { from: r3(bestStart), to: r3(bestStart + seconds) };
  });
}

/**
 * The face to measure in a stretch and its mouth's area: the face in frame most often, its box where it usually is
 * (the middle of each side over the frames it was seen in). Faces are kept as tracks only in `faces`; here a frame's
 * faces are told apart by place, the one nearest where the face was last seen. The detector's box runs from about the
 * hairline to under the chin; the mouth is in its lower third, a little past the chin when it opens.
 */
export function mouthOf(samples: readonly FaceSample[], from: number, to: number) {
  const seen = samples.filter(s => s.at >= from && s.at < to);
  const groups: Array<Array<{ box: number[]; yaw: number }>> = [];
  const centre = (box: readonly number[]) => [(box[0]! + box[2]!) / 2, (box[1]! + box[3]!) / 2] as const;
  for (const sample of seen) {
    for (const [x0, y0, x1, y1, , yaw] of sample.faces) {
      const box = [x0, y0, x1, y1], [cx, cy] = centre(box);
      const near = groups.find(g => {
        const last = g.at(-1)!.box, [lx, ly] = centre(last);
        return Math.hypot(cx - lx, cy - ly) <= last[2]! - last[0]!;
      });
      (near ?? (groups[groups.length] = [])).push({ box, yaw });
    }
  }
  const group = groups.sort((a, b) => b.length - a.length)[0];
  if (!group || seen.length < 2) return;
  const median = (values: number[]) => { const v = [...values].sort((a, b) => a - b); return v[v.length >> 1]!; };
  const [x0, y0, x1, y1] = [0, 1, 2, 3].map(i => median(group.map(g => g.box[i]!))) as [number, number, number, number];
  const w = x1 - x0, h = y1 - y0;
  const mouth = [Math.max(0, x0 + 0.15 * w), Math.max(0, y0 + 0.62 * h), Math.min(1, x1 - 0.15 * w), Math.min(1, y1 + 0.08 * h)].map(r3) as [number, number, number, number];
  // Frames are looked at about twice a second: the face's seconds in frame are its share of the frames looked at.
  return { mouth, yaw: Math.round(median(group.map(g => g.yaw)) / 5) * 5, seconds: r3((to - from) * group.length / seen.length) };
}

interface Kept { identity: string; stretches: Record<string, LipSyncStretch> }

const keptFiles = new Map<string, Promise<Kept>>();
/** The stretches being measured. `asked`: a request waits for it. `stop`: what ends it, which for one begun ahead of any request can be a pause. */
const measuring = new Map<string, { job: Promise<LipSyncStretch>; asked: boolean; stop: AbortSignal }>();
/** The save of each file under way, the next waiting for it. */
const saving = new Map<string, Promise<void>>();
const MAX_KEPT = 32;
const STILL_FINDING = "The faces in this stretch are still being found: ask again.";
const STILL_MEASURING = "Still being measured: ask again.";

export function lipSyncIdentity(media: MediaAsset) {
  // A reading against a track the editor chose is that track's. The first track's readings keep their name.
  const heard = heardAudioKey(heardAudio(media));
  return readingIdentity(LIP_SYNC_VERSION, media, MAX_SHIFT, ...heard === null ? [] : [heard]);
}

/**
 * Measure each stretch of a recording not measured yet, waiting up to `waitMs` for the answers; the rest carry on and
 * are kept. `ahead` measures them before anything has asked (pictureAhead.ts): one at a time, behind every request, for
 * as long as that takes or until its `signal`, which then ends the measuring too and not only the wait.
 */
export async function lipSync(ctx: Ctx, media: VideoMedia, range: { from?: number; to?: number; count?: number; seconds?: number },
  opts: { waitMs?: number; signal?: AbortSignal; ahead?: boolean } = {}): Promise<LipSyncResult> {
  if (media.kind !== "video") throw new Error("Only a video has a picture to keep time with.");
  if (media.hasAudio === false) throw new Error("This video has no sound of its own to measure against its picture.");
  const duration = media.duration;
  if (!duration || !media.width || !media.height || !media.fps) throw new Error("The recording is still being prepared. Ask again in a moment.");
  const file = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
  if (!file) throw new Error("The recording's file is missing.");
  const fps = media.fps, width = media.width, height = media.height;
  const from = Math.max(0, range.from ?? 0), to = Math.min(duration, range.to ?? duration);
  const path = join(ctx.paths.waveforms(media.projectId), `${media.id}.lip-sync.json`);
  const fileKey = `${path}\0${lipSyncIdentity(media)}`;
  const kept = await rememberLast(keptFiles, fileKey, keptFiles.get(fileKey) ?? (async (): Promise<Kept> => {
    try {
      const read = JSON.parse(await readFile(path, "utf8")) as Kept;
      if (read.identity === lipSyncIdentity(media) && read.stretches) return read;
    } catch { /* Not measured yet. */ }
    return { identity: lipSyncIdentity(media), stretches: {} };
  })(), MAX_KEPT);
  const transcript = media.transcriptId ? ctx.repos?.transcripts?.get(media.transcriptId) : undefined;
  const words = transcript?.segments.flatMap(s => s.words);
  const stretchLen = range.seconds ?? LIP_SYNC_SECONDS;
  const reuseInBand = (bandStart: number, bandEnd: number, mid: { from: number; to: number }) => {
    const midKey = `${mid.from}-${mid.to}`;
    if (kept.stretches[midKey]?.reading || measuring.has(`${fileKey}\0${midKey}`)) return mid;
    for (const existing of Object.values(kept.stretches)) {
      if (!existing.reading) continue;
      if (existing.from >= bandStart - 0.05 && existing.to <= bandEnd + 0.05 && Math.abs((existing.to - existing.from) - stretchLen) < 0.05) {
        return { from: existing.from, to: existing.to };
      }
    }
    return undefined;
  };
  const stretches = talkingStretches(from, to, words, range.count, range.seconds, reuseInBand);
  // Stretches finish together, so their saves go one after another, each with all that is kept by then: run side by
  // side, an earlier save that landed last would leave the file without stretches measured after it.
  const save = () => {
    const next = (saving.get(path) ?? Promise.resolve()).catch(() => {})
      .then(() => atomicWriteFile(path, JSON.stringify(kept), `${path}.${randomUUID()}.tmp`));
    saving.set(path, next);
    void next.catch(error => ctx.log(`[media] lip-sync-save-failed id=${logId(media.id)} project=${logId(media.projectId)} ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { if (saving.get(path) === next) saving.delete(path); });
    return next;
  };

  // Which stretches to measure is settled above, from this project alone. The very same ones may be measured in another.
  const wanted = stretches.map(s => `${s.from}-${s.to}`).filter(key => !kept.stretches[key] && !measuring.has(`${fileKey}\0${key}`));
  if (wanted.length && namesItsPictures(media)) {
    const found = await fromSameRecording(ctx, media, "lip-sync", async other => {
      const read = JSON.parse(await readFile(join(ctx.paths.waveforms(other.projectId), `${other.id}.lip-sync.json`), "utf8")) as Kept;
      const same = read.identity === lipSyncIdentity(media) ? wanted.flatMap(key => read.stretches[key] ? [[key, read.stretches[key]] as const] : []) : [];
      return same.length ? same : undefined;
    });
    for (const [key, stretch] of found ?? []) kept.stretches[key] ??= stretch;
    if (found) await save().catch(() => {});
  }

  const measure = (stretch: { from: number; to: number }): Promise<LipSyncStretch> => {
    const key = `${stretch.from}-${stretch.to}`, id = `${fileKey}\0${key}`;
    if (kept.stretches[key]) return Promise.resolve(kept.stretches[key]!);
    const running = measuring.get(id);
    if (running) {
      // Left to whoever asked for it.
      if (opts.ahead) return Promise.resolve({ ...stretch, unmeasured: STILL_MEASURING });
      if (!running.asked) {
        running.asked = true;
        pictureLane(ctx).recheck();
        void faceSamples(ctx, media, stretch, { waitMs: 0 }).catch(() => {});
      }
      // A pause stops what was begun ahead of any request, not what a request waits for.
      return running.job.catch(error => {
        if (!running.stop.aborted || ctx.projectSignal(media.projectId).aborted) throw error;
        return measure(stretch);
      });
    }
    const signal = opts.ahead && opts.signal || ctx.projectSignal(media.projectId);
    const own = { asked: !opts.ahead, stop: signal }, unasked = opts.ahead ? () => !own.asked : undefined;
    const job = ctx.track(editorFirst.run(unasked, async (): Promise<LipSyncStretch> => {
      const began = performance.now();
      const what = `id=${logId(media.id)} project=${logId(media.projectId)} stretch=${stretch.from}-${stretch.to}`;
      try {
        signal.throwIfAborted();
        // The faces in the stretch say where the mouth is: found once for the video and kept, as `faces` answers.
        const found = await faceSamples(ctx, media, stretch, opts.ahead ? { ahead: true, signal } : { waitMs: 120_000, signal });
        signal.throwIfAborted();
        // Not kept: asked again, the faces may be found by then.
        if (!found.done) return { ...stretch, unmeasured: found.error ? `Faces couldn't be found: ${found.error}` : STILL_FINDING };
        const face = mouthOf(found.samples, stretch.from, stretch.to);
        const length = stretch.to - stretch.from;
        let result: LipSyncStretch;
        if (!face || face.seconds < length / 2) {
          result = { ...stretch, ...(face && { face }), unmeasured: face ? `A face is in frame for only ${face.seconds.toFixed(1)} of ${length.toFixed(0)} s.` : "No face is in frame." };
        } else {
          const decoder = await readingDecoder(ctx.settings().render.hwaccel);
          const reading = await pictureLane(ctx).run(signal => lipSyncStretch(file, { start: stretch.from, end: stretch.to },
            { box: face.mouth satisfies CropBox, width, height, fps, maxShift: MAX_SHIFT, decoder, signal, audio: heardAudio(media) }),
            { signal, priority: () => unasked?.() ? "background" : false });
          const { curve, usableSpeech, ...measured } = reading;
          result = !usableSpeech
            ? { ...stretch, face, unmeasured: "Little or no speech in this stretch." }
            : { ...stretch, face, reading: measured, curve };
        }
        ctx.log(`[media] lip-sync ${what} ${result.reading ? `measured on ${result.reading.frames} frames` : `unmeasured: ${result.unmeasured ?? "no face held in frame"}`} in ${humanDuration(performance.now() - began)}`);
        kept.stretches[key] = result;
        await save();
        return result;
      } catch (error) {
        if (!signal.aborted) ctx.log(`[media] lip-sync ${what} failed after ${humanDuration(performance.now() - began)}: ${clip(error instanceof Error ? error.message : String(error))}`);
        throw error;
      }
    }), media.projectId, () => unasked?.() ? "unasked" : "work").finally(() => measuring.delete(id));
    measuring.set(id, Object.assign(own, { job }));
    return job;
  };

  let before: Promise<unknown> | undefined;
  const jobs = stretches.map(s => {
    const job = (before ? before.then(() => measure(s)) : measure(s)).catch((error: unknown): LipSyncStretch =>
      ({ ...s, unmeasured: `Couldn't measure: ${error instanceof Error ? error.message : String(error)}` }));
    if (opts.ahead) before = job;
    return job;
  });
  const answers: Array<LipSyncStretch | undefined> = stretches.map(() => undefined);
  jobs.forEach((job, i) => void job.then(a => { answers[i] = a; }));
  if (opts.ahead) await Promise.all(jobs);
  else await new Promise<void>(resolve => {
    const timer = setTimeout(done, opts.waitMs ?? 60_000);
    function done() { clearTimeout(timer); opts.signal?.removeEventListener("abort", done); resolve(); }
    opts.signal?.addEventListener("abort", done, { once: true });
    void Promise.all(jobs).then(done);
  });
  // A moment for answers that settled with the last of them.
  await Promise.resolve();
  const curves = answers.flatMap(a => a?.curve && a.reading ? [{ curve: a.curve, frames: a.reading.frames, yaw: Math.abs(a.face?.yaw ?? 0) }] : []);
  const lags = curves[0]?.curve.length ?? 0;
  const hasFrontal = curves.some(c => c.yaw < 20);
  const weighted = curves.map(c => ({ ...c, weight: c.frames * (hasFrontal && c.yaw >= 20 ? 0.25 : 1) }));
  const totalWeight = weighted.reduce((n, c) => n + c.weight, 0);
  const together = curves.length > 1 && totalWeight > 0 && curves.every(c => c.curve.length === lags)
    ? { ...curvePeak(Array.from({ length: lags }, (_, i) => weighted.reduce((n, c) => n + c.curve[i]! * c.weight, 0) / totalWeight), fps,
        curves.reduce((n, c) => n + c.frames, 0)), stretches: curves.length }
    : undefined;
  return {
    mediaId: media.id, frameSeconds: r3(1 / fps),
    stretches: stretches.map((s, i) => { const { curve: _, ...shown } = answers[i] ?? { ...s, unmeasured: STILL_MEASURING }; return shown; }),
    ...(together && { together }),
    done: answers.every(a => a && a.unmeasured !== STILL_FINDING),
  };
}
