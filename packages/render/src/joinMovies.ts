import { open, readFile, stat } from "node:fs/promises";

/** About two minutes. Nobody waits for a whole preview, and building its index here would hold up everything else the engine does. */
const MAX_SECTIONS = 32;
/** All of it is in memory at once. A section of a 540p preview is under a megabyte. */
const MAX_BYTES = 64 * 1024 * 1024;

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

/** One movie of a single track whose packets lie one after another, as FFmpeg writes a file with nothing to interleave. */
async function readMovie(file: string) {
  const data = await readFile(file);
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
  check(packet === count && end <= data.length);
  return {
    ftyp: movie("ftyp"), mvhd, tkhd, trak, mdia, minf, stbl, sizes,
    scale: mdhd.readUInt32BE(20), movieScale: mvhd.readUInt32BE(20), skip: edit.readInt32BE(20),
    ticks: perPacket(stbl("stts", 16), count),
    packets: data.subarray(start, end),
  };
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
function having(header: Buffer, fields: Record<number, number>) {
  const copy = Buffer.from(header);
  for (const [at, value] of Object.entries(fields)) copy.writeUInt32BE(value, Number(at));
  return copy;
}

/** The chunk tables of a track, from the packets in each chunk and where the chunk lies. */
export const chunkTables = (counts: number[], offsets: number[], from: number) => [
  table("stsc", counts.flatMap((count, i) => i && count === counts[i - 1] ? [] : [i + 1, count, 1]), 3),
  table("stco", offsets.map(offset => offset + from), 1),
];

/**
 * Write a preview's finished pictures, one small MP4 a section, and its finished soundtrack as one movie with the index
 * first. Nothing is decoded: the packets and their clocks are the ones FFmpeg would copy. Only starting FFmpeg to move
 * a few hundred kilobytes took longer than all the rest of a cached window, and seconds on a busy computer.
 *
 * Takes the plain movies Scarlet's own encoders write, all in one format. Throws for anything else.
 */
export async function joinMovies(files: string[], audio: { file: string; pictureDurations: number[]; sampleRate: number }, output: string) {
  check(files.length <= MAX_SECTIONS);
  const parts = [audio.file, ...files], sizesOnDisk = await Promise.all(parts.map(async file => (await stat(file)).size));
  check(sizesOnDisk.reduce((sum, size) => sum + size, 0) <= MAX_BYTES);
  const [sound, ...movies] = await Promise.all(parts.map(readMovie));
  check(sound && sound.movieScale === audio.sampleRate);
  const first = movies[0]!, { scale, skip } = first, description = format(first.stbl("stsd"));
  const ticks: number[] = [], offsets: number[] = [], sync: number[] = [], sizes: number[] = [];
  const picture = { counts: [] as number[], offsets: [] as number[] }, heard = { counts: [] as number[], offsets: [] as number[] };
  /** Each section's packets with the sound that plays beside them, a second of each at a time. */
  const pieces: Buffer[] = [];
  let seconds = 0, position = 0, packet = 0, soundAt = 0, soundTicks = 0;
  for (const [i, movie] of movies.entries()) {
    const composed = has(movie.stbl, "ctts"), keys = has(movie.stbl, "stss"), count = movie.sizes.length;
    check(movie.scale === scale && movie.skip === skip && format(movie.stbl("stsd")).equals(description));
    const start = Math.round(seconds * scale), before = sizes.length;
    seconds += audio.pictureDurations[i]!;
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
      } while (++n < count && at - began < scale);
      pieces.push(movie.packets.subarray(begin, from));
      picture.counts.push(n - chunk);
      picture.offsets.push(position);
      position += from - begin;
      const quiet = packet, soundFrom = soundAt, last = i + 1 === movies.length && n === count;
      while (packet < sound.sizes.length && (last || soundTicks / sound.scale < at / scale)) {
        soundTicks += sound.ticks[packet]!;
        soundAt += sound.sizes[packet++]!;
      }
      if (packet === quiet) continue;
      pieces.push(sound.packets.subarray(soundFrom, soundAt));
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
          ...chunkTables(picture.counts, picture.offsets, from), box("stsz", numbers([0, 0, sizes.length]), numbers(sizes)))))),
    box("trak", having(sound.tkhd, { 20: 2 }), sound.trak("edts"),
      box("mdia", sound.mdia("mdhd"), sound.mdia("hdlr"),
        box("minf", sound.minf("smhd"), sound.minf("dinf"), box("stbl", sound.stbl("stsd"), sound.stbl("stts"),
          ...chunkTables(heard.counts, heard.offsets, from), sound.stbl("stsz"),
          ...["sgpd", "sbgp"].flatMap(type => has(sound.stbl, type) ?? []))))));
  const start = first.ftyp.length + index(0).length + 8;
  const movie = [first.ftyp, index(start), numbers([position + 8]), Buffer.from("mdat", "latin1"), ...pieces];
  // Written straight from what was read. Copying it together first waits for memory on a computer that is short of it.
  const file = await open(output, "w");
  try {
    check((await file.writev(movie)).bytesWritten === start + position);
  } finally {
    await file.close();
  }
}
