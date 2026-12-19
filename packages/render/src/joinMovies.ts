import { createReadStream, createWriteStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";

/** About two minutes. Nobody waits for a whole preview, and building its index here would hold up everything else the engine does. */
const MAX_SECTIONS = 32;
/** All of it is in memory at once. A section of a 540p preview is under a megabyte. */
const MAX_BYTES = 64 * 1024 * 1024;
/** What is read of an export at a time, while the piece before it is written. */
const PIECE = 8 * 1024 * 1024;
/** Sound comes at least this often in an export. A second of large pictures can be more than a player reads ahead. */
const PICTURES = 1024 * 1024;

class UnsupportedMovie extends Error {}
function check(ok: unknown): asserts ok {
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
const has = (parent: Boxes, type: string) => {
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
    const { size } = await file.stat(), head = Buffer.alloc(16), kept: Buffer[] = [];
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
    return { data: Buffer.concat(kept), size };
  } finally {
    await file.close();
  }
}

/** One movie of a single track whose packets lie one after another, as FFmpeg writes a file with nothing to interleave. */
async function readMovie(file: string, large = false) {
  const { data, size } = large ? await readIndex(file) : await readFile(file).then(data => ({ data, size: data.length }));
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
    ftyp: movie("ftyp"), mvhd, tkhd, trak, mdia, minf, stbl, sizes,
    scale: mdhd.readUInt32BE(20), movieScale: mvhd.readUInt32BE(20), skip: edit.readInt32BE(20),
    ticks: perPacket(stbl("stts", 16), count),
    packets: () => large ? createReadStream(file, { start, end: end - 1, highWaterMark: PIECE }) : [data.subarray(start, end)],
  };
}

type Movie = Awaited<ReturnType<typeof readMovie>>;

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
function having(header: Buffer, fields: Record<number, number>) {
  const copy = Buffer.from(header);
  for (const [at, value] of Object.entries(fields)) copy.writeUInt32BE(value, Number(at));
  return copy;
}

/** A number of 64 bits as two of 32. */
const pair = (value: number) => [Math.floor(value / 2 ** 32), value % 2 ** 32];

/** The chunk tables of a track, from the packets in each chunk and where the chunk lies. `wide` for a file of over 4 GB. */
export const chunkTables = (counts: number[], offsets: number[], from: number, wide = false) => [
  table("stsc", counts.flatMap((count, i) => i && count === counts[i - 1] ? [] : [i + 1, count, 1]), 3),
  wide ? box("co64", numbers([0, offsets.length]), numbers(offsets.flatMap(offset => pair(offset + from))))
    : table("stco", offsets.map(offset => offset + from), 1),
];

export interface JoinOptions {
  /** An export: any number of sections of any size, copied from disk to disk. */
  large?: boolean;
  /** Name every place in 64 bits. A file of over 4 GB always does. */
  wide?: boolean;
  signal?: AbortSignal;
}

/**
 * Write finished pictures, one MP4 a section, and their finished soundtrack as one movie with the index first. Nothing
 * is decoded: the packets and their clocks are the ones FFmpeg would copy. Only starting FFmpeg to move a preview's few
 * hundred kilobytes took longer than all the rest of a cached window, and seconds on a busy computer. An export is
 * written as fast as a plain copy of its files. FFmpeg takes every packet apart and puts it together again, which took
 * three to four times as long (2 GB in 40 sections, DGX Spark, 2026-12-18).
 *
 * Takes the plain movies Scarlet's own encoders write, all in one format. Throws for anything else.
 */
export async function joinMovies(files: string[], audio: { file: string; pictureDurations: number[]; sampleRate: number }, output: string,
  { large = false, wide = false, signal }: JoinOptions = {}) {
  const parts = [audio.file, ...files];
  if (!large) {
    check(files.length <= MAX_SECTIONS);
    const sizesOnDisk = await Promise.all(parts.map(async file => (await stat(file)).size));
    check(sizesOnDisk.reduce((sum, size) => sum + size, 0) <= MAX_BYTES);
  }
  // An hour of video has hundreds of sections. They aren't all opened at once.
  const read: Movie[] = [];
  while (read.length < parts.length) read.push(...await Promise.all(parts.slice(read.length, read.length + MAX_SECTIONS + 1).map(file => readMovie(file, large))));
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
    // Everything else the engine does goes on beside a long export's index.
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
  async function* whole() {
    yield* head;
    const sources = [movies, [sound!]].map(async function* (movies) { for (const { packets } of movies) yield* packets(); }), rest: Buffer[] = [];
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
