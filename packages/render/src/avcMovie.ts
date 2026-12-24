/**
 * The H.264 pictures a GPU helper sends, as an MP4: the same samples, clock and index FFmpeg's copy of them has, so
 * the file joins with sections FFmpeg wrote. Starting FFmpeg only to wrap them cost more than drawing a short section.
 */
import { open, type FileHandle } from "node:fs/promises";
import { box, chunkTables, numbers, runLengths, table } from "./joinMovies.js";

export interface AvcFormat {
  width: number;
  height: number;
  /** Clock ticks in a second, and in each picture. */
  scale: number;
  ticks: number;
  /**
   * Set for pictures that come in the order they are decoded, each behind the number (uint32) it is shown at: how many
   * pictures ahead of the first one shown decoding starts.
   */
  lead?: number;
}

export interface AvcMovieOptions extends AvcFormat {
  /** How many pictures there are. Fewer or more is an error. */
  count: number;
  /** The number the first picture is shown at, when these are part of a longer sequence. */
  first?: number;
  /** Receives the movie as it is made, a fragment for each picture. For pictures that are in order. */
  live?: (chunk: Buffer) => void;
  /** Bytes kept in memory before writing. Nearly every preview is written once, in one piece. */
  hold?: number;
}

const HOLD = 8 * 1024 * 1024;
/** As FFmpeg divides a track that has nothing beside it. */
const CHUNK = 1024 * 1024;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Not a complete H.264 movie");
}

const START = Buffer.from([0, 0, 1]);

/** One access unit as a movie keeps it, each part behind its length instead of a start code. Changes `unit`. */
function sample(unit: Buffer) {
  const parts: Buffer[] = [], units: Buffer[] = [];
  let at = unit.indexOf(START), piece = 0;
  check(at === 0 || (at === 1 && !unit[0]));
  while (at >= 0) {
    const from = at + 3, next = unit.indexOf(START, from), end = next < 0 ? unit.length : next - Number(!unit[next - 1]);
    check(end > from);
    units.push(unit.subarray(from, end));
    // A start code of four bytes is as long as the length that replaces it, and leaves the packet in one piece.
    if (at > piece) unit.writeUInt32BE(end - from, at - 1);
    else parts.push(numbers([end - from]));
    if (at === piece) piece = from;
    if (next === end) { parts.push(unit.subarray(piece, end)); piece = next; }
    at = next;
  }
  parts.push(unit.subarray(piece));
  return { parts, units };
}

/** What an MP4 repeats of a sequence header, and where that names its colours. Its pictures must have the size that was asked for. */
function sequence(header: Buffer, width: number, height: number) {
  // Without the bytes that keep start codes out of it.
  const bytes = header.filter((byte, i) => !(byte === 3 && i > 1 && !header[i - 1] && !header[i - 2]));
  let at = 32;
  const bit = () => {
    check(at < bytes.length * 8);
    return bytes[at >> 3]! >> (7 - (at++ & 7)) & 1;
  };
  const bits = (count: number) => {
    let value = 0;
    for (let i = 0; i < count; i++) value = value * 2 + bit();
    return value;
  };
  const number = () => {
    let zeros = 0;
    while (!bit()) zeros++;
    return 2 ** zeros - 1 + bits(zeros);
  };
  // Baseline, Main and Extended are always 8-bit 4:2:0 and an MP4 doesn't repeat it for them.
  const plain = [66, 77, 88].includes(bytes[1]!);
  number();
  let depth: number[] | undefined;
  if (!plain) {
    check(number() === 1); // 4:2:0
    depth = [0xfd, 0xf8 | number(), 0xf8 | number(), 0];
    check(!bit() && !bit()); // No lossless mode or scaling lists of its own.
  }
  number();
  const order = number();
  check(order !== 1);
  if (!order) number();
  number(); bit();
  const columns = number() + 1, rows = number() + 1;
  check(bit()); // Whole pictures, never fields.
  bit();
  const [left, right, top, bottom] = bit() ? [number(), number(), number(), number()] : [0, 0, 0, 0];
  check(columns * 16 - 2 * (left! + right!) === width && rows * 16 - 2 * (top! + bottom!) === height);
  // Square pixels are only mentioned when the stream does.
  const more = bit(), shape = more && bit() ? bits(8) : 0;
  check(shape < 2);
  if (more && bit()) bit(); // Overscan.
  const from = more ? at : at - 1, signal = more && bit(), kind = signal ? bits(3) : 5, full = signal && bit();
  if (signal && bit()) bits(24);
  return { bytes, depth, square: shape === 1, full, colors: { more, from, to: at, kind } };
}

/**
 * A picture whose header, if it brings one, says in full that its colours are Rec. 709, as the sections FFmpeg makes do. The
 * hardware names the matrix alone, and a camera whose pictures are copied may name nothing. Without all of it a Chromium
 * player takes a picture of fewer than 720 lines for Rec. 601.
 */
function named(unit: Buffer, { width, height }: AvcFormat) {
  for (let at = unit.indexOf(START); at >= 0; at = unit.indexOf(START, at + 3)) {
    const kind = unit[at + 3]! & 31;
    if (kind >= 1 && kind <= 5) return unit;
    if (kind !== 7) continue;
    const next = unit.indexOf(START, at + 3), end = next < 0 ? unit.length : next - Number(!unit[next - 1]);
    let read: ReturnType<typeof sequence>;
    // One with something in it that isn't known here is left as it came. The movie's own is checked again there.
    try { read = sequence(unit.subarray(at + 3, end), width, height); } catch { return unit; }
    const { bytes, full, colors } = read, binary = (byte: number, length = 8) => byte.toString(2).padStart(length, "0");
    const old = Array.from(bytes, byte => binary(byte)).join("");
    const bits = old.slice(0, colors.from) + (colors.more ? "" : "100") + "1" + binary(colors.kind, 3) + full + "1" + binary(1).repeat(3) +
      (colors.more ? old.slice(colors.to, old.lastIndexOf("1")) : "000000") + "1";
    const header: number[] = [];
    for (let i = 0; i < bits.length; i += 8) {
      const byte = parseInt(bits.slice(i, i + 8).padEnd(8, "0"), 2);
      if (byte < 4 && header.length > 1 && !header.at(-1) && !header.at(-2)) header.push(3);
      header.push(byte);
    }
    return Buffer.concat([unit.subarray(0, at + 3), Buffer.from(header), unit.subarray(end)]);
  }
  return unit;
}

const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];
const FILE_TYPE = box("ftyp", Buffer.from("isom\0\0\x02\0isomiso2avc1mp41", "latin1"));

class AvcTrack {
  readonly sizes: number[] = [];
  private readonly keys: number[] = [];
  private readonly late: number[] = [];
  private readonly shown = new Set<number>();
  private headers?: { sequence: Buffer; picture: Buffer };
  private bytes = 0;

  constructor(private readonly format: AvcFormat, private readonly first = 0) {}

  /** The bytes of the next picture. */
  add(record: Buffer) {
    const { ticks, lead } = this.format, index = this.sizes.length;
    const number = lead === undefined ? index : record.readUInt32LE(0) - this.first;
    const { parts, units } = sample(named(lead === undefined ? record : record.subarray(4), this.format));
    const kinds = units.map(unit => unit[0]! & 31), key = kinds.includes(5);
    // The hardware can return just metadata for a frame. Let the normal FFmpeg fallback draw it again.
    check(kinds.some((kind, i) => kind >= 1 && kind <= 5 && units[i]!.length > 1));
    if (!this.headers) {
      const [sequence, picture] = [7, 8].map(kind => units.filter((_, i) => kinds[i] === kind));
      check(key && sequence!.length === 1 && picture!.length === 1);
      this.headers = { sequence: Buffer.from(sequence![0]!), picture: Buffer.from(picture![0]!) };
    }
    const wait = number - index + (lead ?? 0);
    check(number >= 0 && wait >= 0 && !this.shown.has(number));
    this.shown.add(number);
    if (key) this.keys.push(index + 1);
    const size = parts.reduce((sum, part) => sum + part.length, 0);
    this.late.push(wait * ticks);
    this.sizes.push(size);
    this.bytes += size;
    return { parts, size, key };
  }

  /** Every picture there is to show has come. */
  complete(count: number) {
    return this.sizes.length === count && Math.max(...this.shown) === count - 1;
  }

  private description() {
    const { width, height, scale, ticks } = this.format, { sequence: s, picture: p } = this.headers!;
    const { depth, square, full } = sequence(s, width, height);
    const size = (header: Buffer) => Buffer.from([header.length >> 8, header.length & 255]);
    const rate = Math.floor(this.bytes * 8 * scale / (this.sizes.length * ticks));
    return box("stsd", numbers([0, 1]), box("avc1",
      numbers([0, 1, 0, 0, 0, 0, width * 65536 + height, 0x480000, 0x480000, 0, 0x10000, 0, 0, 0, 0, 0, 0, 0, 24]), Buffer.from([255, 255]),
      box("avcC", Buffer.from([1, s[1]!, s[2]!, s[3]!, 255, 225]), size(s), s, Buffer.from([1]), size(p), p, Buffer.from(depth ?? [])),
      box("colr", Buffer.from("nclx"), Buffer.from([0, 1, 0, 1, 0, 1, full << 7])),
      ...square ? [box("pasp", numbers([1, 1]))] : [], box("btrt", numbers([0, rate, rate]))));
  }

  private track(duration: number, edits: Buffer[], tables: Buffer[]) {
    const { width, height, scale } = this.format;
    return box("trak", box("tkhd", numbers([3, 0, 0, 1, 0, duration, 0, 0, 0, 0, ...MATRIX, width * 65536, height * 65536])), ...edits,
      box("mdia", box("mdhd", numbers([0, 0, 0, scale, duration, 0x55c40000])),
        box("hdlr", numbers([0, 0]), Buffer.from("vide\0\0\0\0\0\0\0\0\0\0\0\0VideoHandler\0", "latin1")),
        box("minf", box("vmhd", numbers([1, 0, 0])), box("dinf", box("dref", numbers([0, 1]), box("url ", numbers([1])))),
          box("stbl", this.description(), ...tables))));
  }

  private movie(duration: number, ...boxes: Buffer[]) {
    return box("moov", box("mvhd", numbers([0, 0, 0, this.format.scale, duration, 0x10000, 0x1000000, 0, 0, ...MATRIX, 0, 0, 0, 0, 0, 0, 2])), ...boxes);
  }

  /** The index of a movie whose first picture lies at `from`. */
  index(from: number) {
    const { ticks, lead = 0 } = this.format, duration = this.sizes.length * ticks;
    const counts: number[] = [], offsets: number[] = [];
    let at = 0, held = Infinity;
    for (const size of this.sizes) {
      if (held + size < CHUNK) counts[counts.length - 1]!++;
      else { counts.push(1); offsets.push(at); held = 0; }
      held += size;
      at += size;
    }
    const [runs, places] = chunkTables(counts, offsets, from);
    return this.movie(duration, this.track(duration, [box("edts", table("elst", [duration, lead * ticks, 0x10000], 3))], [
      table("stts", [this.sizes.length, ticks], 2),
      ...this.keys.length < this.sizes.length ? [table("stss", this.keys, 1)] : [],
      ...this.late.some(wait => wait) ? [table("ctts", runLengths(this.late), 2)] : [],
      runs!, box("stsz", numbers([0, 0, this.sizes.length]), numbers(this.sizes)), places!]));
  }

  /** The start of a movie whose pictures follow as fragments. */
  opening() {
    return Buffer.concat([FILE_TYPE, this.movie(0, this.track(0, [], [table("stts", [], 2), table("stsc", [], 3), box("stsz", numbers([0, 0, 0])), table("stco", [], 1)]),
      box("mvex", box("trex", numbers([0, 1, 1, 0, 0, 0]))))]);
  }

  /** The newest picture as a fragment. */
  fragment({ parts, size, key }: ReturnType<AvcTrack["add"]>) {
    const { ticks } = this.format, count = this.sizes.length;
    const head = (at: number) => box("moof", box("mfhd", numbers([0, count])), box("traf", box("tfhd", numbers([0x20000, 1])),
      box("tfdt", numbers([0, (count - 1) * ticks])), box("trun", numbers([0x701, 1, at, ticks, size, key ? 0x2000000 : 0x1010000]))));
    return Buffer.concat([head(head(0).length + 8), numbers([size + 8]), Buffer.from("mdat"), ...parts]);
  }
}

async function put(file: FileHandle, buffers: Buffer[], at: number) {
  const bytes = Buffer.concat(buffers);
  check((await file.write(bytes, 0, bytes.length, at)).bytesWritten === bytes.length);
}

/**
 * Write `pictures`, each one access unit behind start codes and the first a keyframe with its headers, with the index
 * first. An error leaves a partial file, as FFmpeg does.
 */
export async function writeAvcMovie(output: string, pictures: AsyncIterable<Buffer>, opts: AvcMovieOptions): Promise<void> {
  const { count, live, hold = HOLD } = opts, track = new AvcTrack(opts, opts.first);
  // Room for the largest index `count` pictures can need, for a movie that is written while it grows.
  const start = FILE_TYPE.length + 1024 + 32 * count, head = () => [numbers([at + 8]), Buffer.from("mdat")];
  let file: FileHandle | undefined, held: Buffer[] = [], waiting = 0, at = 0, writing: Promise<void> | undefined;
  try {
    for await (const record of pictures) {
      const picture = track.add(record);
      live?.(track.sizes.length > 1 ? track.fragment(picture) : Buffer.concat([track.opening(), track.fragment(picture)]));
      held.push(...picture.parts);
      waiting += picture.size;
      at += picture.size;
      if (waiting < hold) continue;
      // One write runs beside the encoder. A second waits, so a slow disk holds the encoder back.
      await writing;
      file ??= await open(output, "w");
      writing = put(file, held, start + at - waiting);
      writing.catch(() => undefined);
      held = [];
      waiting = 0;
    }
    check(track.complete(count) && at < 2 ** 32 - 8);
    await writing;
    if (file) {
      if (held.length) await put(file, held, start + at - waiting);
      const index = track.index(start), gap = start - 8 - FILE_TYPE.length - index.length;
      await put(file, [FILE_TYPE, index, box("free", Buffer.alloc(gap - 8)), ...head()], 0);
    } else {
      const index = track.index(FILE_TYPE.length + track.index(0).length + 8);
      file = await open(output, "w");
      await put(file, [FILE_TYPE, index, ...head(), ...held], 0);
    }
  } finally {
    await writing?.catch(() => undefined);
    await file?.close();
  }
}
