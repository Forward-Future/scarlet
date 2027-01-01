import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { open, readFile, stat, type FileHandle } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { LOCAL_MEDIA_INPUT, resolveFfprobe, runCapture } from "./exec.js";
import { removeTemporary, renameWithRetry } from "./heldFile.js";

/** About two minutes, which is held in memory. Also how many sections of a longer movie are read before other work gets its turn. */
const MAX_SECTIONS = 32;
/** What a short preview may hold in memory at once. A section of a 540p preview is under a megabyte. */
const MAX_BYTES = 64 * 1024 * 1024;
/** What is read of a long movie at a time, while the piece before it is written. */
const PIECE = 8 * 1024 * 1024;
/** Sound comes at least this often in a long movie. A second of large pictures can be more than a player reads ahead. */
const PICTURES = 1024 * 1024;

class UnsupportedMovie extends Error {}
export function check(ok: unknown): asserts ok {
  if (!ok) throw new UnsupportedMovie("Not a movie that can be joined without FFmpeg.");
}

/** The boxes inside `data`, headers included. Each may appear once. */
function boxes(data: Buffer) {
  const found = new Map<string, Buffer>();
  for (let at = 0; at < data.length;) {
    check(at + 8 <= data.length);
    const size = data.readUInt32BE(at), type = data.toString("latin1", at + 4, at + 8);
    check(size >= 8 && at + size <= data.length);
    if (type !== "free") {
      check(!found.has(type));
      found.set(type, data.subarray(at, at + size));
    }
    at += size;
  }
  return (type: string, minSize = 8) => {
    const box = found.get(type);
    check(box && box.length >= minSize);
    return box;
  };
}

type Boxes = ReturnType<typeof boxes>;
const inside = (box: Buffer) => boxes(box.subarray(8));
export const has = (parent: Boxes, type: string) => {
  try { return parent(type); } catch { return undefined; }
};

/** The rows of a table of 32-bit numbers, after its count. */
function rows(table: Buffer, width: number) {
  const count = table.readUInt32BE(12);
  check(table.readUInt32BE(8) === 0 && table.length === 16 + count * width * 4);
  return Array.from({ length: count }, (_, i) => Array.from({ length: width }, (_, j) => table.readUInt32BE(16 + (i * width + j) * 4)));
}

/** Decode times and composition offsets, one for each packet. */
function perPacket(table: Buffer, count: number) {
  const values = new Uint32Array(count);
  let at = 0;
  for (const [packets, value] of rows(table, 2)) {
    check(at + packets! <= count);
    values.fill(value!, at, at += packets!);
  }
  check(at === count);
  return values;
}

/** Only the boxes of a movie that say what is in it, one after the other, and how long the whole file is. */
async function readIndex(path: string) {
  const file = await open(path);
  try {
    const stamp = await file.stat(), { size } = stamp, head = Buffer.alloc(16), kept: Buffer[] = [];
    for (let at = 0; at < size;) {
      check((await file.read(head, 0, 16, at)).bytesRead >= 8);
      const type = head.toString("latin1", 4, 8), short = head.readUInt32BE(0), length = short === 1 ? Number(head.readBigUInt64BE(8)) : short;
      check(length >= 8 && at + length <= size);
      if (type === "ftyp" || type === "moov") {
        check(length <= MAX_BYTES);
        const box = Buffer.allocUnsafe(length);
        check((await file.read(box, 0, length, at)).bytesRead === length);
        kept.push(box);
      }
      at += length;
    }
    return { data: Buffer.concat(kept), size, stamp };
  } finally {
    await file.close();
  }
}

/** One movie of a single track whose packets lie one after another, as FFmpeg writes a file with nothing to interleave. */
export async function readMovie(file: string, large = false) {
  const { data, size, stamp } = large ? await readIndex(file) : await readFile(file).then(data => ({ data, size: data.length, stamp: undefined }));
  const movie = boxes(data), moov = inside(movie("moov")), trak = inside(moov("trak"));
  const mdia = inside(trak("mdia")), minf = inside(mdia("minf")), stbl = inside(minf("stbl"));
  const mvhd = moov("mvhd", 108), tkhd = trak("tkhd", 92), mdhd = mdia("mdhd", 32), edit = inside(trak("edts"))("elst", 28);
  // Version 0 of each, and one edit: a take that starts with its first picture or after the encoder's priming.
  check([mvhd, tkhd, mdhd, edit].every(box => box[8] === 0) && edit.readUInt32BE(12) === 1 && edit.readUInt32BE(24) === 0x10000);
  const stsz = stbl("stsz", 20), fixed = stsz.readUInt32BE(12), count = stsz.readUInt32BE(16);
  check(count > 0 && stsz.length === 20 + (fixed ? 0 : count * 4));
  const sizes = Uint32Array.from({ length: count }, (_, i) => fixed || stsz.readUInt32BE(20 + i * 4));
  const chunks = rows(stbl("stco", 20), 1), runs = rows(stbl("stsc", 28), 3);
  const start = chunks[0]![0]!;
  let packet = 0, end = start;
  for (const [i, [first, perChunk, description]] of runs.entries()) {
    const next = runs[i + 1]?.[0] ?? chunks.length + 1;
    check(description === 1 && first! < next && next <= chunks.length + 1 && (i || first === 1));
    for (let chunk = first!; chunk < next; chunk++) {
      check(chunks[chunk - 1]![0] === end && packet + perChunk! <= count);
      for (let n = 0; n < perChunk!; n++) end += sizes[packet++]!;
    }
  }
  check(packet === count && end <= size);
  return {
    file, stamp, start, ftyp: movie("ftyp"), mvhd, tkhd, trak, mdia, minf, stbl, sizes,
    scale: mdhd.readUInt32BE(20), movieScale: mvhd.readUInt32BE(20), skip: edit.readInt32BE(20),
    ticks: perPacket(stbl("stts", 16), count),
    packets: () => large ? createReadStream(file, { start, end: end - 1, highWaterMark: PIECE }) : [data.subarray(start, end)],
  };
}

export type Movie = Awaited<ReturnType<typeof readMovie>>;

export class MissingAvcPictures extends Error {
  constructor(readonly files: Map<string, Stats>) { super("A video section is missing a picture."); }
}

/** Each MP4 sample must include a coded slice. Read only NAL lengths and types, even across disk reads.
 * VideoToolbox can supply a whole sample of SEI metadata, with the right time and no picture. */
async function* avcPackets(movie: Movie, missing: Map<string, Stats>) {
  const config = boxes(movie.stbl("stsd", 102).subarray(102))("avcC", 13);
  const width = (config[12]! & 3) + 1;
  let index = 0, left = movie.sizes[0]!, skip = 0, prefix = 0, length = 0;
  for await (const data of movie.packets()) {
    if (missing.has(movie.file)) { yield data; continue; }
    let at = skip;
    while (at < data.length && left > width) {
      if (prefix < width) {
        length = length * 256 + data[at++]!;
        prefix++;
        continue;
      }
      if (!length || length > left - width) break;
      const kind = data[at]! & 31;
      if (kind >= 1 && kind <= 5 && length > 1) {
        at += left - width; // Skip the rest of this picture.
        left = movie.sizes[++index] ?? 0;
      } else {
        at += length; // Skip a header or metadata and look for the slice in this same sample.
        left -= width + length;
      }
      prefix = length = 0;
    }
    if (index < movie.sizes.length && (left <= width || at < data.length)) missing.set(movie.file, movie.stamp!);
    skip = at - data.length;
    yield data;
  }
}

/** When FFmpeg has to do the copy, check the same picture sections separately. */
export async function checkAvcSections(files: string[], { signal, ffprobePath }: { signal?: AbortSignal; ffprobePath?: string }) {
  const missing = new Map<string, Stats>();
  for (const file of new Set(files)) {
    signal?.throwIfAborted();
    try {
      const movie = await readMovie(file, true);
      for await (const _ of avcPackets(movie, missing)) signal?.throwIfAborted();
    } catch (error) {
      if (!(error instanceof UnsupportedMovie)) throw error;
      // Keep FFmpeg's support for other MP4 layouts. Its packet parser reports the same fault without decoding.
      const stamp = await stat(file);
      const { stderr } = await runCapture(resolveFfprobe(ffprobePath), ["-v", "error", "-select_streams", "v:0",
        "-count_packets", "-show_entries", "stream=nb_read_packets", ...LOCAL_MEDIA_INPUT, file], { signal });
      if (/missing picture in access unit/i.test(stderr)) missing.set(file, stamp);
    }
  }
  if (missing.size) throw new MissingAvcPictures(missing);
}

/**
 * Whether the soundtrack in `file` starts at zero and plays exactly `samples` at `rate`, which is what ffprobe is asked
 * of one. Starting ffprobe took 40 to 51 ms of a cut's 0.4 s (M3 Ultra, 2026-12-16). Throws for a file FFmpeg writes otherwise.
 */
export async function soundLasts(file: string, rate: number, samples: number): Promise<boolean> {
  const { trak, mdia, scale, movieScale, skip, ticks } = await readMovie(file);
  const played = inside(trak("edts"))("elst", 28).readUInt32BE(16);
  return mdia("hdlr", 20).toString("latin1", 16, 20) === "soun" && scale === rate && movieScale === rate
    && skip >= 0 && played === samples && ticks.reduce((sum, n) => sum + n, 0) >= skip + samples;
}

/** A sample description without its bit rate, which differs between sections of one format. */
function format(stsd: Buffer) {
  check(stsd.length >= 102 && stsd.readUInt32BE(12) === 1);
  const same = Buffer.from(stsd);
  for (let at = 102; at < same.length; at += same.readUInt32BE(at)) {
    check(at + 8 <= same.length && same.readUInt32BE(at) >= 8);
    if (same.toString("latin1", at + 4, at + 8) === "btrt") same.fill(0, at + 8, at + 20);
  }
  return same;
}

export function numbers(values: ArrayLike<number>) {
  const data = Buffer.allocUnsafe(values.length * 4);
  for (let i = 0; i < values.length; i++) data.writeUInt32BE(values[i]!, i * 4);
  return data;
}

export function box(type: string, ...parts: Buffer[]) {
  const size = parts.reduce((sum, part) => sum + part.length, 8);
  return Buffer.concat([numbers([size]), Buffer.from(type, "latin1"), ...parts], size);
}

/** A table of 32-bit rows given as one flat list. */
export const table = (type: string, values: number[], width: number) => box(type, numbers([0, values.length / width]), numbers(values));

/** Equal values in a row, as [how many, value] pairs. */
export function runLengths(values: ArrayLike<number>) {
  const runs: number[] = [];
  for (let i = 0; i < values.length; i++) {
    if (i && values[i] === values[i - 1]) runs[runs.length - 2]!++;
    else runs.push(1, values[i]!);
  }
  return runs;
}

/** A header box with some of its 32-bit fields set. */
export function having(header: Buffer, fields: Record<number, number>) {
  const copy = Buffer.from(header);
  for (const [at, value] of Object.entries(fields)) copy.writeUInt32BE(value, Number(at));
  return copy;
}

/** A number of 64 bits as two of 32. */
const pair = (value: number) => [Math.floor(value / 2 ** 32), value % 2 ** 32];

function readBoxHeader(data: Buffer, offset: number, end: number): { size: number; headerSize: number; type: string } | undefined {
  if (offset + 8 > end) return undefined;
  const short = data.readUInt32BE(offset);
  const type = data.toString("latin1", offset + 4, offset + 8);
  if (short === 1) {
    if (offset + 16 > end) return undefined;
    const size = Number(data.readBigUInt64BE(offset + 8));
    return size >= 16 && offset + size <= end ? { size, headerSize: 16, type } : undefined;
  }
  const size = short === 0 ? end - offset : short;
  return size >= 8 && offset + size <= end ? { size, headerSize: 8, type } : undefined;
}

function mapChildBoxes(container: Buffer, headerLen: number, map: (child: Buffer, type: string) => Buffer): { buffer: Buffer; changed: boolean } {
  const parts: Buffer[] = [container.subarray(4, headerLen)];
  let changed = false;
  for (let at = headerLen; at < container.length;) {
    const header = readBoxHeader(container, at, container.length);
    if (!header) return { buffer: container, changed: false };
    const child = container.subarray(at, at + header.size);
    const next = map(child, header.type);
    if (next !== child) changed = true;
    parts.push(next);
    at += header.size;
  }
  if (!changed) return { buffer: container, changed: false };
  const body = Buffer.concat(parts);
  const size = 4 + body.length;
  check(size <= 0xffffffff);
  return { buffer: Buffer.concat([numbers([size]), body], size), changed: true };
}

function setHevcEntryAmbient(entry: Buffer, type: string, desired: Buffer): Buffer {
  if ((type !== "hvc1" && type !== "hev1") || entry.length < 86) return entry;
  const kept: Buffer[] = [];
  let existing = 0, matches = 0;
  for (let at = 86; at < entry.length;) {
    const header = readBoxHeader(entry, at, entry.length);
    if (!header) return entry;
    const child = entry.subarray(at, at + header.size);
    if (header.type === "amve") {
      existing++;
      if (child.equals(desired)) matches++;
    } else kept.push(child);
    at += header.size;
  }
  if (existing === 1 && matches === 1) return entry;
  return box(type, entry.subarray(8, 86), ...kept, desired);
}

function shiftChunkOffsets(moov: Buffer, boundary: number, delta: number): Buffer {
  const visit = (container: Buffer, headerLen: number): Buffer =>
    mapChildBoxes(container, headerLen, (child, type) => {
      if (type === "trak" || type === "mdia" || type === "minf" || type === "stbl") return visit(child, 8);
      if (type === "stco" && child.length >= 16) {
        const count = child.readUInt32BE(12);
        if (child.length !== 16 + count * 4) return child;
        let wide = false, moved = false;
        const shifted: number[] = [];
        for (let i = 0; i < count; i++) {
          const value = child.readUInt32BE(16 + i * 4);
          const next = value >= boundary ? value + delta : value;
          check(next >= 0);
          if (next !== value) moved = true;
          if (next > 0xffffffff) wide = true;
          shifted.push(next);
        }
        if (!moved) return child;
        return wide ? box("co64", numbers([0, count]), numbers(shifted.flatMap(pair))) : table("stco", shifted, 1);
      }
      if (type === "co64" && child.length >= 16) {
        const count = child.readUInt32BE(12);
        if (child.length !== 16 + count * 8) return child;
        const copy = Buffer.from(child);
        const limit = BigInt(boundary), shift = BigInt(delta);
        let moved = false;
        for (let i = 0; i < count; i++) {
          const at = 16 + i * 8;
          const value = copy.readBigUInt64BE(at);
          if (value >= limit) {
            const next = value + shift;
            check(next >= 0n);
            copy.writeBigUInt64BE(next, at);
            moved = true;
          }
        }
        return moved ? copy : child;
      }
      return child;
    }).buffer;
  return visit(moov, 8);
}

async function writeAll(handle: FileHandle, data: Buffer, position: number) {
  for (let written = 0; written < data.length;) {
    const { bytesWritten } = await handle.write(data, written, data.length - written, position + written);
    check(bytesWritten > 0);
    written += bytesWritten;
  }
}

/**
 * Write or replace the 8-byte ISO/IEC 23001-8 `amve` box inside every HEVC (`hvc1`/`hev1`) sample entry in `file`.
 * Updates `moov` in place when it sits at the end of the file (or keeps its byte length), and streams a sibling copy
 * with shifted `stco`/`co64` chunk offsets when `moov` precedes `mdat` (e.g. `+faststart`).
 */
export async function setMp4AmbientViewing(file: string, hexPayload: string, signal?: AbortSignal): Promise<void> {
  if (!/^[0-9a-f]{16}$/.test(hexPayload)) throw new Error("Invalid ambient viewing environment payload.");
  const desired = box("amve", Buffer.from(hexPayload, "hex"));
  let moovOffset = -1, moovSize = 0, fileSize = 0;
  let updated: Buffer | undefined;
  let rewriteCopy = false;
  const handle = await open(file, "r+");
  try {
    fileSize = (await handle.stat()).size;
    const head = Buffer.alloc(16);
    for (let at = 0; at < fileSize;) {
      const { bytesRead } = await handle.read(head, 0, Math.min(16, fileSize - at), at);
      if (bytesRead < 8) return;
      const short = head.readUInt32BE(0), type = head.toString("latin1", 4, 8);
      const length = short === 1 ? (bytesRead === 16 ? Number(head.readBigUInt64BE(8)) : 0) : short === 0 ? fileSize - at : short;
      const min = short === 1 ? 16 : 8;
      if (length < min || at + length > fileSize) return;
      if (type === "moov") {
        if (short === 1 || length > MAX_BYTES || length > 0xffffffff) return;
        moovOffset = at;
        moovSize = length;
        break;
      }
      at += length;
    }
    if (moovOffset < 0) return;
    const moov = Buffer.allocUnsafe(moovSize);
    for (let read = 0; read < moovSize;) {
      const { bytesRead } = await handle.read(moov, read, moovSize - read, moovOffset + read);
      if (bytesRead <= 0) return;
      read += bytesRead;
    }
    let fragmented = false;
    const mapped = mapChildBoxes(moov, 8, (child, type) => {
      if (type === "mvex") { fragmented = true; return child; }
      if (type !== "trak") return child;
      return mapChildBoxes(child, 8, (c1, t1) => t1 !== "mdia" ? c1 :
        mapChildBoxes(c1, 8, (c2, t2) => t2 !== "minf" ? c2 :
          mapChildBoxes(c2, 8, (c3, t3) => t3 !== "stbl" ? c3 :
            mapChildBoxes(c3, 8, (c4, t4) => t4 !== "stsd" || c4.length < 16 ? c4 :
              mapChildBoxes(c4, 16, (entry, entryType) => setHevcEntryAmbient(entry, entryType, desired)).buffer
            ).buffer
          ).buffer
        ).buffer
      ).buffer;
    });
    if (fragmented || !mapped.changed) return;
    const moovEnd = moovOffset + moovSize;
    const delta = mapped.buffer.length - moovSize;
    if (delta === 0 || moovEnd === fileSize) {
      await writeAll(handle, mapped.buffer, moovOffset);
      if (delta < 0) await handle.truncate(moovOffset + mapped.buffer.length);
      return;
    }
    let candidate = mapped.buffer;
    for (let pass = 0; pass < 8; pass++) {
      const shifted = shiftChunkOffsets(mapped.buffer, moovEnd, candidate.length - moovSize);
      if (shifted.length === candidate.length) { candidate = shifted; break; }
      candidate = shifted;
      check(pass < 7);
    }
    updated = candidate;
    rewriteCopy = true;
  } finally {
    await handle.close();
  }
  if (!rewriteCopy || !updated) return;
  const temp = `${file}.${randomUUID()}.amve.part`;
  const moovEnd = moovOffset + moovSize;
  const out = updated;
  try {
    async function* chunks() {
      if (moovOffset > 0) {
        for await (const chunk of createReadStream(file, { start: 0, end: moovOffset - 1, highWaterMark: PIECE })) yield chunk;
      }
      yield out;
      if (moovEnd < fileSize) {
        for await (const chunk of createReadStream(file, { start: moovEnd, end: fileSize - 1, highWaterMark: PIECE })) yield chunk;
      }
    }
    await pipeline(chunks, createWriteStream(temp, { highWaterMark: PIECE }), { signal });
    await renameWithRetry(temp, file, signal);
  } finally {
    await removeTemporary(temp);
  }
}

/** The chunk tables of a track, from the packets in each chunk and where the chunk lies. `wide` for a file of over 4 GB. */
export const chunkTables = (counts: number[], offsets: number[], from: number, wide = false) => [
  table("stsc", counts.flatMap((count, i) => i && count === counts[i - 1] ? [] : [i + 1, count, 1]), 3),
  wide ? box("co64", numbers([0, offsets.length]), numbers(offsets.flatMap(offset => pair(offset + from))))
    : table("stco", offsets.map(offset => offset + from), 1),
];

export interface JoinOptions {
  /** Copy from disk to disk, as for an export. A preview too long or too big to hold in memory always is. */
  large?: boolean;
  /** Verify hardware H.264 sections as they are copied into an export. */
  checkAvc?: boolean;
  /** Name every place in 64 bits. A file of over 4 GB always does. */
  wide?: boolean;
  signal?: AbortSignal;
}

/**
 * Write finished pictures, one MP4 a section, and their finished soundtrack as one movie with the index first. Nothing
 * is decoded: the packets and their clocks are the ones FFmpeg would copy. Only starting FFmpeg to move a preview's few
 * hundred kilobytes took longer than all the rest of a cached window, and seconds on a busy computer. An export is
 * written as fast as a plain copy of its files, and so is a whole preview. FFmpeg takes every packet apart and puts it
 * together again, which took three to four times as long (2 GB in 40 sections, DGX Spark, 2026-12-18).
 *
 * Takes the plain movies Scarlet's own encoders write, all in one format. Throws for anything else.
 */
export async function joinMovies(files: string[], audio: { file: string; pictureDurations: number[]; sampleRate: number }, output: string,
  { large = false, wide = false, checkAvc = false, signal }: JoinOptions = {}) {
  const parts = [audio.file, ...files];
  large ||= files.length > MAX_SECTIONS;
  if (!large) {
    const sizesOnDisk = await Promise.all(parts.map(async file => (await stat(file)).size));
    large = sizesOnDisk.reduce((sum, size) => sum + size, 0) > MAX_BYTES;
  }
  // An hour of video has hundreds of sections. They aren't all opened at once.
  const read: Movie[] = [];
  while (read.length < parts.length) {
    signal?.throwIfAborted();
    read.push(...await Promise.all(parts.slice(read.length, read.length + MAX_SECTIONS + 1).map(file => readMovie(file, large))));
  }
  const [sound, ...movies] = read;
  check(sound && sound.movieScale === audio.sampleRate);
  const first = movies[0]!, { scale, skip } = first, description = format(first.stbl("stsd"));
  const ticks: number[] = [], offsets: number[] = [], sync: number[] = [], sizes: number[] = [];
  const picture = { counts: [] as number[], offsets: [] as number[] }, heard = { counts: [] as number[], offsets: [] as number[] };
  /** How many bytes of pictures and how many of the sound that plays beside them come next, a second of each at a time. */
  const pieces: { of: 0 | 1; size: number }[] = [];
  let seconds = 0, position = 0, packet = 0, soundAt = 0, soundTicks = 0;
  for (const [i, movie] of movies.entries()) {
    const composed = has(movie.stbl, "ctts"), keys = has(movie.stbl, "stss"), count = movie.sizes.length;
    check(movie.scale === scale && movie.skip === skip && format(movie.stbl("stsd")).equals(description));
    const start = Math.round(seconds * scale), before = sizes.length;
    seconds += audio.pictureDurations[i]!;
    // Everything else the engine does goes on beside a long movie's index.
    if (i % MAX_SECTIONS === MAX_SECTIONS - 1) await setImmediate();
    // The next section starts on its own frame, whatever this one's packets add up to.
    if (i + 1 < movies.length) {
      const last = Math.round(seconds * scale) - start - movie.ticks.reduce((sum, n) => sum + n, 0) + movie.ticks[count - 1]!;
      check(last > 0);
      movie.ticks[count - 1] = last;
    }
    const late = composed ? perPacket(composed, count) : new Uint32Array(count);
    check(late[0] === skip);
    for (const key of keys ? rows(keys, 1) : Array.from(movie.sizes, (_, n) => [n + 1])) sync.push(before + key[0]!);
    let at = start, from = 0;
    for (let n = 0; n < count;) {
      const chunk = n, began = at, begin = from;
      do {
        at += movie.ticks[n]!; from += movie.sizes[n]!;
        ticks.push(movie.ticks[n]!); offsets.push(late[n]!); sizes.push(movie.sizes[n]!);
      } while (++n < count && at - began < scale && !(large && from - begin >= PICTURES));
      pieces.push({ of: 0, size: from - begin });
      picture.counts.push(n - chunk);
      picture.offsets.push(position);
      position += from - begin;
      const quiet = packet, soundFrom = soundAt, last = i + 1 === movies.length && n === count;
      while (packet < sound.sizes.length && (last || soundTicks / sound.scale < at / scale)) {
        soundTicks += sound.ticks[packet]!;
        soundAt += sound.sizes[packet++]!;
      }
      if (packet === quiet) continue;
      pieces.push({ of: 1, size: soundAt - soundFrom });
      heard.counts.push(packet - quiet);
      heard.offsets.push(position);
      position += soundAt - soundFrom;
    }
  }

  const length = Math.round(seconds * sound.movieScale), soundLength = sound.tkhd.readUInt32BE(28);
  const index = (from: number) => box("moov",
    having(sound.mvhd, { 24: Math.max(length, soundLength), 104: 3 }),
    box("trak", having(first.tkhd, { 20: 1, 28: length }), box("edts", table("elst", [length, skip, 0x10000], 3)),
      box("mdia", having(first.mdia("mdhd"), { 24: ticks.reduce((sum, n) => sum + n, 0) }), first.mdia("hdlr"),
        box("minf", first.minf("vmhd"), first.minf("dinf"), box("stbl", first.stbl("stsd"), table("stts", runLengths(ticks), 2),
          ...(sync.length < sizes.length ? [table("stss", sync, 1)] : []),
          ...(offsets.some(offset => offset) ? [table("ctts", runLengths(offsets), 2)] : []),
          ...chunkTables(picture.counts, picture.offsets, from, wide), box("stsz", numbers([0, 0, sizes.length]), numbers(sizes)))))),
    box("trak", having(sound.tkhd, { 20: 2 }), sound.trak("edts"),
      box("mdia", sound.mdia("mdhd"), sound.mdia("hdlr"),
        box("minf", sound.minf("smhd"), sound.minf("dinf"), box("stbl", sound.stbl("stsd"), sound.stbl("stts"),
          ...chunkTables(heard.counts, heard.offsets, from, wide), sound.stbl("stsz"),
          ...["sgpd", "sbgp"].flatMap(type => has(sound.stbl, type) ?? []))))));
  // With room for the index in front, which takes no more than this for a packet.
  wide ||= position + 2 ** 20 + 40 * (sizes.length + sound.sizes.length) > 0xffffffff;
  const start = first.ftyp.length + index(0).length + (wide ? 16 : 8), mdat = Buffer.from("mdat", "latin1");
  const head = [first.ftyp, index(start), ...wide ? [numbers([1]), mdat, numbers(pair(position + 16))] : [numbers([position + 8]), mdat]];
  const missing = new Map<string, Stats>();
  async function* whole() {
    yield* head;
    const sources = [movies, [sound!]].map(async function* (tracks, i) {
      for (const movie of tracks) yield* (large && checkAvc && i === 0 ? avcPackets(movie, missing) : movie.packets());
    }), rest: Buffer[] = [];
    try {
      for (const { of, size } of pieces) for (let part, wanted = size; wanted; wanted -= part.length) {
        if (!rest[of]?.length) {
          const next = await sources[of]!.next();
          check(!next.done);
          rest[of] = next.value;
        }
        part = rest[of]!.subarray(0, wanted);
        rest[of] = rest[of]!.subarray(part.length);
        yield part;
      }
    } finally {
      await Promise.all(sources.map(source => source.return(undefined)));
    }
  }
  if (large) {
    const copy = createWriteStream(output, { highWaterMark: 2 * PIECE });
    await pipeline(whole, copy, { signal });
    check(copy.bytesWritten === start + position);
    if (missing.size) throw new MissingAvcPictures(missing);
    return;
  }
  const movie: Buffer[] = [];
  for await (const part of whole()) movie.push(part);
  // Written straight from what was read. Copying it together first waits for memory on a computer that is short of it.
  const file = await open(output, "w");
  try {
    check((await file.writev(movie)).bytesWritten === start + position);
  } finally {
    await file.close();
  }
}
