import { engineIsAlive, type Ctx } from "../context.js";
import { onBattery } from "../devices/computerKind.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { clip, logId } from "../logText.js";
import { errorMessage } from "../util.js";
import { SHOW_EDGE_HEIGHT } from "@scarlet/shared";
import { computerCrowded } from "./computerLoad.js";
import { editorFirst } from "./editorFirst.js";
import { availableMemory, effectiveRenderLimits } from "./machine.js";
import { faceSamples } from "./faces.js";
import { lipSync } from "./lipSync.js";
import { pictureCuts } from "./pictureCuts.js";
import type { VideoMedia } from "./pictureReading.js";
import { previewCopyByTime } from "./previewPictures.js";
import { screenText } from "./screenText.js";
import { readEdgesAhead } from "./showArea.js";

/**
 * New footage read before a request asks, as its dialogue pages are (dialoguePrefetch.ts). Each reading is kept with
 * the project and is the one a request would have started, so what it says doesn't change. A first request finds it
 * there: it waits less, and what only uses a reading already made, or waits seconds for one (a save that ends an insert
 * on the recording's own cut), answers it as it would have answered the next. In four first cuts of 2026-12-10 to
 * 12-15, 49 to 285 s of the 152 to 386 s before a first version went on waiting for these readings, of footage that had
 * been in the library for 11 to 62 minutes.
 *
 * What was asked about: whether a camera's sound keeps time with its picture, and its faces; the text on a screen
 * recording, where its picture cuts and where its windows sit. A finished transcript tells the two apart by whether
 * anyone speaks in it. One reading at a time, behind everything asked for, and a request takes over what it needs. What
 * takes minutes also waits until the editor stops playing, nothing else is under way and the computer is plugged in.
 */

/** How long after its import footage counts as new. What is older has mostly been asked about already. */
const NEW_FOOTAGE_MS = 3 * 24 * 60 * 60 * 1000;
/**
 * Seconds of footage read in a project, its longest recordings first. A request reads the rest. The text of an hour of
 * a 4K screen takes a 28-core Mac 20 minutes, or 50 with one reader (screenText.ts), and an import can bring fifty
 * recordings.
 */
const MOST_FOOTAGE = 2 * 60 * 60;
/** Seconds of a long recording read before it looks whether something else has come up: a window of each. */
const STRETCH = 60;
/** A shorter silent clip is laid over the picture, and its text isn't asked for. */
const MIN_TEXT_SECONDS = 60;
/** A reading that took less was already kept. */
const WORTH_A_LINE_MS = 1000;
/** How soon it looks again while something holds what is left. On its battery a computer can stay for hours, and to ask is a program to start. */
const LOOK_AGAIN_MS = 15_000, LOOK_AGAIN_ON_BATTERY_MS = 5 * 60_000;
/** How long an answer to whether the computer runs on its battery stands. */
const POWER_STANDS_MS = 60_000;

/** `signal` stops the reading: the project's media work is paused, or the recording is being removed. */
type AheadOptions = { ahead: true; signal: AbortSignal };
const NO_COPY = "no copy";

const READERS = {
  "picture-cuts": fromCopy((ctx, media, opts) => pictureCuts(ctx, media, {}, opts)),
  "show-edges": fromCopy((ctx, media, { signal }) => readEdgesAhead(ctx, media, signal)),
  "lip-sync": (ctx: Ctx, media: VideoMedia, _range: { from: number; to: number }, opts: AheadOptions) => lipSync(ctx, media, {}, opts),
  "screen-text": (ctx: Ctx, media: VideoMedia, range: { from: number; to: number }, opts: AheadOptions) => screenText(ctx, media, range, opts),
  faces: (ctx: Ctx, media: VideoMedia, range: { from: number; to: number }, opts: AheadOptions) => faceSamples(ctx, media, range, opts),
};
type Kind = keyof typeof READERS;
/** Seconds of work, whatever else is under way. The others wait until nothing is. */
const QUICK: ReadonlySet<Kind> = new Set<Kind>(["picture-cuts", "show-edges"]);
const IN_STRETCHES: ReadonlySet<Kind> = new Set<Kind>(["screen-text", "faces"]);

/** The quick ones read the small preview copy. A 4K original would take minutes, so they wait for the copy. */
function fromCopy(read: (ctx: Ctx, media: VideoMedia, opts: AheadOptions) => Promise<unknown>) {
  return async (ctx: Ctx, media: VideoMedia, _range: unknown, opts: AheadOptions) =>
    await previewCopyByTime(ctx.paths.media(media.projectId), media, SHOW_EDGE_HEIGHT, opts.signal) ? read(ctx, media, opts) : NO_COPY;
}

interface Reading {
  kind: Kind;
  media: VideoMedia;
  /** Seconds of the recording it is through and is to read, and the milliseconds it has taken. */
  at: number; until: number; spent: number;
}

interface Ahead {
  /** What is left to read in each project, the one heard of last first. Undefined until it is looked up. */
  projects: Map<string, Reading[] | undefined>;
  /**
   * How far each reading of a recording's file has come, by `nameOf`: it is gone through once while the engine runs.
   * Infinity when it couldn't be read. A request that asks for it is told why.
   */
  progress: Map<string, Pick<Reading, "at" | "spent">>;
  /** Whether anyone speaks in a finished transcript, by its id. To find out takes reading all of it. */
  spoken: Map<string, boolean>;
  /** Recordings that are being deleted. */
  gone: Set<string>;
  /** The recording being read, what stops that, and when its file has been let go. */
  current?: { mediaId: string; stop: AbortController; done: Promise<unknown> };
  /** Whether the computer ran on its battery when it was asked last. */
  power?: { asked: number; battery: boolean };
  /** Whether it is reading, whether it has been told to look again since it last did, and when it will by itself. */
  reading: boolean; look: boolean; again?: NodeJS.Timeout;
}

const states = new WeakMap<Ctx, Ahead>();
/** Locate can give a recording another file, and the editor another audio track of it. */
const nameOf = (kind: Kind, media: VideoMedia) => [kind, media.id, media.hash ?? media.path, media.audioTrack].join("\0");

/** Whether anyone speaks in a transcript. Undefined until it is finished. */
function speaks(ctx: Ctx, transcriptId: string | undefined, { spoken }: Ahead): boolean | undefined {
  if (transcriptId && !spoken.has(transcriptId)) {
    const finished = ctx.db.prepare(`SELECT EXISTS (SELECT 1 FROM json_each(t.json, '$.segments') s WHERE json_array_length(s.value, '$.words') > 0) AS spoken
      FROM transcripts t WHERE t.id = ? AND json_extract(t.json, '$.aligning') IS NULL`).get(transcriptId) as { spoken: number } | undefined;
    if (finished) spoken.set(transcriptId, !!finished.spoken);
  }
  return transcriptId ? spoken.get(transcriptId) : undefined;
}

function readingsOf(ctx: Ctx, projectId: string, state: Ahead): Reading[] {
  const since = new Date(Date.now() - NEW_FOOTAGE_MS).toISOString();
  let left = MOST_FOOTAGE;
  const videos = ctx.repos.projects.listMedia(projectId).sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0)).flatMap(media => {
    if (media.kind !== "video" || media.status !== "ready" || !media.duration || !media.fps || media.addedAt! < since || state.gone.has(media.id)) return [];
    const spoken = speaks(ctx, media.transcriptId, state);
    // A clip from the web is laid over the picture, whatever is said in it.
    const role = media.source?.url ? "overlay" : media.hasAudio === false || spoken === false ? "screen" : spoken ? "camera" : undefined;
    if (!role) return [];
    const until = role === "overlay" ? media.duration : Math.min(media.duration, left);
    if (role !== "overlay") left -= until;
    return until > 0 ? [{ media: { ...media, projectId }, role, until }] : [];
  });
  const readings = (kind: Kind, wanted: (video: typeof videos[number]) => boolean): Reading[] =>
    videos.filter(wanted).map(({ media, until }) => ({ kind, media, at: 0, until, spent: 0, ...state.progress.get(nameOf(kind, media)) }));
  return [
    ...readings("picture-cuts", v => v.role === "screen" || v.role === "overlay"),
    ...readings("show-edges", v => v.role === "screen"),
    ...readings("lip-sync", v => v.role === "camera"),
    // Where the screen reader has no helper of its own, a dialogue scan would wait for each of its batches.
    ...audioWorker.screenApart ? readings("screen-text", v => v.role === "screen" && v.media.duration! >= MIN_TEXT_SECONDS) : [],
    ...readings("faces", v => v.role === "camera"),
  ];
}

/**
 * In how many milliseconds to look again whether there is time and power for the long readings. None when there is: no
 * request, transcript, preview copy or render is under way in any engine of this library, and the computer is plugged in.
 */
async function heldFor(ctx: Ctx, state: Ahead): Promise<number> {
  // A library can have tens of thousands of finished previews. The index has only those still to be made.
  const busy = ctx.db.indexed(`SELECT 1 WHERE EXISTS (SELECT 1 FROM tasks WHERE state IN ('claimed','running')) OR EXISTS
    (SELECT 1 FROM renders INDEXED BY renders_pending WHERE state IN ('queued','running') AND state = 'running')`, query => query.get());
  const copying = ctx.db.prepare("SELECT DISTINCT worker_pid FROM source_cache_requests WHERE worker_pid IS NOT NULL").all() as Array<{ worker_pid: number }>;
  const lowMemory = availableMemory() !== undefined && effectiveRenderLimits(ctx.settings()).lowMemory;
  if (busy || computerCrowded() || lowMemory || copying.some(({ worker_pid }) => engineIsAlive(ctx, worker_pid))) return LOOK_AGAIN_MS;
  const now = performance.now();
  if (!state.power || now - state.power.asked >= POWER_STANDS_MS) state.power = { asked: now, battery: await onBattery(ctx.shutdown) };
  return state.power.battery ? LOOK_AGAIN_ON_BATTERY_MS : 0;
}

/** The next thing to read, or in how many milliseconds to look again while something holds all that is left. */
async function nextReading(ctx: Ctx, state: Ahead): Promise<Reading | number | undefined> {
  const { projects } = state;
  // The editor's playback goes first. Where the processes of a reading can't be put behind it, not even a quick one begins.
  const playing = editorFirst.editorActive();
  const strained = computerCrowded() || (availableMemory() !== undefined && effectiveRenderLimits(ctx.settings()).lowMemory);
  const quickToo = (!playing || editorFirst.lowers) && !strained;
  let next: Reading | undefined;
  for (const [projectId, known] of [...projects]) {
    // A project that is paused, put away or gone is heard of again when it goes on.
    const project = ctx.repos.projects.header(projectId), going = project && !project.mediaPaused && !project.archived;
    const left = going ? (known ?? readingsOf(ctx, projectId, state)).filter(r => r.at < r.until && !state.gone.has(r.media.id)) : [];
    if (!left.length) { projects.delete(projectId); continue; }
    projects.set(projectId, left);
    const quick = quickToo && left.find(r => QUICK.has(r.kind));
    if (quick) return quick;
    next ??= left[0];
  }
  return next && (playing ? LOOK_AGAIN_MS : await heldFor(ctx, state) || next);
}

async function readNext(ctx: Ctx, state: Ahead, next: Reading): Promise<void> {
  const { kind, media, at, until } = next, name = nameOf(kind, media);
  next.at = IN_STRETCHES.has(kind) ? Math.min(until, at + STRETCH) : until;
  const current = ctx.repos.projects.getMedia(media.id);
  // Removed, being removed, or given another file, which is heard of once it is ready.
  if (!current || state.gone.has(media.id) || nameOf(kind, current) !== name) { next.at = until; return; }
  const what = `kind=${kind} media=${logId(media.id)} project=${logId(media.projectId)}`;
  const stop = new AbortController(), signal = AbortSignal.any([ctx.mediaSignal(media.projectId), stop.signal]), began = performance.now();
  const reading: Promise<unknown> = READERS[kind](ctx, media, { from: at, to: next.at }, { ahead: true, signal });
  const done = reading.catch(() => {});
  state.current = { mediaId: media.id, stop, done };
  // It has a file of the project open. Nobody asked, so it doesn't keep the project busy.
  void ctx.track(done, media.projectId, "unasked");
  let read: unknown, failed: string | undefined;
  try {
    read = await reading;
    if (read && typeof read === "object" && "error" in read && read.error) failed = String(read.error);
  } catch (error) { failed = errorMessage(error); }
  state.current = undefined;
  // It goes on from here once the project does, or once there is a copy to read.
  if (signal.aborted || read === NO_COPY) return;
  next.spent += performance.now() - began;
  if (failed) {
    next.at = Infinity;
    ctx.log(`[media] read_ahead_failed ${what} ${clip(failed)}`);
  }
  state.progress.set(name, { at: next.at, spent: next.spent });
  if (next.at >= until && next.spent >= WORTH_A_LINE_MS) ctx.log(`[media] read_ahead ${what} elapsed_ms=${Math.round(next.spent)}`);
}

async function readAhead(ctx: Ctx, state: Ahead): Promise<void> {
  state.look = true;
  if (state.reading) return;
  state.reading = true;
  try {
    while (state.look && !ctx.shutdown.aborted) {
      state.look = false;
      clearTimeout(state.again);
      const next = await nextReading(ctx, state);
      if (next === undefined || ctx.shutdown.aborted) continue;
      if (typeof next === "number") {
        // What holds it can end without a word: playback, a battery, the note that a copy already announced was being made.
        state.again = setTimeout(() => start(ctx, state), next).unref();
        continue;
      }
      state.look = true;
      await readNext(ctx, state, next);
    }
  } finally { state.reading = false; }
}

/** What it starts gives way to the editor's playback, like the rest of the work nobody waits for. */
function start(ctx: Ctx, state: Ahead) {
  void ctx.track(editorFirst.run(() => true, () => readAhead(ctx, state)).catch(error => ctx.log(`[media] reading ahead stopped: ${clip(errorMessage(error))}`)));
}

/** A project has new footage, or can be read again after a pause. Its recordings that haven't been are read, before those of others. */
export function readPicturesAhead(ctx: Ctx, projectId: string): void {
  const state = states.get(ctx);
  if (!state) return;
  state.projects.delete(projectId);
  state.projects = new Map([[projectId, undefined], ...state.projects]);
  start(ctx, state);
}

/** Reads no more of a recording that is about to be deleted. Settles once its file has been let go: Windows doesn't delete one that is open. */
export async function stopReadingAhead(ctx: Ctx, mediaId: string): Promise<void> {
  const state = states.get(ctx);
  if (!state) return;
  state.gone.add(mediaId);
  if (state.current?.mediaId !== mediaId) return;
  state.current.stop.abort();
  await state.current.done;
}

/** Read new footage ahead in this engine, if it was told to: the desktop's is. */
export function wirePicturesAhead(ctx: Ctx): void {
  if (!ctx.options.readPicturesAhead) return;
  const state: Ahead = { projects: new Map(), progress: new Map(), spoken: new Map(), gone: new Set(), reading: false, look: false };
  states.set(ctx, state);
  ctx.shutdown.addEventListener("abort", () => clearTimeout(state.again), { once: true });
  // Long readings waited for whatever has just finished.
  const goOn = () => { if (state.projects.size) start(ctx, state); };
  ctx.bus.on("render.finished", goOn);
  ctx.bus.on("ws", event => {
    if (event.type === "media.previewReady") readPicturesAhead(ctx, event.projectId);
    else if (event.type === "media.removed" && event.mediaId === state.current?.mediaId) state.current.stop.abort();
    else if (event.type === "task.updated" && event.task.state !== "claimed" && event.task.state !== "running") goOn();
  });
}
