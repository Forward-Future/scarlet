import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, open, rm, writeFile, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { renameWithRetry, renameWithRetrySync } from "@scarlet/render";

export function errorMessage(err: unknown): string {
  // A connection tried at several addresses fails with a reason for each and no words of its own.
  if (err instanceof AggregateError && !err.message && err.errors.length) return errorMessage(err.errors[0]);
  return err instanceof Error ? err.message : String(err);
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Return a getter holding one lazily created `Map` per owner object (e.g. an engine `Ctx`). */
export function mapPer<O extends object, K, V>(): (owner: O) => Map<K, V> {
  const maps = new WeakMap<O, Map<K, V>>();
  return owner => {
    let map = maps.get(owner);
    if (!map) maps.set(owner, map = new Map());
    return map;
  };
}

/**
 * Put `value` in a map kept to `limit` entries as the most recently used, letting go of the least recently used first.
 * An entry `busy` says is in use stays, even past the limit.
 */
export function rememberLast<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number,
  busy: (value: V) => boolean = () => false,
): V {
  map.delete(key);
  for (const [other, old] of map) {
    if (map.size < limit) break;
    if (!busy(old)) map.delete(other);
  }
  map.set(key, value);
  return value;
}

export interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Write `data` to `tempPath` (preserving caller's leftover-sweeper naming) and atomically rename into place. */
export async function atomicWriteFile(
  path: string,
  data: string | NodeJS.ArrayBufferView,
  tempPath: string,
  opts?: { mode?: number; flag?: string },
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(tempPath, data, opts);
    await renameWithRetry(tempPath, path);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

/** Synchronous sibling of `atomicWriteFile`. */
export function atomicWriteFileSync(
  path: string,
  data: string | NodeJS.ArrayBufferView,
  tempPath: string,
  opts?: { mode?: number; flag?: string; flush?: boolean },
): void {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(tempPath, data, opts);
    renameWithRetrySync(tempPath, path);
  } finally {
    rmSync(tempPath, { force: true });
  }
}

// FFmpeg may emit LIST and other chunks before the audio. Keep declared and available
// lengths separate so callers can distinguish a truncated file from a streaming WAV.
async function wavChunks(handle: FileHandle, requireHeader: boolean) {
  const head = Buffer.alloc(64 * 1024);
  const { bytesRead } = await handle.read(head, 0, head.length, 0);
  if (requireHeader && (bytesRead < 44 || head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE")) return;
  const size = (await handle.stat()).size;
  let format: Buffer | undefined;
  for (let at = 12; at + 8 <= bytesRead;) {
    const id = head.toString("latin1", at, at + 4);
    const bytes = head.readUInt32LE(at + 4);
    const start = at + 8;
    if (id === "fmt ") format = head.subarray(start, Math.min(start + bytes, bytesRead));
    if (id === "data") return { data: start, format, bytes, available: size - start };
    at = start + bytes + (bytes % 2);
  }
}

/** A complete PCM or IEEE float WAV can be imported as-is, preserving its channels and bit depth. */
export async function isCompleteUncompressedWav(handle: FileHandle, sampleRate: number): Promise<boolean> {
  const chunks = await wavChunks(handle, true);
  const format = chunks?.format;
  if (!chunks || !format || format.length < 16 || format.readUInt32LE(4) !== sampleRate) return false;
  let tag = format.readUInt16LE(0);
  if (tag === 0xfffe) {
    // WAVE_FORMAT_EXTENSIBLE stores the actual encoding in the subformat GUID.
    if (format.length < 40 || format.readUInt16LE(16) < 22 || format.toString("hex", 28, 40) !== "00001000800000aa00389b71") return false;
    tag = format.readUInt32LE(24);
  }
  const bits = format.readUInt16LE(14);
  const pcm = tag === 1 && [8, 16, 24, 32, 64].includes(bits);
  const float = tag === 3 && (bits === 32 || bits === 64);
  if (!pcm && !float) return false;
  const frameBytes = format.readUInt16LE(2) * bits / 8;
  const bytes = chunks.bytes === 0xffffffff ? chunks.available : chunks.bytes;
  return frameBytes > 0 && frameBytes === format.readUInt16LE(12) && bytes > 0 && bytes <= chunks.available && bytes % frameBytes === 0;
}

/** Locate 16-bit mono samples for transcription. With requireSampleRate, verify the exact PCM format too. */
export async function readWavDataLayout(
  handle: FileHandle,
  opts?: { requireSampleRate?: number },
): Promise<{ data: number; samples: number } | undefined> {
  const chunks = await wavChunks(handle, opts?.requireSampleRate !== undefined);
  if (!chunks) return;
  const { data, format, bytes, available } = chunks;
  if (opts?.requireSampleRate !== undefined && (
    !format || format.length < 16 || format.readUInt16LE(0) !== 1 || format.readUInt16LE(2) !== 1 ||
    format.readUInt32LE(4) !== opts.requireSampleRate || format.readUInt16LE(14) !== 16
  )) return;
  return { data, samples: Math.floor(Math.min(bytes, available) / 2) };
}

/** True when `path` is already a valid 16-bit mono PCM WAV at `sampleRate` (default 16 kHz) with a `data` chunk. */
export async function isPcmMonoWav(path: string, sampleRate = 16000): Promise<boolean> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r");
    return (await readWavDataLayout(handle, { requireSampleRate: sampleRate })) !== undefined;
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}
