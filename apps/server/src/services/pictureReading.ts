/**
 * A reading of a video's picture that is done a window at a time and kept beside its waveform: the text on screen
 * (screenText.ts) and the faces in frame (faces.ts). Once a video is asked about, all of it is read: the asked-for
 * windows first, then the rest in order, so a later question about the whole video answers at once. Windows nobody
 * asked for are held by a pause of the project's media work.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, open as openFile, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { NO_INDEX, hasSteadyRate, isUneven, logConversionOf, probeMedia, removeTemporary, resolveMediaFileAsync, screenFrameSize, screenFrames, standsStill, toneMapRevision } from "@scarlet/render";
import type { MediaAsset } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { atomicWriteFile, errorMessage, rememberLast, round3 } from "../util.js";
import { clip, throttledPerCtx } from "../logText.js";
import { editorFirst } from "./editorFirst.js";
import { pictureLane, readingDecoder } from "./pictureWork.js";
import { previewCopyByTime } from "./previewPictures.js";
import { fromSameRecording, namesItsPictures } from "./sameRecording.js";
import { wantSourceProxy } from "./sourcePreviews.js";

const copyFailures = throttledPerCtx();

export type VideoMedia = MediaAsset & { projectId: string };

export interface PictureReading<W> {
  /** Names the kept file (`<media id>.<name>.json`), the working frames (`<name>-<uuid>.rgb`) and log lines. */
  name: string;
  /** Seconds of video read and kept together. */
  window: number;
  /** What the kept reading depends on. A reading kept under another identity is read again. */
  identity(media: MediaAsset): string;
  /** The identity of the version before, when what it kept still answers. It is read again once, behind everything
   * else, so an update makes nobody wait for a recording that was already read. */
  olderIdentity?(media: MediaAsset): string;
  /** Read a fixed group on its original clock, selecting the windows of one priority. Split only readings whose
   * samples are independent at these boundaries, including older files saved one group at a time. */
  group?: {
    windows: number;
    previousIdentity(media: MediaAsset): string;
    slice(value: W, start: number, end: number): W;
  };
  /** Read only the windows asked for: a reading that answers from a few of them has no use for the rest. */
  askedOnly?: boolean;
  /**
   * Read one window (or group), `start`–`end` source seconds. `unasked` when no request asked for it: it is read behind
   * those that were, until one does (`Unasked`). `select` says which of a group's frames are wanted, none of them from
   * `until` on. `turn` is its place among the windows being read at once, for `withFrames`.
   */
  read(ctx: Ctx, media: VideoMedia, file: string, window: ReadingWindow & { index: number }, signal: AbortSignal): Promise<W>;
}

/** Whether nothing has asked yet for what is being read unasked. */
export type Unasked = () => boolean;

/** What a reading is given to read, and how it goes among the others. */
export interface ReadingWindow { start: number; end: number; unasked?: Unasked; select?: (at: number) => boolean; until?: number; turn?: ReadingTurn }

/** A window's place among those of its recording being read at once. */
export interface ReadingTurn {
  /** Whether one asked for before it still waits for its frames: this one is then only read where a slot stays free. */
  behind(): boolean;
  /** Its frames have all been decoded. */
  decoded(): void;
  /** Settled when the windows started before it have been read: their frames are handed on first. */
  earlier: Promise<unknown>;
}

/** A kept reading's identity: its version, the recording, and every setting the reading depends on, in order. */
export function readingIdentity(version: number, media: MediaAsset, ...dependsOn: unknown[]): string {
  // Older HLG analyses used different brightness. Never mix those windows with newly read frames.
  if (media.color?.hdr === "hlg") dependsOn.push("hlg", toneMapRevision("hlg"), media.color.sdrLook);
  // One of a file without an index had each window's pictures from the next key picture on, under the seconds before it.
  if (NO_INDEX.test(media.path)) dependsOn.push("key-picture");
  return createHash("sha256").update(JSON.stringify([version, media.hash ?? media.path, media.duration, ...dependsOn])).digest("hex");
}

/** The size a recording's frames are read at: its own size, from its record or else the file, fit to `maxSide`. */
export async function readingFrameSize(media: VideoMedia, file: string, maxSide?: number): Promise<{ width: number; height: number }> {
  const source = media.width && media.height ? { width: media.width, height: media.height } : await probeMedia(file);
  return screenFrameSize(source.width, source.height, maxSide);
}

export interface PictureReadResult<W> {
  from: number; to: number;
  /** The windows of the range read so far, in order. */
  ready: Array<{ index: number; start: number; end: number; value: W }>;
  /** Every window of the video read so far, in order. */
  all: Array<{ index: number; start: number; end: number; value: W }>;
  /** Seconds of the range read so far, and whether the whole range has been. */
  readSeconds: number; done: boolean;
  /** Why reading stopped, when it did. */
  error?: string;
}

interface Kept<W> {
  identity: string;
  chunks: Record<string, W>;
  /** Windows as the version before read them, still to be read again. */
  older?: number[];
  /** Read for what is on screen, in a recording that stands still. */
  onScreen?: true;
}

interface Recording<W> {
  kept?: Promise<Kept<W>>;
  /** Windows waiting to be read, in order. */
  queue: number[];
  /** Windows being read. */
  busy: Set<number>;
  /** The save under way, the next waiting for it. */
  saving?: Promise<void>;
  /** Tells the reading under way that windows were queued. */
  queued?: () => void;
  /** Ends what is read that no request has asked for, and settles once the file has been let go. */
  letGo?: () => Promise<unknown>;
  /** Windows a request asked for. The rest are read unasked, and a pause of the project's media work holds them. */
  asked: Set<number>;
  reading?: Promise<void>;
  /** Wakes those waiting for windows to be read. */
  waiters: Set<() => void>;
  error?: string;
}

/** Seconds or a fraction to the thousandth, as readings report them. */
export const r3 = round3;

/** Mean grey of each cell of a cols × rows grid over the frame, from every `step`th pixel each way. */
export function pictureGrid(rgb: Buffer, width: number, height: number, cols = 32, rows = 18, step = 2): Float32Array {
  const sums = new Float32Array(cols * rows), counts = new Uint32Array(cols * rows);
  const colOf = new Int32Array(width);
  for (let x = 0; x < width; x += step) colOf[x] = Math.min(cols - 1, Math.floor(x * cols / width));
  for (let y = 0; y < height; y += step) {
    const rowBase = Math.min(rows - 1, Math.floor(y * rows / height)) * cols;
    const rowPixel = y * width;
    for (let x = 0; x < width; x += step) {
      const p = (rowPixel + x) * 3, cell = rowBase + colOf[x]!;
      sums[cell] = sums[cell]! + (rgb[p]! * 3 + rgb[p + 1]! * 6 + rgb[p + 2]!) / 10;
      counts[cell] = counts[cell]! + 1;
    }
  }
  for (let i = 0; i < sums.length; i++) sums[i] = counts[i] ? sums[i]! / counts[i]! : 0;
  return sums;
}

/** Recordings whose reading state a reader keeps. */
const MAX_RECORDINGS = 32;

/** A reader for one kind of reading. `read` answers a range of a video, reading what hasn't been read yet. */
export function pictureReader<W>(spec: PictureReading<W>) {
  const recordings = new Map<string, Recording<W>>();
  const keptPath = (ctx: Ctx, media: VideoMedia) => join(ctx.paths.waveforms(media.projectId), `${media.id}.${spec.name}.json`);

  const bounds = (media: VideoMedia, index: number) =>
    ({ index, start: index * spec.window, end: Math.min(media.duration ?? 0, (index + 1) * spec.window) });

  function groupOf(media: VideoMedia, index: number) {
    const size = spec.group?.windows ?? 1;
    const first = Math.floor(index / size) * size;
    const count = Math.min(size, Math.ceil((media.duration ?? 0) / spec.window) - first);
    return Array.from({ length: count }, (_, i) => first + i);
  }

  function store(kept: Kept<W>, media: VideoMedia, indices: number[], value: W) {
    for (const i of indices) {
      const { start, end } = bounds(media, i);
      kept.chunks[i] = spec.group ? spec.group.slice(value, start, end) : value;
    }
    if (kept.older) kept.older = kept.older.filter(i => !indices.includes(i));
  }

  /** Whether this version has still to read a window. */
  const unread = (kept: Kept<W>, index: number) => !kept.chunks[index] || !!kept.older?.includes(index);

  async function loadKept(ctx: Ctx, media: VideoMedia, file: string): Promise<Kept<W>> {
    const id = spec.identity(media);
    // A window that begins while a recorded screen stands still used to be read from the next picture on, under the
    // seconds before it. What was kept of such a recording then is read again.
    const probe = hasSteadyRate(media) ? undefined : await probeMedia(file, { imported: media }).catch(() => undefined);
    const onScreen = isUneven(probe) && await standsStill(probe, { start: 0, end: media.duration ?? 0 }) || undefined;
    try {
      const kept = JSON.parse(await readFile(keptPath(ctx, media), "utf8")) as Kept<W>;
      if (kept.chunks && typeof kept.chunks === "object" && kept.onScreen === onScreen) {
        if (kept.identity === id) return kept;
        if (spec.olderIdentity && kept.identity === spec.olderIdentity(media)) return { identity: id, onScreen, chunks: kept.chunks, older: Object.keys(kept.chunks).map(Number) };
        if (spec.group && kept.identity === spec.group.previousIdentity(media)) {
          const split: Kept<W> = { identity: id, onScreen, chunks: {} };
          for (const [index, value] of Object.entries(kept.chunks)) {
            const first = Number(index) * spec.group.windows;
            store(split, media, groupOf(media, first), value);
          }
          return split;
        }
      }
    } catch { /* Not read yet, or from another reading. */ }
    // Read in another project already, whole or in part: its windows are this file's too.
    const elsewhere = namesItsPictures(media) ? await fromSameRecording(ctx, media, spec.name, async other => {
      const kept = JSON.parse(await readFile(keptPath(ctx, other), "utf8")) as Kept<W>;
      return kept.identity === id && kept.onScreen === onScreen && !kept.older?.length && kept.chunks && typeof kept.chunks === "object" &&
        Object.keys(kept.chunks).length ? kept.chunks : undefined;
    }) : undefined;
    const own: Kept<W> = { identity: id, onScreen, chunks: elsewhere ?? {} };
    if (elsewhere) {
      const path = keptPath(ctx, media);
      await atomicWriteFile(path, JSON.stringify(own), `${path}.${randomUUID()}.tmp`)
        .catch((error: unknown) => ctx.log(`[${spec.name}] ${media.id}: what another project read couldn’t be kept here: ${clip(errorMessage(error))}`));
    }
    return own;
  }

  /** Saves go one after another, each with all that is kept by then: an earlier one that landed last would leave the file without what was read after it. */
  function save(ctx: Ctx, media: VideoMedia, state: Recording<W>, kept: Kept<W>) {
    const path = keptPath(ctx, media);
    return state.saving = (state.saving ?? Promise.resolve()).catch(() => {})
      .then(() => atomicWriteFile(path, JSON.stringify(kept), `${path}.${randomUUID()}.tmp`));
  }

  function recordingFor(ctx: Ctx, media: VideoMedia, file: string) {
    const key = `${ctx.paths.root}\0${media.id}\0${spec.identity(media)}`;
    // What was read is kept on disk, so a recording let go is read back from there when it is asked for again. One
    // being read, or waited for, stays.
    const state = rememberLast<string, Recording<W>>(recordings, key, recordings.get(key) ?? { queue: [], busy: new Set(), asked: new Set(), waiters: new Set() }, MAX_RECORDINGS,
      other => !!other.reading || other.waiters.size > 0);
    state.kept ??= loadKept(ctx, media, file);
    return state;
  }

  /**
   * Read the windows queued for a recording, in order, saving each as it is read. Windows a request asked for are read
   * several at once, up to as many as the picture lane has slots: an agent asking for the text of a 48-minute 4K
   * recording waited 13 minutes for it, a 60 s window at a time (2026-12-14). The first holds a slot like any other
   * request, the others only what leaves one free (`ReadingTurn.behind`). What nobody asked for is read one window at
   * a time.
   */
  function readQueued(ctx: Ctx, media: VideoMedia, file: string, state: Recording<W>) {
    if (state.reading) return;
    const running = new Set<{ asked(): boolean; stop: AbortController; decoding: boolean; done: Promise<void> }>();
    state.reading = ctx.track((async () => {
      const kept = await state.kept!;
      const lane = pictureLane(ctx);
      state.letGo = () => {
        const unasked = [...running].filter(r => !r.asked());
        state.queue = state.queue.filter(i => state.asked.has(i));
        for (const r of unasked) r.stop.abort();
        return Promise.all(unasked.map(r => r.done));
      };
      const start = (group: number[], indices: number[], asked: boolean, going: AbortSignal) => {
        // One nobody asked for yields to the editor's playback, and to every request, until one asks for it.
        const unasked = asked ? undefined : () => !indices.some(i => state.asked.has(i));
        const before = [...running].filter(r => r.asked()), stop = new AbortController(), signal = AbortSignal.any([going, stop.signal]);
        const own = { asked: () => !unasked?.(), stop, decoding: true, done: Promise.resolve() };
        const turn: ReadingTurn = {
          behind: () => before.some(r => r.decoding),
          decoded() { own.decoding = false; lane.recheck(); },
          // Not for one still unasked: it goes last, and a request would wait behind everything else that was asked for.
          earlier: Promise.all(before.map(r => r.done)),
        };
        for (const i of indices) state.busy.add(i);
        running.add(own);
        own.done = (async () => {
          try {
            // Keep the original decode boundaries even for a short request. Seeking into a
            // gap in a recording can move every later sample. Only analyze the batches needed
            // now. Any gaps left for the background share a single pass through this group.
            const select = indices.length === group.length ? undefined
              : { select: (at: number) => indices.includes(Math.floor(at / spec.window)), until: bounds(media, indices.at(-1)!).end };
            const value = await editorFirst.run(unasked, () => spec.read(ctx, media, file, {
              ...bounds(media, group[0]!), end: bounds(media, group.at(-1)!).end, unasked, turn, ...select,
            }, signal));
            store(kept, media, indices, value);
            await save(ctx, media, state, kept);
          } catch (error) {
            // A pause stopped a window read unasked. It goes behind the rest, unless a request has asked for it since.
            if (signal.aborted) {
              state.queue = [...new Set([...indices.filter(i => state.asked.has(i)), ...state.queue, ...stop.signal.aborted ? [] : indices])];
              return;
            }
            state.error = error instanceof Error ? error.message : String(error);
            ctx.log(`[${spec.name}] ${media.id} at ${indices[0]! * spec.window} s: ${state.error}`);
            state.queue = [];
          } finally {
            for (const i of indices) state.busy.delete(i);
            running.delete(own);
            turn.decoded();
            for (const wake of state.waiters) wake();
          }
        })();
      };
      while (state.queue.length || running.size) {
        const index = state.queue[0], asked = index !== undefined && state.asked.has(index);
        if (index === undefined || (asked ? [...running].filter(r => r.asked()).length >= lane.slots : running.size)) {
          await Promise.race([...[...running].map(r => r.done), new Promise<void>(resolve => { state.queued = resolve; })]);
          continue;
        }
        const signal = asked ? ctx.projectSignal(media.projectId) : ctx.mediaSignal(media.projectId);
        if (signal.aborted) {
          // Paused or gone: what nobody asked for waits for the next request.
          if (!asked) { state.queue = state.queue.filter(i => state.asked.has(i)); continue; }
          break;
        }
        state.queue.shift();
        if (!unread(kept, index) || state.busy.has(index)) continue;
        const group = groupOf(media, index);
        start(group, group.filter(i => unread(kept, i) && !state.busy.has(i) && state.asked.has(i) === asked), asked, signal);
      }
      await Promise.all([...running].map(r => r.done));
    })(), media.projectId, "unasked").finally(() => {
      state.reading = undefined;
      // What a failure or a removal left unread is asked for again by whoever still wants it.
      state.queue = [];
      state.asked.clear();
      for (const wake of state.waiters) wake();
    });
  }

  /**
   * A range of a video, reading what hasn't been read yet. Waits up to `waitMs` for it, then returns what is ready;
   * reading carries on in the background. `ahead` reads it before anything has asked for it (pictureAhead.ts): the range
   * alone, behind what was asked for, for as long as that takes or until the project's media work is paused. Its `signal`
   * then ends the reading too, not only the wait.
   */
  async function read(ctx: Ctx, media: VideoMedia, range: { from?: number; to?: number },
    opts: { waitMs?: number; signal?: AbortSignal; wholeGroups?: boolean; ahead?: boolean } = {}): Promise<PictureReadResult<W>> {
    if (media.kind !== "video") throw new Error("Only a video has a picture to read.");
    const duration = media.duration;
    if (!duration) throw new Error("The recording is still being prepared. Ask again in a moment.");
    const file = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
    if (!file) throw new Error("The recording's file is missing.");
    const from = Math.max(0, range.from ?? 0), to = Math.min(duration, range.to ?? duration);
    if (!(to > from)) throw new Error(`Choose a range inside the recording's ${duration.toFixed(2)} s.`);
    const state = recordingFor(ctx, media, file);
    const kept = await state.kept!;
    const wanted: number[] = [];
    for (let i = Math.floor(from / spec.window); i * spec.window < to; i++) wanted.push(i);
    // Following a face needs the neighbors on both sides, even when only the last
    // frame of a batch was requested. Keep partial groups out of those answers.
    const complete = (i: number) => opts.wholeGroups ? groupOf(media, i).every(j => kept.chunks[j]) : !!kept.chunks[i];
    const requested = opts.wholeGroups ? [...new Set(wanted.flatMap(i => groupOf(media, i)))] : wanted;
    const missing = () => requested.filter(i => !kept.chunks[i]);
    const windows = Math.ceil(duration / spec.window);
    // Windows already queued keep their place behind the asked ones. What the version before read comes last, the
    // windows asked about first.
    const every = spec.askedOnly ? [] : [...Array.from({ length: windows }, (_, i) => i).filter(i => !kept.chunks[i]),
      ...[...wanted, ...(kept.older ?? [])].filter(i => kept.older?.includes(i))];
    const first = missing();
    // It can be told to stop while the recording is looked up: then it begins nothing.
    const stopped = () => !!opts.ahead && !!opts.signal?.aborted;
    if (!stopped() && (first.length || (!opts.ahead && every.length && !state.reading))) {
      if (!opts.ahead) for (const i of first) state.asked.add(i);
      state.queue = [...new Set(opts.ahead ? [...state.queue, ...first] : [...first, ...state.queue, ...every])].filter(i => !state.busy.has(i));
      state.error = undefined;
      state.queued?.();
      readQueued(ctx, media, file, state);
      // One being read unasked may still wait for its turn.
      if (!opts.ahead) pictureLane(ctx).recheck();
    }
    if (missing().length && !stopped()) {
      const waitMs = opts.waitMs ?? 30_000;
      // The project is at work only while somebody waits. The reading itself goes on, and while memory is low that can be
      // without end.
      await ctx.track(new Promise<void>(resolve => {
        const timer = opts.ahead ? undefined : setTimeout(done, waitMs);
        const check = () => { if (!missing().length || !state.reading) done(); };
        function done() { clearTimeout(timer); state.waiters.delete(check); opts.signal?.removeEventListener("abort", done); resolve(); }
        state.waiters.add(check);
        opts.signal?.addEventListener("abort", done, { once: true });
        check();
      }), media.projectId, opts.ahead ? "unasked" : "work");
    }
    if (stopped()) await state.letGo?.();
    const window = (i: number) => ({ ...bounds(media, i), value: kept.chunks[i]! });
    const ready = wanted.filter(complete);
    const readSeconds = ready.reduce((n, i) => n + Math.max(0, Math.min(to, (i + 1) * spec.window) - Math.max(from, i * spec.window)), 0);
    return { from, to, ready: ready.map(window),
      all: Array.from({ length: windows }, (_, i) => i).filter(complete).map(window),
      readSeconds: r3(readSeconds), done: ready.length === wanted.length,
      ...(state.error && ready.length < wanted.length && { error: state.error }) };
  }

  /** Synchronously read any already-cached chunks from disk for this media's current identity. */
  function cached(ctx: Ctx, media: VideoMedia): W[] | undefined {
    const id = spec.identity(media);
    try {
      const data = JSON.parse(readFileSync(keptPath(ctx, media), "utf8")) as Kept<W>;
      if (!data.chunks || typeof data.chunks !== "object" || data.identity !== id) return undefined;
      return Object.entries(data.chunks)
        .map(([k, value]) => [Number(k), value] as const)
        .filter(([k]) => Number.isFinite(k))
        .sort((a, b) => a[0] - b[0])
        .map(([, value]) => value);
    } catch {
      return undefined;
    }
  }

  /** How many recordings the reader keeps in memory. */
  const kept = () => recordings.size;

  return { read, cached, kept };
}

/**
 * Decode `start`–`end` of a video at `fps`, `width` by `height`, in one pass, write the frames `keep` accepts to working
 * files of up to `batch` frames, and hand each file with its frames' source seconds to `use` as soon as it is full, while
 * decoding goes on. Returns what `use` returned for each, in order. A long distance between keyframes makes each
 * separate seek decode up to that much again: 8 s on a 4K camera file.
 *
 * With `fromCopy`, the frames come from the recording's verified preview copy when it is at least as tall as they are:
 * a reading of small frames sees in it what it would in the original, and decodes it far sooner. On a machine with
 * five times as much work as cores, a minute of a 4K recording read for its edges took 93 s from the original and 5 s
 * from its 720p copy, and the whole 28-minute recording took 22 minutes inside a pass (2026-11-22). `unasked` reads
 * behind everything that was asked for, for as long as it holds. No frame from `until` on is wanted, and `turn` is the
 * window's place among those being read at once: its files wait for those of the windows before it, so what `use` sees
 * comes in the same order as one window at a time.
 *
 * With `onSecond`, every frame is read, and it hears the source second each one starts at (`screenFrames`). The seconds
 * `keep` and `use` get still count `fps` a second.
 */
export async function withFrames<T>(ctx: Ctx, media: VideoMedia, file: string, name: string,
  frames: { start: number; end: number; fps: number; width: number; height: number; signal: AbortSignal; batch?: number; fromCopy?: boolean; unasked?: Unasked; until?: number; turn?: ReadingTurn;
    onSecond?: (index: number, at: number) => void },
  keep: (at: number, rgb: Buffer) => boolean, use: (path: string, times: number[]) => Promise<T>): Promise<T[]> {
  const { start, end, fps, width, height, signal, batch = Infinity, until = Infinity, turn, onSecond } = frames;
  const lane = pictureLane(ctx);
  const place = { priority: () => frames.unasked?.() ? "background" as const : false, spare: turn?.behind };
  const copy = frames.fromCopy ? await lane.run(active => previewCopyByTime(ctx.paths.media(media.projectId), media, height, active),
    { signal, ...place }).catch((error: unknown) => {
    // Asked for with each reading of the recording, so a copy that can't be looked up is logged once a minute.
    if (!signal.aborted) copyFailures(ctx)(`${name}\0${media.id}`, `[${name}] ${media.id}: its preview copy couldn’t be looked up, the original is read: ${clip(errorMessage(error))}`);
    return undefined;
  }) : undefined;
  // Read from the original this time: the recording's copy is made next, so its later windows read that.
  if (frames.fromCopy && !copy && !signal.aborted) wantSourceProxy(ctx, media.id, name);
  const decoder = await readingDecoder(ctx.settings().render.hwaccel);
  await mkdir(ctx.paths.tmp, { recursive: true });
  const handed: Array<Promise<T>> = [];
  // Each file is closed once before handing it to `use`.
  let open: { path: string; handle: FileHandle; times: number[] } | undefined;
  const close = async () => {
    if (!open) return;
    const { path, handle, times } = open;
    open = undefined;
    await handle.close();
    const used = (times.length ? turn ? turn.earlier.then(() => use(path, times)) : use(path, times) : Promise.resolve(undefined as T)).finally(() => removeTemporary(path));
    // Settled below; a failure while frames are still decoding is not left unhandled meanwhile.
    used.catch(() => {});
    handed.push(used);
  };
  let delivered = 0;
  const enough = new AbortController();
  const onFrame = async (i: number, rgb: Buffer) => {
    // A pressure interruption restarts at the same decode boundary. Don't feed a detector or an open
    // batch the same frames twice. Seeking directly to the next time can shift samples after a gap.
    if (i < delivered) return;
    delivered = i + 1;
    const at = start + i / fps;
    // The decode is stopped once it has passed the last frame wanted. A shorter range could end in a gap in the picture.
    if (at >= until) return enough.abort();
    if (!keep(at, rgb)) return;
    if (!open) {
      const path = join(ctx.paths.tmp, `${name}-${randomUUID()}.rgb`);
      open = { path, handle: await openFile(path, "w"), times: [] };
    }
    open.times.push(at);
    for (let written = 0; written < rgb.length;) {
      const { bytesWritten } = await open.handle.write(rgb, written, rgb.length - written);
      written += bytesWritten;
    }
    if (open.times.length >= batch) await close();
  };
  const onFallback = (reason: string) => ctx.log(`[${name}] ${media.id}: ${reason}`);
  // The copy's clock runs `copy.start` seconds behind the source; a frame's second stays the source's. The copy is small
  // enough for the CPU, and an HDR original's is already tone-mapped.
  let useCopy = !!copy;
  try {
    await lane.run(async turned => {
      const signal = AbortSignal.any([turned, enough.signal]);
      if (copy && useCopy) {
        const copySecond = onSecond && ((i: number, at: number) => onSecond(i, at + copy.start));
        try { return await screenFrames(copy.file, { start: start - copy.start, end: end - copy.start }, { fps, width, height, signal, onFallback, onSecond: copySecond }, onFrame); }
        catch (error) {
          // Frames already handed over stay handed over: the original is read only when the copy gave none.
          signal.throwIfAborted();
          if (delivered) throw error;
          useCopy = false;
          onFallback(`its preview copy could not be read (${error instanceof Error ? error.message : String(error)}); read the original.`);
        }
      }
      return screenFrames(file, { start, end }, { fps, width, height, decoder, hdr: media.color?.hdr, sdrLook: media.color?.sdrLook, log: logConversionOf(media.color), signal, onFallback, onSecond }, onFrame);
    }, { signal, ...place }).catch((error: unknown) => { if (!enough.signal.aborted || signal.aborted) throw error; });
    turn?.decoded();
    await close();
    return await Promise.all(handed);
  } finally {
    if (open) {
      const leftover = open;
      open = undefined;
      await leftover.handle.close().catch(() => {});
      await removeTemporary(leftover.path);
    }
    await Promise.allSettled(handed);
  }
}
