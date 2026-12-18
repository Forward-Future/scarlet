/**
 * Where a screen recording starts against the recording that heard the keys and clicks made on it. A screen recorded
 * without its sound shares nothing `audio_sync` can hear, and often shows no camera preview either. Two passes on one
 * such pair were told only that nothing matched: one found the 1.4 s between them by hand in fifteen calls, the other
 * cut the video with the screen that far out (2026-12-15).
 *
 * A screen that was holding still changes a few hundredths of a second after the key or click that changed it. One such
 * pair proves nothing. Many at one offset do, when no other offset comes near. The minutes with the most keys and clicks
 * hold nearly all of it, and the rest only noise, so every start is judged by those minutes of the sound, and the screen
 * is read only where they can fall. On that recording the true start, moved to anywhere within a minute, stood 8 deviations
 * above chance and 3 clear of the next best, and none of 80 false ones did (2026-12-16). This is evidence for
 * the model: it places the recording.
 */
import { heardAudio, resolveMediaFileAsync } from "@scarlet/render";
import type { MediaAsset, TranscriptWord } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { humanDuration, logId } from "../logText.js";
import { pictureReader, r3, readingFrameSize, readingIdentity, withFrames, type ReadingWindow, type VideoMedia } from "./pictureReading.js";
import { previewGray } from "./previewSync.js";
import { recordingWav, type RecordingAudio } from "./recordingAudio.js";
import { linkedTranscript } from "./transcriptReader.js";

/** Samples a second of the decoded sound, and the seconds each level covers. */
const RATE = 16_000, STEP = 0.005;
/** Seconds either way the start is looked for, and the seconds of starts judged together. */
const SEARCH = 60, TOGETHER = 10;
/** Seconds a screen takes to answer a key or a click: the app draws it, the display shows it, the recorder takes the next frame. */
const ANSWERS = 0.06;
/** Steps either side that count as the same offset: an app doesn't answer each key equally fast. */
const SPREAD = 4;
/** Decibels of sharpness (of the 10 it goes to) that make a sound a key or a click when they are counted. */
const A_CLICK = 5;
/** What an answer needs: deviations above the usual offset, deviations clear of the next best one, and moments compared. */
const ABOVE_CHANCE = 7, CLEAR_OF_NEXT = 2.5, MIN_MOMENTS = 40;
/** From how far above and clear the best offset is named without an answer, for the model to check on the recordings. */
const WORTH_A_LOOK = 6, NEARLY_CLEAR = 1.8;

/** Bump when what is read of the picture changes. Kept windows are read again. */
const MOMENTS_VERSION = 1;
/** Seconds of the screen read and kept together, and how many such stretches of the sound are compared. */
const WINDOW = 60, WINDOWS = 10;
/** The windows read first. A picture that never holds still in them is a camera's, and the rest isn't read. */
const FIRST_WINDOWS = 4, STILL_SHARE = 0.03;
/** Frames a second compared, and their longer side. A typed letter changes a few of these pixels. */
const MOMENTS_FPS = 30, MOMENTS_SIDE = 160;
/** Grey levels a pixel moves by when it changed, and the pixels a moment needs to be more than a caret or noise. */
const CHANGED = 3, MIN_PIXELS = 3;

/** A moment a picture that had held still changed: source second, pixels changed, and the middle of them. */
export type ScreenMoment = [at: number, pixels: number, x: number, y: number];
interface MomentWindow { frames: number; still: number; moments: ScreenMoment[] }

/** The pixels that changed between two frames, and the middle of the box they are in. */
export function changedPixels(before: Uint8Array, after: Uint8Array, width: number): { pixels: number; x: number; y: number } | undefined {
  let pixels = 0, x0 = width, x1 = -1, y0 = -1, y1 = -1;
  for (let i = 0; i < after.length; i++) {
    if (Math.abs(after[i]! - before[i]!) <= CHANGED) continue;
    const x = i % width, y = Math.floor(i / width);
    if (y0 < 0) y0 = y;
    y1 = y;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    pixels++;
  }
  return pixels ? { pixels, x: (x0 + x1) / 2, y: (y0 + y1) / 2 } : undefined;
}

async function readWindow(ctx: Ctx, media: VideoMedia, file: string, { start, end, unasked, turn }: ReadingWindow, signal: AbortSignal): Promise<MomentWindow> {
  const { width, height } = await readingFrameSize(media, file, MOMENTS_SIDE);
  const read: MomentWindow = { frames: 0, still: 0, moments: [] };
  let last: Uint8Array | undefined, held = 0;
  await withFrames(ctx, media, file, "screen-moments", { start, end, fps: MOMENTS_FPS, width, height, signal, fromCopy: true, unasked, turn }, (at, rgb) => {
    const now = previewGray(rgb);
    if (last) {
      const change = changedPixels(last, now, width);
      read.frames++;
      if (!change) read.still++;
      else if (held >= 2) read.moments.push([r3(at), change.pixels, change.x, change.y]);
      held = change ? 0 : held + 1;
    }
    last = now;
    return false;
  }, async () => undefined);
  return read;
}

const reading = pictureReader<MomentWindow>({
  name: "screen-moments", window: WINDOW, askedOnly: true, read: readWindow,
  identity: media => readingIdentity(MOMENTS_VERSION, media, MOMENTS_FPS, MOMENTS_SIDE, CHANGED, WINDOW),
});

/** What the sound says about keys and clicks, a value every `STEP` seconds. */
export interface HeardClicks {
  /** Decibels the sound stands above what is just before and after it, past the first 5 and up to 10 of them: a key's snap is over in hundredths of a second. */
  sharp: Float32Array;
  /** Whether a word is being said: a consonant is as sharp as a key. */
  spoken: Uint8Array;
}

/** Find the sharp sounds of a recording, a minute at a time: three hours of it are 350 MB. */
export async function heardClicks(audio: Pick<RecordingAudio, "samples" | "pcm">, words: readonly Pick<TranscriptWord, "start" | "end">[]): Promise<HeardClicks> {
  const hop = RATE * STEP, n = Math.floor(audio.samples / hop), minute = 60 / STEP;
  const level = new Float32Array(n), snap = new Float32Array(n), sharp = new Float32Array(n), spoken = new Uint8Array(n);
  // The second difference turns voices and hum down and leaves the snap of a key.
  let one = 0, two = 0;
  for (let from = 0; from < n; from += minute) {
    const to = Math.min(n, from + minute), pcm = await audio.pcm(from * STEP, to * STEP);
    for (let i = from; i < to; i++) {
      let energy = 0;
      for (let k = (i - from) * hop; k < (i - from + 1) * hop; k++) {
        const x = pcm[k]! / 32768, y = x - 2 * one + two;
        two = one; one = x; energy += y * y;
      }
      level[i] = 10 * Math.log10(energy / hop + 1e-11);
    }
  }
  for (const w of words) spoken.fill(1, Math.max(0, Math.round((w.start - 0.06) / STEP)), Math.max(0, Math.round((w.end + 0.1) / STEP)));
  for (let i = 12; i < n - 16; i++) {
    if (spoken[i]) continue;
    let before = -200, after = 0;
    for (let k = i - 10; k <= i - 3; k++) before = Math.max(before, level[k]!);
    for (let k = i + 7; k <= i + 14; k++) after += level[k]!;
    snap[i] = Math.max(0, Math.min(15, level[i]! - Math.max(before, after / 8)) - 5);
  }
  for (let i = 1; i < n - 1; i++) sharp[i] = Math.max(snap[i - 1]!, snap[i]!, snap[i + 1]!);
  return { sharp, spoken };
}

/**
 * The minutes of a recording with the most keys and clicks in them, the most first. One without any is left out, and so
 * is what it heard after `until` seconds: a camera left running for an hour after the screen stopped shares none of that.
 */
export function clickiest({ sharp }: Pick<HeardClicks, "sharp">, until = Infinity, count = WINDOWS): number[] {
  const end = Math.min(sharp.length, Math.ceil(until / STEP)), sums = new Float64Array(Math.ceil(end * STEP / WINDOW));
  for (let i = 0; i < end; i++) if (sharp[i]! > 3) sums[Math.floor(i * STEP / WINDOW)]! += sharp[i]!;
  return [...sums.keys()].filter(i => sums[i]! > 0).sort((a, b) => sums[b]! - sums[a]! || a - b).slice(0, count);
}

/** The minutes of a screen those minutes of the sound can fall in when it starts up to `SEARCH` seconds either way: themselves first, then the ones beside them. */
export function screenMinutes(minutes: readonly number[], duration: number): number[] {
  const reach = Math.ceil(SEARCH / WINDOW), beside = Array.from({ length: reach }, (_, i) => i + 1);
  return [...new Set([...minutes, ...beside.flatMap(d => minutes.flatMap(i => [i - d, i + d]))])].filter(i => i >= 0 && i * WINDOW < duration);
}

/**
 * The moments that can answer a key or a click. A spot that keeps changing by itself (a blinking caret, a spinner, a
 * clock) is left out: one that changes three more times within 4 s.
 */
export function answers(moments: readonly ScreenMoment[]): ScreenMoment[] {
  const same = (a: ScreenMoment, b: ScreenMoment) => Math.abs(a[2] - b[2]) < 0.6 && Math.abs(a[3] - b[3]) < 0.6;
  return moments.filter((m, i) => {
    if (m[1] < MIN_PIXELS) return false;
    let repeats = 0;
    for (let k = i - 1; k >= 0 && m[0] - moments[k]![0] < 4; k--) if (same(m, moments[k]!)) repeats++;
    for (let k = i + 1; k < moments.length && moments[k]![0] - m[0] < 4; k++) if (same(m, moments[k]!)) repeats++;
    return repeats < 3;
  });
}

export interface ClickMatch {
  /** Whether it stands clear of every other offset. One that doesn't is a place to look, no answer. */
  plain: boolean;
  /** Seconds the screen recording starts after the one that heard it (negative: before). */
  offset: number;
  /** How far the true offset can be from it. */
  uncertainty: number;
  /** Moments compared: the still screen changed, and nobody was talking. How many of them have a key or a click at this offset, and at the usual other one. */
  moments: number; heard: number; usual: number;
  /** A few of them, for a look: the sound in one recording and the change it made in the other, source seconds. */
  examples: Array<{ heardAt: number; screenAt: number }>;
}

/** The offset at which the screen's moments answer the keys and clicks heard, or nothing when no offset is even worth a look. `duration`: the screen recording's. */
export async function matchClicks(moments: readonly ScreenMoment[], clicks: HeardClicks, duration: number): Promise<ClickMatch | undefined> {
  const { sharp, spoken } = clicks;
  const lags = Math.round(SEARCH / STEP), width = 2 * lags + 1, n = sharp.length;
  /** The best offset for these moments within `reach` steps of `around`, against every other one within a minute of it. */
  const look = async (list: readonly ScreenMoment[], around: number, reach = lags) => {
    // Each is tens of milliseconds of arithmetic: let the engine answer others in between.
    await new Promise(resolve => setImmediate(resolve));
    const sums = new Float64Array(width), counts = new Float64Array(width);
    for (const [at] of list) {
      const center = Math.round(at / STEP) + around;
      for (let i = Math.max(0, center - lags); i <= Math.min(n - 1, center + lags); i++) {
        if (spoken[i]) continue;
        const lag = i - center + lags;
        counts[lag]!++;
        sums[lag]! += sharp[i]!;
      }
    }
    // Each offset compares another number of moments, as talking hides some: its score is against what that many bring by chance.
    let sum = 0, count = 0;
    for (let i = 0; i < width; i++) { sum += sums[i]!; count += counts[i]!; }
    const mean = sum / Math.max(1, count);
    const score = Float64Array.from(sums, (s, i) => counts[i] ? (s - mean * counts[i]!) / Math.sqrt(counts[i]! + 1) : 0);
    const smooth = score.map((_, i) => {
      let total = 0, weight = 0;
      for (let d = -SPREAD; d <= SPREAD; d++) {
        if (i + d < 0 || i + d >= width) continue;
        const w = 1 - Math.abs(d) / (SPREAD + 1);
        total += w * score[i + d]!; weight += w;
      }
      return total / weight;
    });
    let best = lags - reach;
    for (let i = best + 1; i <= lags + reach; i++) if (smooth[i]! > smooth[best]!) best = i;
    let total = 0, squares = 0, others = 0, next = -Infinity;
    for (let i = 0; i < width; i++) {
      if (Math.abs(i - best) * STEP <= 0.3) continue;
      total += smooth[i]!; squares += smooth[i]! ** 2; others++;
      if (smooth[i]! > next) next = smooth[i]!;
    }
    const deviation = Math.sqrt(Math.max(0, squares / others - (total / others) ** 2));
    return { list, lag: around + best - lags, above: (smooth[best]! - total / others) / deviation, clear: (smooth[best]! - next) / deviation };
  };
  /** The sharpest sound at an offset beside a moment, or nothing where it was in speech or outside the recording. */
  const beside = (at: number, lag: number) => {
    const center = Math.round(at / STEP) + lag;
    if (center < SPREAD || center >= n - SPREAD || spoken[center]) return;
    let step = center;
    for (let i = center - SPREAD; i <= center + SPREAD; i++) if (sharp[i]! > sharp[step]!) step = i;
    return { step, level: sharp[step]! };
  };
  // A start is judged by the moments that fall in the sound's minutes with the most keys when the screen starts there.
  const minutes = new Set(clickiest(clicks, duration + SEARCH)), together = TOGETHER / STEP;
  const tried: Array<Awaited<ReturnType<typeof look>>> = [];
  for (let around = together / 2 - lags; around < lags; around += together) {
    const list = moments.filter(m => minutes.has(Math.floor((m[0] + around * STEP) / WINDOW)));
    if (list.length >= MIN_MOMENTS) tried.push(await look(list, around, together / 2));
  }
  const best = tried.sort((a, b) => b.above - a.above)[0];
  if (!best) return;
  const other = tried.find(t => Math.abs(t.lag - best.lag) * STEP > 0.3)?.above ?? 0;
  const clear = Math.min(best.clear, best.above - other);
  if (!(best.above >= WORTH_A_LOOK && clear >= NEARLY_CLEAR)) return;
  // Every second moment on its own finds the same offset, so no single one made it.
  const halves = [await look(best.list.filter((_, i) => i % 2 === 0), best.lag), await look(best.list.filter((_, i) => i % 2 === 1), best.lag)];
  const plain = best.above >= ABOVE_CHANCE && clear >= CLEAR_OF_NEXT && halves.every(half => Math.abs(half.lag - best.lag) * STEP <= 0.05);
  const at = (lag: number) => best.list.flatMap(m => { const sound = beside(m[0], lag); return sound ? [{ m, ...sound }] : []; });
  const loud = (list: ReturnType<typeof at>) => list.filter(s => s.level >= A_CLICK);
  const here = at(best.lag), heard = loud(here);
  if (here.length < MIN_MOMENTS) return;
  const elsewhere = Array.from({ length: 40 }, (_, i) => (i - 19.5) * 1.03).map(seconds => at(best.lag + Math.round(seconds / STEP))).filter(list => list.length);
  const usual = elsewhere.reduce((sum, list) => sum + loud(list).length / list.length, 0) / Math.max(1, elsewhere.length);
  const examples: ClickMatch["examples"] = [];
  for (const { m, step } of heard.sort((a, b) => b.level - a.level)) {
    if (examples.length === 3) break;
    if (examples.every(e => Math.abs(e.screenAt - m[0]) > 20)) examples.push({ heardAt: r3(step * STEP), screenAt: m[0] });
  }
  return { plain, offset: r3(best.lag * STEP + ANSWERS), uncertainty: ANSWERS, moments: here.length, heard: heard.length, usual: Math.round(usual * here.length), examples: examples.sort((a, b) => a.screenAt - b.screenAt) };
}

export interface ClickSync {
  /** The start that stands clear of every other, or `likeliest`, the best one when none does. */
  match?: ClickMatch;
  likeliest?: ClickMatch;
  /** Seconds either way a start was looked for. */
  within: number;
  /** Moments of the still screen changing found so far. */
  moments: number;
  /** Seconds of the screen read, of those the minutes with the most keys and clicks can fall in, and whether that is all of them. The rest are read meanwhile: ask again. */
  readSeconds: number; ofSeconds: number; done: boolean;
  /** Why there is nothing to compare, where that is known. */
  reason?: string;
}

/**
 * Compare the keys and clicks one recording heard with the moments the other's still picture changed. Waits up to
 * `waitMs` for the screen to be read; reading carries on in the background and is kept.
 */
export async function clickSync(ctx: Ctx, heard: MediaAsset & { projectId: string }, screen: VideoMedia,
  opts: { waitMs?: number; signal?: AbortSignal } = {}): Promise<ClickSync> {
  const signal = opts.signal ?? ctx.projectSignal(heard.projectId), began = performance.now(), until = began + (opts.waitMs ?? 60_000);
  const none = (reason: string): ClickSync => ({ within: SEARCH, moments: 0, readSeconds: 0, ofSeconds: 0, done: true, reason });
  if (!heard.duration || !screen.duration) return none("A recording is still being prepared.");
  const file = await resolveMediaFileAsync(ctx.paths.media(heard.projectId), heard, signal);
  if (!file) return none("A recording's file is missing.");
  const transcript = linkedTranscript(ctx, heard.projectId, heard.id, heard.transcriptId);
  const audio = await recordingWav(ctx, heard.projectId, heard.id, file, signal, heardAudio(heard));
  const clicks = await heardClicks(audio, transcript?.segments.flatMap(s => s.words) ?? []).finally(audio.release);
  const wanted = screenMinutes(clickiest(clicks, screen.duration + SEARCH), screen.duration);
  if (!wanted.length) return none("No key or click is heard in the minutes the two could share.");
  const seconds = (windows: readonly number[]) => windows.reduce((sum, i) => sum + Math.min(screen.duration!, (i + 1) * WINDOW) - i * WINDOW, 0);
  const read = async (windows: readonly number[]) => (await Promise.all(windows.map(async index => {
    const result = await reading.read(ctx, screen, { from: index * WINDOW, to: Math.min(screen.duration!, (index + 1) * WINDOW) }, { waitMs: Math.max(0, until - performance.now()), signal });
    if (result.error) throw new Error(result.error);
    return result.ready;
  }))).flat();
  const first = await read(wanted.slice(0, FIRST_WINDOWS)), told = first.length === Math.min(FIRST_WINDOWS, wanted.length);
  const frames = first.reduce((sum, w) => sum + w.value.frames, 0), still = first.reduce((sum, w) => sum + w.value.still, 0);
  if (told && still < STILL_SHARE * frames) {
    return { within: SEARCH, moments: 0, readSeconds: r3(seconds(first.map(w => w.index))), ofSeconds: r3(seconds(wanted)), done: true, reason: "Its picture never holds still, as a screen's does." };
  }
  // Until they are all back it can still be a camera's picture, and reading the rest of one is minutes of work for nothing.
  const ready = [...first, ...told ? await read(wanted.slice(FIRST_WINDOWS)) : []].sort((a, b) => a.index - b.index);
  const done = ready.length === wanted.length;
  const moments = answers(ready.flatMap(w => w.value.moments));
  const found = done ? await matchClicks(moments, clicks, screen.duration) : undefined;
  if (done) ctx.log(`[media] click-sync id=${logId(heard.id)} screen=${logId(screen.id)} project=${logId(heard.projectId)} ${found ? `${found.heard} of ${found.moments} moments at ${found.offset} s${found.plain ? "" : ", not clear of the rest"}` : `no offset stands out of ${moments.length} moments`} in ${humanDuration(performance.now() - began)}`);
  return { ...(found && { [found.plain ? "match" : "likeliest"]: found }), within: SEARCH, moments: moments.length, readSeconds: r3(seconds(ready.map(w => w.index))), ofSeconds: r3(seconds(wanted)), done };
}
