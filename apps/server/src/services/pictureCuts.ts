/**
 * Where a recording's picture cuts: the moments much of it changes at once and holds still either side, as when a
 * screen recording switches to another window or loads another page. Read once and kept beside its waveform, as screen
 * motion is.
 *
 * A pass laid a 2.5 s stretch of a screen recording over the camera after looking at three frames of it that all showed
 * the same reply. The recording switched to another window and back between them, so the insert flashed through three
 * pictures in two seconds (2026-11-18). What a stretch of a recording shows between its frames is measured here; whether
 * a picture plays too briefly is the model's call.
 */
import { clipEnd, type MediaAsset, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { pictureReader, r3, readingIdentity, withFrames, type ReadingTurn, type VideoMedia } from "./pictureReading.js";

/** Bump when the reading changes: the sampling, the grid or what counts as a cut. Kept readings are read again. */
const CUTS_VERSION = 3;
/** Seconds of a recording read and kept together. */
const CUTS_WINDOW = 60;
/** Frames a second compared, at most: every frame of most recordings. */
const CUTS_FPS = 30;
/** The grid a frame is averaged on, columns by rows: each frame is read at this size. */
export const CUT_COLS = 64, CUT_ROWS = 36;
/** A cell whose mean grey moves this many levels between two frames changed, as in screen motion. */
const CHANGED = 8;
/** Frames either side of a change in which its cells must hold still for it to be a cut, not a scroll or a game. */
const HOLD = 3;
/** The fewest cells, as a share of the frame, that a cut changes: fewer is a pointer, a cursor or a blinking dot. */
const LEAST = 0.01;
/** Minimum mean cell grey jump, changed-cell share, and spike factor above surrounding motion for a hard whole-scene cut. */
const SCENE_MAD = 8.5;
const SCENE_SHARE = 0.25;
const SCENE_RATIO = 3;
const SCENE_MARGIN = 4.5;

/** A cut in a recording's picture. */
export interface PictureCut {
  /** Source seconds of the first frame of the new picture, rounded to milliseconds. */
  at: number;
  /** Exact source seconds of the first frame of the new picture (microsecond precision) so trims never round across the cut frame. */
  exactAt?: number;
  /** The share of the frame's cells that changed at once. */
  share: number;
  /** Which cells changed, CUT_COLS by CUT_ROWS row by row, one bit each, in base64. */
  cells: string;
}

/**
 * Whether frame `k` is a hard whole-scene cut even in moving footage or within `HOLD` frames of a clip edge.
 * Compares the frame's mean grey delta against the 2nd-largest neighboring delta so continuous motion and choppy
 * periodic scrolling stay quiet while a single-frame flash (`A -> B -> A`) still fires on both edges.
 */
function isSceneSpike(k: number, mad: Float64Array, changedCount: Uint32Array, cells: number): boolean {
  const m = mad[k]!;
  if (m < SCENE_MAD || changedCount[k]! < SCENE_SHARE * cells) return false;
  // Inspect a symmetric window of 2 * HOLD neighbors, shifting inward near clip edges so
  // periodic motion (like every-other-frame scrolling) still fills both top slots.
  const maxIdx = mad.length - 1;
  const lo = Math.max(1, Math.min(k - HOLD, maxIdx - 2 * HOLD));
  const hi = Math.min(maxIdx, Math.max(k + HOLD, 1 + 2 * HOLD));
  let top1 = 0, top2 = 0, seen = 0;
  for (let j = lo; j <= hi; j++) {
    if (j === k) continue;
    const v = mad[j]!;
    seen++;
    if (v >= top1) { top2 = top1; top1 = v; }
    else if (v > top2) top2 = v;
  }
  const baseline = seen >= 2 ? top2 : top1;
  return m >= SCENE_RATIO * baseline + SCENE_MARGIN;
}

/** Share of `changed` cells that were already marked in `prevBits`: low for a 2-frame partial redraw, high for a 1-frame flash back. */
function overlapShare(changed: Uint8Array, prevBits: Uint8Array, count: number): number {
  if (!count) return 0;
  let overlap = 0;
  for (let i = 0; i < changed.length; i++) {
    if (changed[i] && ((prevBits[i >> 3]! >> (i & 7)) & 1)) overlap++;
  }
  return overlap / count;
}

function collectFrameCut(
  k: number,
  greysLen: number,
  cells: number,
  changed: readonly Uint8Array[],
  mad: Float64Array,
  changedCount: Uint32Array,
  found: Array<{ k: number; bits: Uint8Array; count: number }>,
) {
  const spike = isSceneSpike(k, mad, changedCount, cells);
  const interior = k >= HOLD + 1 && k + 1 + HOLD < greysLen;
  if (!spike && !interior) return;
  // A picture drawn over two frames (disjoint cells in each) is one cut at the first;
  // a 1-frame flash (`A -> B -> A`) flips the same cells back and stays two separate cuts.
  const prev = found.at(-1);
  const canMerge = prev?.k === k - 1 && prev.count >= LEAST * cells &&
    overlapShare(changed[k]!, prev.bits, changedCount[k]!) < 0.25;
  const into = canMerge ? prev! : { k, bits: new Uint8Array(Math.ceil(cells / 8)), count: 0 };
  const row = changed[k]!;
  for (let i = 0; i < cells; i++) {
    if (!row[i] || ((into.bits[i >> 3]! >> (i & 7)) & 1)) continue;
    if (!spike) {
      let still = true;
      for (let d = 1; d <= HOLD && still; d++) if (changed[k - d]![i] || changed[k + 1 + d]![i]) still = false;
      if (!still) continue;
    }
    into.bits[i >> 3]! |= 1 << (i & 7);
    into.count++;
  }
  if (!canMerge && into.count) found.push(into);
}

const YIELD_EVERY_FRAMES = 60;
const yieldEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * The cuts in a run of frames' cell greys, frame `i` at `times[i]`. Finds both still-bordered UI switches
 * (holding still for `HOLD` frames either side) and hard whole-scene cuts in moving footage or near clip edges
 * (where the frame-to-frame jump spikes sharply above neighboring motion). Yield periodically so a long
 * window of frames cannot stall the engine.
 */
export async function cutsIn(
  greys: readonly Float32Array[],
  times: readonly number[],
  cols = CUT_COLS,
  rows = CUT_ROWS,
  signal?: AbortSignal,
): Promise<PictureCut[]> {
  const cells = cols * rows;
  const changed: Uint8Array[] = new Array(greys.length);
  const mad = new Float64Array(greys.length);
  const changedCount = new Uint32Array(greys.length);
  for (let k = 0; k < greys.length; k++) {
    const out = new Uint8Array(cells);
    if (k > 0) {
      const g = greys[k]!, prev = greys[k - 1]!;
      let sum = 0, count = 0;
      for (let i = 0; i < cells; i++) {
        const d = Math.abs(g[i]! - prev[i]!);
        sum += d;
        if (d > CHANGED) { out[i] = 1; count++; }
      }
      mad[k] = sum / cells;
      changedCount[k] = count;
    }
    changed[k] = out;
    if ((k + 1) % YIELD_EVERY_FRAMES === 0) {
      signal?.throwIfAborted();
      await yieldEventLoop();
    }
  }
  const found: Array<{ k: number; bits: Uint8Array; count: number }> = [];
  for (let k = 1; k < greys.length; k++) {
    collectFrameCut(k, greys.length, cells, changed, mad, changedCount, found);
    if ((k + 1) % YIELD_EVERY_FRAMES === 0) {
      signal?.throwIfAborted();
      await yieldEventLoop();
    }
  }
  return found.filter(f => f.count >= LEAST * cells)
    .map(f => {
      const exactAt = Math.floor(times[f.k]! * 1e6 + 1e-6) / 1e6;
      return { at: r3(times[f.k]!), exactAt, share: r3(f.count / cells), cells: Buffer.from(f.bits).toString("base64") };
    });
}

function identity(media: MediaAsset) {
  return readingIdentity(CUTS_VERSION, media, CUTS_FPS, CUT_COLS, CUT_ROWS, CHANGED, HOLD, LEAST, CUTS_WINDOW, SCENE_MAD, SCENE_SHARE, SCENE_RATIO, SCENE_MARGIN);
}

/**
 * A window's frames in turns, `fps` a second up to `to`: the frame each turn shows last, and the second its picture came
 * at. A turn that brings several frames gives the first of them that changed at least half as much as any other did.
 */
function inTurns(greys: readonly Float32Array[], seconds: readonly number[], steps: readonly number[], fps: number, to: number) {
  const shown: Float32Array[] = [], times: number[] = [];
  let next = 0;
  for (let turn = 0; greys.length && seconds[0]! + turn / fps < to; turn++) {
    // Past half way, where every other frame of a 60 fps recording would land now in this turn, now in the next.
    const end = seconds[0]! + (turn + 0.55) / fps;
    let came = next;
    while (next < greys.length && seconds[next]! < end) next++;
    const most = Math.max(...steps.slice(came, next));
    while (came < next - 1 && steps[came]! < most / 2) came++;
    shown.push(greys[next - 1]!);
    times.push(seconds[Math.min(came, next - 1)]!);
  }
  return { shown, times };
}

/** Compare a window's frames one after another, with a few frames' margin either side, and keep its cuts. */
async function readWindow(ctx: Ctx, media: VideoMedia, file: string, { start, end, unasked, turn }: { start: number; end: number; unasked?: boolean; turn?: ReadingTurn }, signal: AbortSignal): Promise<PictureCut[]> {
  const fps = Math.min(CUTS_FPS, media.fps ?? CUTS_FPS);
  const margin = (HOLD + 2) / fps;
  const from = Math.max(0, start - margin), to = Math.min(media.duration ?? end, end + margin);
  // Each frame's cells, how far they moved from the frame before, and the second it starts at. A cut is put on that
  // second: a turn's own can be two frames before the new picture, and an insert that starts there flashes the old one.
  const greys: Float32Array[] = [], steps: number[] = [], seconds: number[] = [];
  const onSecond = (i: number, at: number) => { seconds[i] = at; };
  await withFrames(ctx, media, file, "picture-cuts", { start: from, end: to, fps, width: CUT_COLS, height: CUT_ROWS, signal, fromCopy: true, background: unasked, turn, onSecond }, (_, rgb) => {
    const grey = new Float32Array(CUT_COLS * CUT_ROWS), before = greys.at(-1);
    let step = 0;
    for (let i = 0; i < grey.length; i++) {
      grey[i] = (rgb[i * 3]! * 3 + rgb[i * 3 + 1]! * 6 + rgb[i * 3 + 2]!) / 10;
      if (before) step += Math.abs(grey[i]! - before[i]!);
    }
    greys.push(grey);
    steps.push(step);
    return false;
  }, async () => undefined);
  const { shown, times } = inTurns(greys, seconds, steps, fps, to);
  return (await cutsIn(shown, times, CUT_COLS, CUT_ROWS, signal)).filter(c => c.at >= start && c.at < end);
}

const reading = pictureReader<PictureCut[]>({ name: "picture-cuts", window: CUTS_WINDOW, identity, read: readWindow });

export interface PictureCutsResult {
  mediaId: string;
  from: number; to: number;
  /** The cuts in the range, in order. */
  cuts: PictureCut[];
  /** Seconds of the range read so far, and whether the whole range has been. */
  readSeconds: number; done: boolean;
  /** Why reading stopped, when it did. */
  error?: string;
}

/**
 * Where the picture cuts in a range of a recording, reading what hasn't been read yet. Waits up to `waitMs` for it, then
 * returns what is ready; reading carries on in the background.
 */
export async function pictureCuts(ctx: Ctx, media: MediaAsset & { projectId: string }, range: { from?: number; to?: number },
  opts: { waitMs?: number; signal?: AbortSignal } = {}): Promise<PictureCutsResult> {
  const read = await reading.read(ctx, media, range, opts);
  const cuts = read.ready.flatMap(w => w.value).filter(c => c.at >= read.from && c.at < read.to);
  return { mediaId: media.id, from: read.from, to: read.to, cuts, readSeconds: read.readSeconds, done: read.done, ...(read.error && { error: read.error }) };
}

/**
 * Where a recording's picture has been read for cuts, as merged stretches of source seconds, and the cuts there that
 * change at least `share` of the picture at once. Starts reading what hasn't been read and waits up to `waitMs` for it.
 */
export async function pictureChanges(ctx: Ctx, media: MediaAsset & { projectId: string }, share: number, waitMs: number): Promise<{ read: Array<[number, number]>; at: number[] }> {
  const result = await reading.read(ctx, media, {}, { waitMs });
  const read: Array<[number, number]> = [];
  for (const w of result.ready) {
    const last = read.at(-1);
    if (last && Math.abs(last[1] - w.start) < 1e-6) last[1] = w.end;
    else read.push([w.start, w.end]);
  }
  return { read, at: result.ready.flatMap(w => w.value).filter(c => c.share >= share).map(c => c.at).sort((a, b) => a - b) };
}

/** Synchronously read any cached picture cuts on disk for `media` matching the current detector identity. */
export function cachedPictureCuts(ctx: Ctx, media: VideoMedia): PictureCut[] | undefined {
  const chunks = reading.cached(ctx, media);
  if (!chunks) return undefined;
  return chunks.flat().sort((a, b) => (a.exactAt ?? a.at) - (b.exactAt ?? b.at));
}

/** Video clips on `timeline` (other than non-web spoken primary camera on the bottom track) and their played source ranges. */
export function timelineCutCandidates(
  project: Project,
  timeline: Timeline,
  scope?: ReadonlyArray<{ start: number; end: number }>,
): Array<{ media: VideoMedia; from: number; to: number }> {
  const mediaById = new Map(project.media.map(m => [m.id, m]));
  const visibleVideo = timeline.tracks.filter(t => t.kind === "video" && !t.hidden);
  const primaryCamera = new Set(
    (visibleVideo[0]?.clips ?? [])
      .filter((c): c is MediaClip => {
        if (c.kind !== "media" || c.enabled === false) return false;
        const asset = mediaById.get(c.mediaId);
        return !!asset && asset.kind === "video" && asset.hasAudio !== false && !asset.source?.url;
      })
      .map(c => c.mediaId),
  );
  const spans = new Map<string, { from: number; to: number }>();
  for (const track of visibleVideo) {
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false) continue;
      if (primaryCamera.has(clip.mediaId)) continue;
      const asset = mediaById.get(clip.mediaId);
      if (!asset || asset.kind !== "video" || !asset.duration) continue;
      const cStart = clip.timelineIn, cEnd = clipEnd(clip);
      if (scope?.length && !scope.some(r => r.start < cEnd && cStart < r.end)) continue;
      const from = Math.max(0, clip.sourceIn - 1);
      const to = Math.min(asset.duration, clip.sourceOut + 1);
      const prev = spans.get(asset.id);
      spans.set(asset.id, prev ? { from: Math.min(prev.from, from), to: Math.max(prev.to, to) } : { from, to });
    }
  }
  return [...spans].flatMap(([id, range]) => {
    const asset = mediaById.get(id);
    return asset ? [{ media: { ...asset, projectId: project.id }, ...range }] : [];
  });
}

/** Start (and optionally wait up to `waitMs` for) picture-cut detection on non-camera video clips in `timeline`. */
export async function warmTimelinePictureCuts(
  ctx: Ctx,
  project: Project,
  timeline: Timeline,
  opts: { waitMs?: number; scope?: ReadonlyArray<{ start: number; end: number }>; signal?: AbortSignal } = {},
): Promise<void> {
  const candidates = timelineCutCandidates(project, timeline, opts.scope);
  if (!candidates.length) return;
  await Promise.all(candidates.map(({ media, from, to }) =>
    pictureCuts(ctx, media, { from, to }, { waitMs: opts.waitMs ?? 0, signal: opts.signal }).catch(() => undefined)));
}
