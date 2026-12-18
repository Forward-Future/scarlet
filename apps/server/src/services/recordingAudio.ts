import { createHash, randomUUID } from "node:crypto";
import { realpath as walkedPath, type Stats } from "node:fs";
import { link, open, readdir, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { heardAudioKey, SOURCE_AUDIO_CLOCK, speechActivity, speechActivityOf, speechActivityStart, type HeardAudio } from "@scarlet/render";
import { sha256 } from "@scarlet/timeline";
import { clip, humanDuration, logId, throttledLog } from "../logText.js";
import { extractWav } from "../render/ffmpeg.js";
import { EMISSION_STORE_SUFFIXES, pcmWavHeader } from "../transcribe/wordAlign.js";
import { errorMessage, isCompleteUncompressedWav, readWavDataLayout } from "../util.js";
import { freeDiskBytes } from "./diskSpace.js";
import { CRITICAL_DISK_BYTES } from "./storage.js";

type Paths = { paths: { tmp: string; waveforms(projectId: string): string; proxies(projectId: string): string }; log?: (line: string) => void };

/** A recording in the library is saved under its media id: that id, for the log, and never its path. */
const fileId = (file: string) => logId(basename(file, extname(file)));
/** A recording that won't decode whole fails again on each read of it: logged once a minute for each engine's log. */
const throttles = new WeakMap<(line: string) => void, ReturnType<typeof throttledLog>>();
function throttled(log: (line: string) => void) {
  let throttle = throttles.get(log);
  if (!throttle) throttles.set(log, throttle = throttledLog(log));
  return throttle;
}

/** The recording as it is now and the audio heard from it: what a decode or a store of what was heard from it is named by. */
async function stamp(file: string, audio?: HeardAudio) {
  // Ingestion and inspection can reach the same recording through different spellings of the library path.
  const source = await realpath(file);
  const info = await stat(source);
  return [source, info.size, info.mtimeMs, info.ctimeMs, heardAudioKey(audio)] as const;
}

function emissionPath(ctx: Paths, projectId: string, identity: readonly unknown[]) {
  // English emissions keep their existing cache identity when support for another language is added.
  const emissionVersion = 3;
  const key = createHash("sha256").update(JSON.stringify([emissionVersion, identity])).digest("hex");
  return join(ctx.paths.waveforms(projectId), `emissions-${key.slice(0, 32)}.bin`);
}

/**
 * Where a recording's aligner emissions are kept (transcribe/emissions.ts): beside its waveform, named for the file
 * as it is now, so a replaced recording starts a new store. The transcript's alignment and every scan page of the
 * recording read and fill the same one.
 */
export async function emissionStore(ctx: Paths, projectId: string, file: string, audio?: HeardAudio) {
  return emissionPath(ctx, projectId, await stamp(file, audio));
}

/**
 * Every store a recording's emissions can be under: older engines wrote under the import path during transcription
 * and the resolved path during a scan, and a recording aligned in another language keeps that language's beside it.
 * On Windows their resolved path kept a folder's short name (`STUDIO~1`), which `realpath` spells out.
 */
export async function emissionStorePaths(ctx: Paths, projectId: string, file: string, imported: string, audio?: HeardAudio) {
  const [source, ...identity] = await stamp(file, audio);
  const walked = await promisify(walkedPath)(imported).catch(() => imported);
  return [...new Set([source, file, imported, walked])].map(path => emissionPath(ctx, projectId, [path, ...identity]))
    .flatMap(store => EMISSION_STORE_SUFFIXES.map(suffix => store + suffix));
}

/** How long a decode that isn't kept stays after its last reader, for the next scan page to find it. */
const KEEP_MS = 120_000;
const RATE = 16000;
/**
 * A decode is kept with the recording's playback copies when it takes at most this share of what the recording takes:
 * 115 MB an hour, under 1% of camera footage. The same disk budget, eviction and Clear cache apply to it. A 23 GB
 * recording takes 12 s of processor time and 5 to 20 s to decode, and while a decode went two minutes after its last
 * reader, ten recordings were decoded 58 times in five days, each time with a tool or the editor waiting (2026-12-14).
 */
const KEPT_SHARE = 1 / 4;
/** Raise it when what extractWav writes changes: a decode kept from before isn't read again. */
const DECODE_VERSION = 1;

/** A recording decoded to 16 kHz mono PCM. Times are seconds from its start. */
export interface RecordingAudio {
  wav: string;
  samples: number;
  /** Samples of [from, to), clipped to the recording. */
  pcm(from: number, to: number): Promise<Int16Array>;
  /** Write [from, to) as a WAV of its own, as extractWav would cut it from the source. */
  writeWindow(target: string, from: number, to: number): Promise<void>;
  /** Call when done with it. A decode that isn't kept goes two minutes after its last reader. */
  release(): void;
}

type Decode = { wav: string; samples: number; data: number; kept?: boolean };
type Stamp = Awaited<ReturnType<typeof stamp>>;
/**
 * Decodes that are running, being read, or waiting out KEEP_MS. `recording`: what every decode kept of it starts with.
 * `file`: where this one is kept, once it is (`kept`). `gone`: a newer one took its place or the recording left the
 * project, so it goes with its last reader, or isn't kept at all.
 */
type Held = { decoded: Promise<Decode>; recording: string; file: string; users: number; kept?: boolean; gone?: true; timer?: ReturnType<typeof setTimeout> };
const decodes = new Map<string, Held>();

/** Where the samples start in a 16 kHz mono 16-bit WAV, and how many there are. FFmpeg may write LIST chunks first. */
async function wavLayout(path: string) {
  const handle = await open(path, "r");
  try {
    const layout = await readWavDataLayout(handle);
    if (!layout) throw new Error("The recording's decoded audio has no samples.");
    return layout;
  } finally { await handle.close(); }
}

/** What every decode kept of a recording starts with, whichever file it was then and whichever track was heard. */
const keptDecodes = (ctx: Paths, projectId: string, mediaId: string) => join(ctx.paths.proxies(projectId), `decoded-${sha256(mediaId).slice(0, 32)}-`);

/** Where a recording's decode is kept: named for the recording, for the track heard (`track`), then for the file as it is now. */
function keptDecode(ctx: Paths, projectId: string, mediaId: string, [source, size, mtimeMs, ctimeMs, audio]: Stamp) {
  const track = `${keptDecodes(ctx, projectId, mediaId)}${sha256(JSON.stringify([audio])).slice(0, 8)}-`;
  return { track, wav: `${track}${sha256(JSON.stringify([DECODE_VERSION, SOURCE_AUDIO_CLOCK, RATE, source, size, mtimeMs, ctimeMs])).slice(0, 32)}.wav` };
}

/** The decode kept for the file as it is now. One a full disk or a power cut left short is decoded again. */
async function readKept(ctx: Paths, projectId: string, mediaId: string, identity: Stamp): Promise<Decode | undefined> {
  const { wav } = keptDecode(ctx, projectId, mediaId, identity);
  const handle = await open(wav, "r").catch(() => undefined);
  if (!handle) return;
  try {
    const layout = await isCompleteUncompressedWav(handle, RATE) && await readWavDataLayout(handle);
    if (!layout) return;
    // Its last use, which decides what goes first when the caches outgrow their room.
    const now = new Date();
    await utimes(wav, now, now).catch(() => { /* It is read all the same. */ });
    return { wav, ...layout, kept: true };
  } catch { /* It is decoded again. */ } finally { await handle.close(); }
}

/** Delete a kept decode. One that another program holds open stays for the next clean-up. */
const drop = (wav: string) => rm(wav, { force: true }).catch(() => { /* Held open. */ });

/** Delete the kept decodes that start with `path`, but for `current`. One being read goes with its last reader. */
async function dropKept(path: string, current?: string) {
  for (const name of await readdir(dirname(path)).catch(() => [])) {
    const file = join(dirname(path), name);
    if (!file.startsWith(path) || file === current) continue;
    const reading = [...decodes.values()].find(held => held.file === file);
    if (reading) reading.gone = true;
    else await drop(file);
  }
}

/**
 * Keep a finished decode for every later read of the recording. `move` puts the file in place: a rename, or a link for a
 * decode its owner is still reading. Without room for it, or once the recording has changed or left the project
 * (`gone`), it stays where it was made.
 */
async function keep(ctx: Paths, projectId: string, mediaId: string, source: string, audio: HeardAudio | undefined, identity: Stamp, wav: string, move: typeof rename, gone = () => false) {
  const kept = keptDecode(ctx, projectId, mediaId, identity);
  try {
    const { size } = await stat(wav);
    if (size > identity[1] * KEPT_SHARE) return;
    // With less room than this the caches are being cleared, this one with them.
    const free = await freeDiskBytes(dirname(kept.wav));
    if (free !== undefined && free < CRITICAL_DISK_BYTES) return;
    const handle = await open(wav, "r+");
    try {
      // A track with no sound in it decodes to nothing, which the next read wouldn't take for a whole decode.
      if (!await isCompleteUncompressedWav(handle, RATE)) return;
      // On the disk before it has its name: after a power cut, sound that never reached it would read as silence.
      await handle.sync();
    } finally { await handle.close(); }
    if (gone() || JSON.stringify(await stamp(source, audio)) !== JSON.stringify(identity)) return;
    await move(wav, kept.wav);
  } catch (error) {
    // A file system message names the library's path, so it is logged by its code.
    ctx.log?.(`[audio] ${fileId(source)}: its decode wasn't kept: ${(error as NodeJS.ErrnoException).code ?? clip(errorMessage(error))}`);
    return;
  }
  // This is where its readers find it now, whatever becomes of the older ones.
  await dropKept(kept.track, kept.wav);
  return kept.wav;
}

/**
 * Keep the decode a transcription made for itself, for the dialogue pass and the checks that read the recording next.
 * `before`: the recording as it was when the decode began. The transcription goes on reading `wav` and removes it.
 */
export async function keepDecode(ctx: Paths, projectId: string, mediaId: string, file: string, audio: HeardAudio | undefined, wav: string, before: Pick<Stats, "size" | "mtimeMs" | "ctimeMs">) {
  const identity = await stamp(file, audio).catch(() => undefined);
  if (!identity || identity[1] !== before.size || identity[2] !== before.mtimeMs || identity[3] !== before.ctimeMs) return;
  if (!await readKept(ctx, projectId, mediaId, identity)) await keep(ctx, projectId, mediaId, file, audio, identity, wav, link);
}

/** The decodes of a recording that left the project go with it, on every track: one still running or being read, with its last reader. */
export async function removeDecodes(ctx: Paths, projectId: string, mediaId: string) {
  const recording = keptDecodes(ctx, projectId, mediaId);
  for (const held of decodes.values()) if (held.recording === recording) held.gone = true;
  await dropKept(recording);
}

/**
 * The whole recording as 16 kHz mono PCM, decoded once for everything that reads it. Cutting each scan page's minute out
 * of the source instead took ffmpeg 0.5 to 0.9 s a page on an 8 GB recording, twice over (the page's audio, and its
 * speech detection), which was as long as the models then ran.
 */
export async function recordingWav(ctx: Paths, projectId: string, mediaId: string, file: string, signal: AbortSignal, audio?: HeardAudio): Promise<RecordingAudio> {
  const identity = await stamp(file, audio);
  const recording = keptDecodes(ctx, projectId, mediaId), key = JSON.stringify([ctx.paths.tmp, recording, identity]);
  let entry = decodes.get(key);
  if (!entry) {
    const wav = join(ctx.paths.tmp, `recording-${randomUUID()}.wav`);
    const log = ctx.log;
    // The decode outlives the request that started it, so that request's signal doesn't stop it for the others.
    const decode = async (): Promise<Decode> => {
      const began = performance.now();
      let cutShort = false;
      const layout = extractWav(file, wav, { audio, onCutShort: () => { cutShort = true; } }).then(() => wavLayout(wav));
      if (log) void layout.then(d => log(`[audio] ${fileId(file)} decoded whole for reading: ${humanDuration(d.samples / RATE * 1000)} of sound in ${humanDuration(performance.now() - began)}`),
        error => throttled(log)(`decode:${key}`, `[audio] ${fileId(file)} couldn't be decoded whole after ${humanDuration(performance.now() - began)}: ${clip(errorMessage(error))}`))
        .catch(() => { /* A log line never breaks what it describes. */ });
      const made = await layout;
      // Kept, one that a drive's hiccup cut short would leave the rest of the recording unheard for good.
      if (cutShort) log?.(`[audio] ${fileId(file)} couldn't be read to its end: its decode isn't kept`);
      const kept = cutShort ? undefined : await keep(ctx, projectId, mediaId, file, audio, identity, wav, rename, () => !!created.gone);
      return { ...made, wav: kept ?? wav, kept: !!kept };
    };
    const decoded = readKept(ctx, projectId, mediaId, identity).then(async kept => {
      const found = kept ?? await decode();
      created.kept = found.kept;
      return found;
    });
    const created: Held = entry = { decoded, recording, file: keptDecode(ctx, projectId, mediaId, identity).wav, users: 0 };
    decodes.set(key, created);
    // A file that can't be deleted (held open by another program) stays for the startup sweep: nothing to stop the engine over.
    decoded.catch(() => { if (decodes.get(key) === created) decodes.delete(key); return rm(wav, { force: true }).catch(() => {}); });
  }
  const held = entry;
  clearTimeout(held.timer);
  held.users++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (--held.users > 0) return;
    if (held.kept) {
      // The next reader looks for it again: clearing the caches may have taken it in between.
      decodes.delete(key);
      if (held.gone) void drop(held.file);
      return;
    }
    held.timer = setTimeout(() => {
      if (decodes.get(key) === held) decodes.delete(key);
      void held.decoded.then(({ wav }) => rm(wav, { force: true })).catch(() => {});
    }, KEEP_MS);
    held.timer.unref?.();
  };
  try {
    const decoded = await held.decoded;
    signal.throwIfAborted();
    return { ...pcmWindows(decoded), release };
  } catch (error) {
    release();
    throw error;
  }
}

/** Seekable samples and WAV windows in an already decoded recording. The caller owns the file. */
export async function decodedRecording(wav: string) {
  const decoded = { wav, ...await wavLayout(wav) };
  return { ...pcmWindows(decoded), isSilent: (signal?: AbortSignal) => isSilent(decoded, signal) };
}

/** Check the exact mono samples the recognizer gets. A short read or an unexpected WAV length
 * leaves recognition to the model. Most recordings need only the first block. */
async function isSilent({ wav, samples, data }: Decode, signal?: AbortSignal) {
  const handle = await open(wav, "r");
  try {
    const size = samples * 2;
    if (!size || (await handle.stat()).size !== data + size) return false;
    const zeros = Buffer.alloc(Math.min(size, 128 * 1024));
    const block = Buffer.allocUnsafe(zeros.length);
    for (let offset = 0; offset < size; offset += block.length) {
      signal?.throwIfAborted();
      const count = Math.min(block.length, size - offset);
      const { bytesRead } = await handle.read(block, 0, count, data + offset);
      if (bytesRead !== count || !block.subarray(0, count).equals(zeros.subarray(0, count))) return false;
    }
    return true;
  } finally { await handle.close(); }
}

function pcmWindows({ wav, samples, data }: Decode): Omit<RecordingAudio, "release"> {
  const bytes = async (from: number, to: number) => {
    const first = Math.min(samples, Math.max(0, Math.round(from * RATE))), last = Math.min(samples, Math.max(first, Math.round(to * RATE)));
    const out = Buffer.alloc((last - first) * 2);
    if (out.length) {
      const handle = await open(wav, "r");
      try { await handle.read(out, 0, out.length, data + first * 2); } finally { await handle.close(); }
    }
    return out;
  };
  return {
    wav, samples,
    async pcm(from, to) {
      const out = await bytes(from, to);
      return new Int16Array(out.buffer, out.byteOffset, out.length / 2);
    },
    async writeWindow(target, from, to) {
      const pcm = await bytes(from, to);
      await writeFile(target, Buffer.concat([pcmWavHeader(pcm.length), pcm]));
    },
  };
}

/**
 * Where the heard audio (the recording's chosen track, or its first) holds speech between `from` and `to` (up to a
 * minute), read from the recording's one decode rather than a decode of the window. A pass asks this of window after
 * overlapping window, 808 times on one pass, and each decoded its minute again from the source, two at a time: 7 s a
 * call on average. A recording that won't decode whole is read by the window.
 */
export async function recordingSpeechActivity(ctx: Paths, projectId: string, mediaId: string, file: string, from: number, to: number, signal: AbortSignal, audio?: HeardAudio) {
  const start = speechActivityStart(from);
  let recording: RecordingAudio | undefined;
  try {
    recording = await recordingWav(ctx, projectId, mediaId, file, signal, audio);
  } catch {
    signal.throwIfAborted();
    // The decode's failure is logged where it happened; this read goes on by the window.
    return speechActivity(file, from, to, signal, audio);
  }
  try {
    return await speechActivityOf(await recording.pcm(start, to), start, from, to);
  } finally { recording.release(); }
}
