/**
 * The text on screen in a recording, read once and kept beside its waveform. A recording is read a minute at a time,
 * one frame a second, and a frame is read only when the picture has changed since the last one read: a screen that
 * holds still costs one reading. Each line of text becomes a span from the first frame that shows it to the first
 * that doesn't. This is evidence for the model, never a decision.
 */
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { LocalWhisperModel } from "../transcribe/localModel.js";
import { SCREEN_TEXT_MODELS, type ScreenLine } from "../transcribe/screenTextModel.js";
import { computerCrowded } from "./computerLoad.js";
import { editorFirst } from "./editorFirst.js";
import { availableMemory } from "./machine.js";
import { pictureGrid, pictureReader, r3, readingFrameSize, readingIdentity, withFrames, type ReadingWindow, type VideoMedia } from "./pictureReading.js";

/** Bump when the reading changes: the models, the sampling or how lines become spans. Kept readings are read again. */
const SCREEN_TEXT_VERSION = 4;
/** The version before missed the end of some long lines typed on screen and nothing else, so what it read still answers. */
const OLDER_VERSION = 3;
/** Seconds of a recording read and kept together. */
const SCREEN_TEXT_CHUNK = 60;
/** Frames a second looked at. Text shown for less than a second can be missed. */
const SCREEN_TEXT_FPS = 1;
/** Frames handed to the reader in one go, so it holds about 60 MB of a recording that changes every second at once. */
const BATCH_FRAMES = 10;
/** A line the reader is less sure of than this is left out: on real screens, those were icons read as letters. */
export const MIN_CONFIDENCE = 0.7;

/** A line of text on screen: source seconds, its words, and its box as fractions of the frame (left, top, right, bottom). */
export interface ScreenTextSpan { start: number; end: number; text: string; box: [number, number, number, number]; confidence: number }

/** Whether the picture changed enough to read again: any cell by 6 grey levels, about a word typed in a 60-pixel cell. */
export function pictureChanged(before: Float32Array, after: Float32Array) {
  for (let i = 0; i < after.length; i++) if (Math.abs(after[i]! - before[i]!) > 6) return true;
  return false;
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The two rows of distances `alike` works in, kept: comparing the lines of a busy screen would leave thousands to clear away. */
const rows: [Uint8Array, Uint8Array] = [new Uint8Array(201), new Uint8Array(201)];

/** Whether two readings of up to 200 letters are the same but for a letter or two: at least 80% alike, one minus their edit distance over the longer one's length. */
function alike(a: string, b: string) {
  if (a === b) return true;
  const longer = Math.max(a.length, b.length), far = (distance: number) => 1 - distance / longer < 0.8;
  // The distance is never less than the difference in length, nor than the least in any row, so most pairs are told apart early.
  if (!a || !b || far(Math.abs(a.length - b.length))) return false;
  let [prev, next] = rows;
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const letter = a.charCodeAt(i - 1);
    let least = next[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const distance = Math.min(prev[j]! + 1, next[j - 1]! + 1, prev[j - 1]! + (letter === b.charCodeAt(j - 1) ? 0 : 1));
      next[j] = distance;
      if (distance < least) least = distance;
    }
    if (far(least)) return false;
    [prev, next] = [next, prev];
  }
  return !far(prev[b.length]!);
}

function boxOverlap(a: ScreenTextSpan["box"], b: ScreenTextSpan["box"]) {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]), h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const both = w * h, area = (r: ScreenTextSpan["box"]) => (r[2] - r[0]) * (r[3] - r[1]);
  return both / Math.min(area(a), area(b));
}

/**
 * Whether two readings are the same line on screen: in about the same place, with words that hold one another or
 * differ by a letter or two. The reader can read a line a little differently from frame to frame, and a frame can cut
 * a line's first word off; on a real recording that split one line into a span a second.
 */
export function sameLine(a: Pick<ScreenTextSpan, "text" | "box">, b: Pick<ScreenTextSpan, "text" | "box">) {
  if (boxOverlap(a.box, b.box) < 0.6) return false;
  const x = plain(a.text), y = plain(b.text);
  if (!x || !y) return false;
  const short = x.length <= y.length ? x : y, long = short === x ? y : x;
  return x === y || (short.length >= 4 && long.includes(short)) || alike(x.slice(0, 200), y.slice(0, 200));
}

/** Keep the fuller, surer reading of a line seen twice, and the box that holds both. */
function absorb(into: ScreenTextSpan, other: ScreenTextSpan) {
  if (plain(other.text).length > plain(into.text).length || (plain(other.text).length === plain(into.text).length && other.confidence > into.confidence)) into.text = other.text;
  into.confidence = Math.max(into.confidence, other.confidence);
  into.box = [Math.min(into.box[0], other.box[0]), Math.min(into.box[1], other.box[1]), Math.max(into.box[2], other.box[2]), Math.max(into.box[3], other.box[3])];
}

/**
 * Spans from the frames read in one window, in order. A line lasts from the first frame read that shows it to the next
 * frame read that doesn't, or to `end`. The same words in about the same place (within 2% of the frame) are one line.
 */
export function spansFromFrames(frames: ReadonlyArray<{ at: number; lines: readonly ScreenLine[] }>, end: number, width: number, height: number): ScreenTextSpan[] {
  const done: ScreenTextSpan[] = [];
  let open: ScreenTextSpan[] = [];
  for (const { at, lines } of frames) {
    const still: ScreenTextSpan[] = [];
    for (const line of lines) {
      if (line.confidence < MIN_CONFIDENCE || !/[\p{L}\p{N}]/u.test(line.text)) continue;
      const [x0, y0, x1, y1] = line.box;
      const span: ScreenTextSpan = { start: at, end, text: line.text, confidence: r3(line.confidence),
        box: [r3(x0 / width), r3(y0 / height), r3(x1 / width), r3(y1 / height)] };
      const index = open.findIndex(o => sameLine(o, span));
      if (index >= 0) {
        const kept = open.splice(index, 1)[0]!;
        absorb(kept, span);
        still.push(kept);
      } else if (!still.some(s => sameLine(s, span) && (absorb(s, span), true))) still.push(span);
    }
    for (const span of open) { span.end = at; done.push(span); }
    open = still;
  }
  for (const span of open) { span.end = end; done.push(span); }
  return done.sort((a, b) => a.start - b.start || a.box[1] - b.box[1] || a.box[0] - b.box[0]);
}

/** Spans of neighbouring windows, with a line that runs across the boundary made one. */
export function joinSpans(spans: readonly ScreenTextSpan[]): ScreenTextSpan[] {
  const out: ScreenTextSpan[] = [];
  // Which of `out` end in each millisecond: a span can only carry on one that ends where it starts. Held against every
  // span before it instead, the 24,000 spans of a 48-minute screen recording kept the engine from answering anything
  // else for 0.6 to 1.6 s each time they were asked for (2026-12-14).
  const ending = new Map<number, Set<number>>();
  const endsAt = (end: number) => Math.floor(end * 1000);
  const note = (index: number) => {
    const at = endsAt(out[index]!.end), there = ending.get(at);
    if (there) there.add(index);
    else ending.set(at, new Set([index]));
  };
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    // The first of them in `out`, whichever ended there last.
    let first = Infinity;
    for (let at = endsAt(span.start) - 1, i = 0; i < 3; at++, i++) {
      for (const index of ending.get(at) ?? []) {
        if (index < first && Math.abs(out[index]!.end - span.start) < 1e-6 && sameLine(out[index]!, span)) first = index;
      }
    }
    const before = out[first];
    if (before) {
      ending.get(endsAt(before.end))!.delete(first);
      before.end = span.end;
      absorb(before, span);
      note(first);
      continue;
    }
    out.push({ ...span, box: [...span.box] as ScreenTextSpan["box"] });
    note(out.length - 1);
  }
  return out.sort((a, b) => a.start - b.start || a.box[1] - b.box[1] || a.box[0] - b.box[0]);
}

/** Whether a line holds the words searched for, ignoring case, punctuation and spacing. */
export function screenTextMatches(text: string, query: string) {
  const q = plain(query);
  return !!q && plain(text).includes(q);
}

const models = new Map<string, LocalWhisperModel[]>();

function modelsFor(ctx: Ctx) {
  let list = models.get(ctx.paths.root);
  if (!list) models.set(ctx.paths.root, list = Object.values(SCREEN_TEXT_MODELS).map(m => new LocalWhisperModel(join(ctx.paths.root, "models"), m, ctx.log)));
  return list;
}

/** The reader's files, fetched when this computer hasn't got them yet: the line finder, the letter reader and its letters. */
export const screenTextModels = (ctx: Ctx, signal: AbortSignal) => Promise.all(modelsFor(ctx).map(m => m.get(signal))) as Promise<[string, string, string]>;

/** Whether the reader's files are all here, so that reading waits for no download. */
export const screenTextReady = async (ctx: Ctx) => (await Promise.all(modelsFor(ctx).map(m => m.status()))).every(s => s.state === "ready");

export function screenTextIdentity(media: MediaAsset, version = SCREEN_TEXT_VERSION) {
  return readingIdentity(version, media, Object.values(SCREEN_TEXT_MODELS).map(m => m.sha256), SCREEN_TEXT_FPS, SCREEN_TEXT_CHUNK);
}
const identity = screenTextIdentity;
const olderIdentity = (media: MediaAsset) => screenTextIdentity(media, OLDER_VERSION);

const GB = 1024 ** 3;
/**
 * How many batches of lines to read at once. A computer with cores and memory to spare reads two, about one and a half
 * times as fast as one, or four, two to three times as fast (M3 Ultra, 2026-12-16): the same words, for about a third
 * less work. Each takes eight threads and 0.4 GB, so a smaller computer, or one where the editor is playing or
 * scrubbing, reads one at a time. So does Windows, whose graphics card reads them.
 */
export function lineReaders({ cores = availableParallelism(), available = availableMemory() ?? 0, editorActive = editorFirst.editorActive(), crowded = computerCrowded(), system = process.platform as string } = {}): number {
  if (system === "win32" || editorActive || crowded) return 1;
  return cores >= 24 && available >= 16 * GB ? 4 : cores >= 16 && available >= 8 * GB ? 2 : 1;
}

/**
 * Read one window of a recording: decode it in one pass, a frame a second, and hand the frames that changed to the
 * reader ten at a time while the rest decode. Ten seconds to a decode took six seeks a window, and each seek decodes
 * up to the distance between keyframes again (withFrames).
 */
async function readWindow(ctx: Ctx, media: VideoMedia, file: string, { start, end, unasked, turn }: ReadingWindow, signal: AbortSignal): Promise<ScreenTextSpan[]> {
  const { width, height } = await readingFrameSize(media, file);
  const [finder, reader, letters] = await screenTextModels(ctx, signal);
  let last: Float32Array | undefined;
  const read = await withFrames(ctx, media, file, "screen-text", { start, end, fps: SCREEN_TEXT_FPS, width, height, signal, batch: BATCH_FRAMES, unasked, turn }, (_, rgb) => {
    const grid = pictureGrid(rgb, width, height);
    if (last && !pictureChanged(last, grid)) return false;
    last = grid;
    return true;
  }, async (frames, picked) => {
    const lines = await audioWorker.request<ScreenLine[][]>({ kind: "screenText", frames, width, height, finder, reader, letters,
      // Worked out as the batch is sent: a minute's batches wait in line together, and the editor can start playing meanwhile.
      get readers() { return lineReaders(); } }, { signal, unasked });
    return picked.map((at, i) => ({ at, lines: lines[i] ?? [] }));
  });
  return spansFromFrames(read.flat(), end, width, height);
}

const reading = pictureReader<ScreenTextSpan[]>({ name: "screen-text", window: SCREEN_TEXT_CHUNK, identity, olderIdentity, read: readWindow });

export interface ScreenTextResult {
  mediaId: string;
  from: number; to: number;
  spans: ScreenTextSpan[];
  /** Seconds of the range read so far, and whether the whole range has been. */
  readSeconds: number; done: boolean;
  /** Why reading stopped, when it did. */
  error?: string;
}

/**
 * The text on screen in a range of a recording, reading what hasn't been read yet. Waits up to `waitMs` for it, then
 * returns what is ready; reading carries on in the background.
 */
export async function screenText(ctx: Ctx, media: MediaAsset & { projectId: string }, range: { from?: number; to?: number },
  opts: { query?: string; waitMs?: number; signal?: AbortSignal; ahead?: boolean } = {}): Promise<ScreenTextResult> {
  const read = await reading.read(ctx, media, range, opts);
  const spans = joinSpans(read.ready.flatMap(w => w.value))
    .filter(s => s.end > read.from && s.start < read.to)
    .filter(s => !opts.query || screenTextMatches(s.text, opts.query));
  return { mediaId: media.id, from: read.from, to: read.to, spans, readSeconds: read.readSeconds, done: read.done, ...(read.error && { error: read.error }) };
}

/**
 * Read already-cached screen-text OCR spans visible at source second `t` without starting a new OCR pass.
 * Returns undefined if no cached reading covers `t`.
 */
export async function cachedScreenTextAt(
  ctx: Ctx,
  projectId: string,
  media: MediaAsset,
  t: number,
): Promise<ScreenTextSpan[] | undefined> {
  const file = join(ctx.paths.waveforms(projectId), `${media.id}.screen-text.json`);
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as { identity?: string; chunks?: Record<string, ScreenTextSpan[]> };
    if (!parsed || (parsed.identity !== identity(media) && parsed.identity !== olderIdentity(media)) || !parsed.chunks) return undefined;
    const idx = Math.max(0, Math.floor(t / SCREEN_TEXT_CHUNK));
    const chunk = parsed.chunks[String(idx)];
    if (!Array.isArray(chunk)) return undefined;
    return chunk.filter(s => s.start <= t + 0.5 && s.end >= t);
  } catch {
    return undefined;
  }
}
