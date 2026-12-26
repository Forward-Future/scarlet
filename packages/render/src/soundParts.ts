/**
 * One AAC soundtrack from several encoders at once. FFmpeg's AAC encoder uses one core, and a 23-minute edit took it
 * half a minute after the picture was ready.
 *
 * Each part starts a few seconds before the one ahead of it ends, on the same 1,024-sample grid, so both encode the
 * same sound for a while. An AAC packet plays half over the one before it, so a part may only take over where the two
 * fit. It does so right after a packet that came out the same in both, byte for byte: up to there the sound is what the
 * first encoder made, from there on what the second one made, and no decoder can tell that they were two.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { runFfmpeg } from "./exec.js";
import { box, check, chunkTables, has, having, numbers, readMovie, runLengths, table, type Movie } from "./joinMovies.js";
import { renderBatch } from "./segmentUtils.js";

/** Samples in an AAC packet. The first packet only primes the decoder. */
const FRAME = 1024;
/** Seconds of the soundtrack in a part. */
const PART_SECONDS = 30;
/** Shorter soundtracks take one encoder about three seconds. */
export const MIN_PARTS_SECONDS = 4 * PART_SECONDS;
/** Packets an encoder is given to settle its rate before anything it made may be used: two seconds. */
const SETTLE = 94;
/** How far a part runs on into the next: four more seconds in which to find a packet that both made. */
const OVERLAP = 3 * SETTLE;
/** Packets between two entries of the file's index, about a second. */
const INDEXED = 47;

/** FFmpeg's input and filter for the samples from `from` up to `to`, once they are there. `name` is free for a file of its own. */
export type SoundPart = (from: number, to: number, name: string, signal: AbortSignal) => Promise<{ input: string[]; filter: string }>;

export interface PartsOptions {
  part: SoundPart;
  samples: number;
  sampleRate: number;
  channels: number;
  bitrate: string;
  workers: number;
  dir: string;
  output: string;
  ffmpegPath?: string;
  signal?: AbortSignal;
}

/** Packets `from` up to `to` of the soundtrack, some of them only to overlap a neighbour. */
interface Part { from: number; to: number; movie?: Movie }

const bytes = (movie: Movie, from: number, to: number) => movie.sizes.subarray(from, to).reduce((sum, n) => sum + n, 0);

async function read(movie: Movie, from: number, to: number) {
  const data = Buffer.allocUnsafe(bytes(movie, from, to)), file = await open(movie.file);
  try {
    check((await file.read(data, 0, data.length, movie.start + bytes(movie, 0, from))).bytesRead === data.length);
  } finally { await file.close(); }
  return data;
}

/** The packet `next` takes over at: the one after the last that both made alike, once `next` has settled. */
async function findJoin(before: Part, next: Part): Promise<number | undefined> {
  const from = next.from + SETTLE, to = Math.min(before.to, next.to);
  if (from >= to) return undefined;
  const a = before.movie!, b = next.movie!;
  const [one, two] = await Promise.all([read(a, from - before.from, to - before.from), read(b, from - next.from, to - next.from)]);
  let join: number | undefined;
  for (let packet = from, i = 0, j = 0; packet < to; packet++) {
    const m = a.sizes[packet - before.from]!, n = b.sizes[packet - next.from]!;
    if (m === n && one.compare(two, j, j + n, i, i + m) === 0) join = packet + 1;
    i += m; j += n;
  }
  return join;
}

/**
 * Whether one encoder will be as quick, with `missing` of the first `tested` of `joins` without a packet in common.
 * Dense stereo sound may never have one, which the first few joins show. Music lacks one at a third or half of them, and
 * is still sooner done in parts. So it goes by the share so far, and a long soundtrack is allowed a hard stretch. Not
 * with two encoders: they make up for little that is encoded twice.
 */
export const tooFewJoins = (missing: number, tested: number, joins: number, workers: number) =>
  missing >= 1 + tested / 2 + (workers > 2 ? Math.floor(joins / 20) : 0);
class NoSafeJoin extends Error {}

/** Encode the packets of `p`, or stop when `signal` says so. `format` is how they are written to `file`. */
async function encodePackets(p: Part, name: string, file: string, format: string[],
  { part, samples, sampleRate, channels, bitrate, ffmpegPath }: Omit<PartsOptions, "workers">, signal: AbortSignal) {
  const { input, filter } = await part(p.from * FRAME, Math.min(samples, (p.to - 1) * FRAME), name, signal);
  await runFfmpeg(["-y", "-xerror", ...input, "-map", "0:a:0", "-map_chapters", "-1", "-af", filter, "-c:a", "aac", "-b:a", bitrate,
    "-ar", String(sampleRate), "-ac", String(channels), ...format, file], { ffmpegPath, signal });
}

async function encodeMovie(p: Part, name: string, opts: Omit<PartsOptions, "workers">, signal: AbortSignal): Promise<Movie> {
  const file = path.join(opts.dir, `${name}.m4a`);
  await encodePackets(p, name, file, ["-movie_timescale", String(opts.sampleRate)], opts, signal);
  const movie = await readMovie(file, true);
  check(movie.sizes.length === p.to - p.from && movie.scale === opts.sampleRate && movie.skip === FRAME
    && movie.ticks.every((n, i) => n === FRAME || i === movie.ticks.length - 1));
  return movie;
}

/** The AAC packets in a file that FFmpeg may still be writing, as many as are there, each without the header that says how long it is. */
async function* growingPackets(name: string, ended: () => boolean, signal: AbortSignal) {
  const file = await open(name), chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (let rest = Buffer.alloc(0), last = false; !last;) {
      // Asked before reading, since the end can be written in between.
      last = ended();
      const { bytesRead } = await file.read(chunk, 0, chunk.length);
      let at = 0;
      const packets: Buffer[] = [];
      rest = Buffer.concat([rest, chunk.subarray(0, bytesRead)]);
      while (rest.length >= at + 7) {
        // One packet behind each header, and no checksum.
        check(rest.readUInt16BE(at) >>> 4 === 0xfff && rest[at + 1]! & 1 && !(rest[at + 6]! & 3));
        const size = (rest.readUInt32BE(at + 3) >>> 13) & 0x1fff;
        check(size > 7);
        if (rest.length < at + size) break;
        packets.push(rest.subarray(at + 7, at += size));
      }
      yield packets;
      rest = rest.subarray(at);
      if (bytesRead) last = false;
      else if (!last) await delay(25, undefined, { signal });
      else check(!rest.length);
    }
  } finally { await file.close(); }
}

/**
 * `encodeInParts` for two encoders, which make up for little that is encoded twice. One starts at the beginning and the
 * other in the middle. The first goes on past the middle until it makes a packet that the second made too, once that one
 * had as long to settle as a part has. If it never does, it has encoded the whole by itself, no later than it would have
 * alone. Says how many encodes are in `output`.
 */
export async function encodeInTwo(opts: Omit<PartsOptions, "workers">): Promise<number> {
  const { samples, sampleRate, dir, output, signal } = opts;
  const total = Math.ceil(samples / FRAME) + 1, middle = Math.round(total / 2);
  const growing = path.join(dir, "part-0.aac"), kept = path.join(dir, "part-0.raw");
  const enough = new AbortController(), sizes: number[] = [];
  let ended = false, later!: Movie, join: number | undefined;
  await renderBatch(2, 2, signal, async (i, signal) => {
    if (!i) {
      try {
        await encodePackets({ from: 0, to: total }, "part-0", growing, ["-f", "adts"], opts, AbortSignal.any([signal, enough.signal]));
        ended = true;
      } catch (error) {
        if (!enough.signal.aborted || signal.aborted) throw error;
      }
      return;
    }
    later = await encodeMovie({ from: middle, to: total }, "part-1", opts, signal);
    await pipeline(async function* () {
      for await (const packets of growingPackets(growing, () => ended, signal)) {
        for (const [i, packet] of packets.entries()) {
          const n = sizes.push(packet.length) - 1 - middle;
          if (n < OVERLAP || later.sizes[n] !== packet.length || !packet.equals(await read(later, n, n + 1))) continue;
          join = middle + n + 1;
          yield Buffer.concat(packets.slice(0, i + 1));
          return;
        }
        yield Buffer.concat(packets);
      }
    }, createWriteStream(kept), { signal });
    enough.abort();
  });
  const until = join ?? total;
  check(sizes.length === until);
  const ticks = new Uint32Array(until).fill(FRAME);
  if (until === total) ticks[total - 1] = later.ticks.at(-1)!;
  const parts = [{ movie: { ...later, file: kept, start: 0, sizes: Uint32Array.from(sizes), ticks }, from: 0, to: until }];
  if (until < total) parts.push({ movie: later, from: until - middle, to: total - middle });
  await writeParts(parts, samples, sampleRate, output, signal, later);
  return parts.length;
}

/**
 * Encode `samples` of sound into `output`, an M4A as FFmpeg writes one: the same packets at the same times, with the
 * same priming. Says how many encodes it was joined from, or 0 where they had too little in common. What it writes doesn't
 * depend on `workers`, only how soon it gives up. Throws when an encoder fails or writes something unexpected.
 */
export async function encodeInParts({ workers, ...opts }: PartsOptions): Promise<number> {
  const { samples, sampleRate, output, signal } = opts;
  const total = Math.ceil(samples / FRAME) + 1, length = Math.round(PART_SECONDS * sampleRate / FRAME);
  const count = Math.max(1, Math.round(total / length));
  let parts: Part[] = Array.from({ length: count }, (_, i) => ({ from: i * length, to: i + 1 < count ? (i + 1) * length + OVERLAP : total }));
  // The last part can be shorter than an overlap.
  for (const p of parts) p.to = Math.min(p.to, total);
  let missing = 0, tested = 0, encodes = 0;

  for (;;) {
    const joins: (Promise<number | undefined> | undefined)[] = [], all = parts;
    const waiting = all.filter(p => !p.movie);
    // Judged from the start on, whichever is found first, so that the same sound always goes the same way.
    const results: boolean[] = [], order = all.flatMap((p, n) => n + 1 < all.length && !(p.movie && all[n + 1]!.movie) ? [n] : []);
    try {
      await renderBatch(waiting.length, workers, signal, async (i, signal) => {
        waiting[i]!.movie = await encodeMovie(waiting[i]!, `part-${encodes++}`, opts, signal);
        const at = all.indexOf(waiting[i]!);
        for (const n of [at - 1, at]) {
          if (joins[n] || !all[n]?.movie || !all[n + 1]?.movie) continue;
          results[n] = await (joins[n] = findJoin(all[n]!, all[n + 1]!)) !== undefined;
          while (order.length && results[order[0]!] !== undefined) {
            if (!results[order.shift()!]) missing++;
            if (tooFewJoins(missing, ++tested, count - 1, workers)) throw new NoSafeJoin();
          }
        }
      });
    } catch (error) {
      if (error instanceof NoSafeJoin) return 0;
      throw error;
    }
    const found = await Promise.all(Array.from({ length: all.length - 1 }, (_, n) => joins[n] ?? findJoin(all[n]!, all[n + 1]!)));
    if (found.every(join => join !== undefined)) {
      const cuts = [0, ...found, total];
      await writeParts(all.map((p, i) => ({ movie: p.movie!, from: cuts[i]! - p.from, to: cuts[i + 1]! - p.from })), samples, sampleRate, output, signal);
      return all.length;
    }
    // Two parts with nothing in common are encoded again as one, with no join between them.
    parts = [all[0]!];
    for (const [n, join] of found.entries()) {
      if (join === undefined) parts.push({ from: parts.pop()!.from, to: all[n + 1]!.to });
      else parts.push(all[n + 1]!);
    }
  }
}

/** Where a sound's description says its highest and its average bit rate, as FFmpeg writes one. Each part measured its own. */
const HIGHEST = 82, AVERAGE = 86;
function sayRates(stsd: Buffer, highest: number, average: number) {
  check(stsd.length >= 90 && stsd.toString("latin1", 56, 60) === "esds" && stsd[64] === 3 && stsd[72] === 4);
  return having(stsd, { [HIGHEST]: highest, [AVERAGE]: average });
}

/** Write packets `from` up to `to` of each movie as one, with the index first. It is described as FFmpeg described `first`. */
async function writeParts(parts: { movie: Movie; from: number; to: number }[], samples: number, sampleRate: number, output: string, signal?: AbortSignal, first = parts[0]!.movie) {
  const sizes: number[] = [], ticks: number[] = [];
  // Every part is the same encoder's, with the same settings. Only the measured rates may differ.
  const format = sayRates(first.stbl("stsd"), 0, 0);
  let highest = 0;
  for (const { movie, from, to } of parts) {
    check(0 <= from && from < to && to <= movie.sizes.length);
    const stsd = movie.stbl("stsd");
    check(sayRates(stsd, 0, 0).equals(format));
    highest = Math.max(highest, stsd.readUInt32BE(HIGHEST));
    for (let i = from; i < to; i++) { sizes.push(movie.sizes[i]!); ticks.push(movie.ticks[i]!); }
  }
  const counts: number[] = [], offsets: number[] = [];
  let size = 0;
  for (const [i, n] of sizes.entries()) {
    if (i % INDEXED === 0) { counts.push(0); offsets.push(size); }
    counts[counts.length - 1]!++;
    size += n;
  }
  const lasts = ticks.reduce((sum, n) => sum + n, 0), { stbl, minf, mdia } = first;
  check(lasts === samples + FRAME && size < 2 ** 31);
  // Which packets need the one before them to be decoded: all of them.
  const groups = has(stbl, "sbgp"), described = has(stbl, "sgpd");
  check(!groups || (groups.length === 28 && groups.readUInt32BE(16) === 1 && groups.readUInt32BE(20) === first.sizes.length));
  const index = (start: number) => box("moov",
    having(first.mvhd, { 24: samples }),
    box("trak", having(first.tkhd, { 28: samples }), box("edts", table("elst", [samples, FRAME, 0x10000], 3)),
      box("mdia", having(mdia("mdhd"), { 24: lasts }), mdia("hdlr"),
        box("minf", minf("smhd"), minf("dinf"), box("stbl", sayRates(format, highest, Math.round(size * 8 * sampleRate / lasts)),
          table("stts", runLengths(ticks), 2), ...chunkTables(counts, offsets, start), box("stsz", numbers([0, 0, sizes.length]), numbers(sizes)),
          ...(groups && described ? [described, having(groups, { 20: sizes.length })] : []))))));
  const start = first.ftyp.length + index(0).length + 8;
  const file = createWriteStream(output);
  await pipeline(async function* () {
    yield first.ftyp;
    yield index(start);
    yield Buffer.concat([numbers([size + 8]), Buffer.from("mdat", "latin1")]);
    for (const { movie, from, to } of parts) {
      const at = movie.start + bytes(movie, 0, from);
      yield* createReadStream(movie.file, { start: at, end: at + bytes(movie, from, to) - 1 });
    }
  }, file, { signal });
  check(file.bytesWritten === start + size);
}
