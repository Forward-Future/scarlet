import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, unlink, type FileHandle } from "node:fs/promises";

// Only the flat, self-contained, single-track QuickTime movies written by Scarlet's ProRes encoder.
// Bound both metadata and scratch space independently of the movie's length.
const MAX_MOOV = 8 * 1024 * 1024;
const MAX_PACKET = 32 * 1024 * 1024;
const MAX_SAMPLES = 250_000;

class UnsupportedMovie extends Error {}
function check(ok: unknown): asserts ok {
  if (!ok) throw new UnsupportedMovie();
}

async function read(file: FileHandle, data: Buffer, position: number) {
  for (let at = 0; at < data.length;) {
    const { bytesRead } = await file.read(data, at, data.length - at, position + at);
    check(bytesRead > 0);
    at += bytesRead;
  }
}

async function write(file: FileHandle, data: Buffer, position: number) {
  for (let at = 0; at < data.length;) {
    const { bytesWritten } = await file.write(data, at, data.length - at, position + at);
    if (!bytesWritten) throw new Error("Could not write the compacted graphic.");
    at += bytesWritten;
  }
}

interface Box { start: number; end: number }

function children(data: Buffer, parent: Box) {
  const boxes = new Map<string, Box>();
  for (let start = parent.start + 8; start < parent.end;) {
    check(start + 8 <= parent.end);
    const end = start + data.readUInt32BE(start);
    const name = data.toString("latin1", start + 4, start + 8);
    check(end >= start + 8 && end <= parent.end && !boxes.has(name) && boxes.size < 64);
    boxes.set(name, { start, end });
    start = end;
  }
  return (name: string, minSize = 8) => {
    const box = boxes.get(name);
    check(box && box.end - box.start >= minSize);
    return box;
  };
}

function tables(moov: Buffer, mediaStart: number, mediaEnd: number, expected?: Float64Array) {
  const root = { start: 0, end: moov.length };
  check(moov.readUInt32BE(0) === moov.length && moov.toString("latin1", 4, 8) === "moov");
  const trak = children(moov, root)("trak");
  const mdia = children(moov, trak)("mdia");
  const media = children(moov, mdia);
  const handler = media("hdlr", 20);
  check(moov.toString("latin1", handler.start + 16, handler.start + 20) === "vide");
  const minf = media("minf");
  const info = children(moov, minf);
  const ref = children(moov, info("dinf"))("dref", 28);
  check(moov.readUInt32BE(ref.start + 12) === 1 && moov.toString("latin1", ref.start + 20, ref.start + 24) === "url " &&
    moov.readUInt32BE(ref.start + 24) === 1);
  const stbl = info("stbl");
  const sample = children(moov, stbl);
  const desc = sample("stsd", 32);
  const codec = moov.toString("latin1", desc.start + 20, desc.start + 24);
  check((codec === "ap4h" || codec === "ap4x") && moov.readUInt32BE(desc.start + 12) === 1 &&
    moov.readUInt16BE(desc.start + 30) === 1);
  const stts = sample("stts", 24);
  const stsc = sample("stsc", 28);
  const stsz = sample("stsz", 20);
  // The encoder writes these five tables in order. Refuse additional offset-bearing tables.
  check(desc.start === stbl.start + 8 && desc.end === stts.start && stts.end === stsc.start && stsc.end === stsz.start);
  const offsetType = moov.toString("latin1", stsz.end + 4, stsz.end + 8);
  check(offsetType === "stco" || offsetType === "co64");
  const offsets = sample(offsetType, 16);
  check(offsets.start === stsz.end && offsets.end === stbl.end);
  const width = offsetType === "co64" ? 8 : 4;
  const count = moov.readUInt32BE(stsz.start + 16);
  const fixed = moov.readUInt32BE(stsz.start + 12);
  check(count > 1 && count <= MAX_SAMPLES && stsz.end - stsz.start === 20 + (fixed ? 0 : 4 * count));
  const runs = moov.readUInt32BE(stts.start + 12);
  check(stts.end - stts.start === 16 + 8 * runs);
  let timed = 0;
  for (let i = 0; i < runs; i++) timed += moov.readUInt32BE(stts.start + 16 + 8 * i);
  check(timed === count);
  const sizes = new Uint32Array(count);
  let largest = 0, possible = 0;
  for (let i = 0; i < count; i++) {
    const size = fixed || moov.readUInt32BE(stsz.start + 20 + i * 4);
    check(size > 0 && size <= MAX_PACKET);
    sizes[i] = size;
    largest = Math.max(largest, size);
    if (i && sizes[i - 1] === size) possible += size;
  }

  // Expand the source's sample-to-chunk runs. Only accept packets packed contiguously in decode order.
  // For the output, check every logical sample against the offsets chosen during the byte comparisons.
  const chunks = moov.readUInt32BE(offsets.start + 12);
  const entries = moov.readUInt32BE(stsc.start + 12);
  check(chunks > 0 && chunks <= count && offsets.end - offsets.start === 16 + chunks * width &&
    entries > 0 && entries <= chunks && stsc.end - stsc.start === 16 + entries * 12);
  let packet = 0, next = mediaStart;
  for (let i = 0; i < entries; i++) {
    const row = stsc.start + 16 + i * 12;
    const first = moov.readUInt32BE(row);
    const limit = i + 1 === entries ? chunks + 1 : moov.readUInt32BE(row + 12);
    const perChunk = moov.readUInt32BE(row + 4);
    check((i ? first > 1 : first === 1) && first < limit && limit <= chunks + 1 && perChunk > 0 && moov.readUInt32BE(row + 8) === 1);
    for (let c = first; c < limit; c++) {
      const where = offsets.start + 16 + (c - 1) * width;
      let pos = width === 4 ? moov.readUInt32BE(where) : Number(moov.readBigUInt64BE(where));
      check(packet + perChunk <= count);
      for (let j = 0; j < perChunk; j++, packet++) {
        check(pos === (expected ? expected[packet] : next));
        pos += sizes[packet]!;
        next = pos;
      }
    }
  }
  check(packet === count && next === mediaEnd);
  return { sizes, largest, possible, width, stsc, stsz, offsets, parents: [root, trak, mdia, minf, stbl] };
}

async function movie(file: FileHandle, size: number) {
  check(Number.isSafeInteger(size) && size > 40);
  const head = Buffer.allocUnsafe(Math.min(4096, size));
  await read(file, head, 0);
  check(head.toString("latin1", 4, 12) === "ftypqt  ");
  let mdat = head.readUInt32BE(0);
  check(mdat >= 12);
  while (true) {
    check(mdat + 16 <= head.length);
    const type = head.toString("latin1", mdat + 4, mdat + 8);
    if (type === "mdat") break;
    const length = head.readUInt32BE(mdat);
    check((type === "wide" || type === "free") && length >= 8);
    mdat += length;
  }
  const length = head.readUInt32BE(mdat);
  const start = mdat + (length === 1 ? 16 : 8);
  const end = mdat + (length === 1 ? Number(head.readBigUInt64BE(mdat + 8)) : length);
  check(end > start && size - end >= 8 && size - end <= MAX_MOOV);
  const moov = Buffer.allocUnsafe(size - end);
  await read(file, moov, end);
  return { head: head.subarray(0, start), mdat, moov, start, end, ...tables(moov, start, end) };
}

type Movie = Awaited<ReturnType<typeof movie>>;

function remap(input: Movie, positions: Float64Array, end: number) {
  const { moov, head, mdat, stsc, stsz, offsets, parents } = input;
  if (input.start === mdat + 16) head.writeBigUInt64BE(BigInt(end - mdat), mdat + 8);
  else head.writeUInt32BE(end - mdat, mdat);
  // One independently addressable chunk per sample. Reusing an offset preserves the entire presentation
  // clock, including seeks into a hold, without encoding the picture again or modifying the sample sizes.
  const mapping = Buffer.from(moov.subarray(stsc.start, stsc.start + 28));
  mapping.writeUInt32BE(28, 0);
  mapping.writeUInt32BE(1, 12);
  mapping.writeUInt32BE(1, 20);
  const width = input.width === 8 || positions.at(-1)! > 0xffffffff ? 8 : 4;
  const chunks = Buffer.alloc(16 + positions.length * width);
  chunks.writeUInt32BE(chunks.length);
  chunks.write(width === 8 ? "co64" : "stco", 4);
  chunks.writeUInt32BE(positions.length, 12);
  for (let i = 0; i < positions.length; i++) {
    if (width === 8) chunks.writeBigUInt64BE(BigInt(positions[i]!), 16 + 8 * i);
    else chunks.writeUInt32BE(positions[i]!, 16 + 4 * i);
  }
  const result = Buffer.concat([moov.subarray(0, stsc.start), mapping, moov.subarray(stsz.start, stsz.end), chunks, moov.subarray(offsets.end)]);
  for (const box of parents) result.writeUInt32BE(box.end - box.start + result.length - moov.length, box.start);
  tables(result, input.start, end, positions);
  return result;
}

interface CompactOptions {
  signal?: AbortSignal;
  /** Require the original file to match its recorded SHA-256 before accepting a replacement. */
  sourceHash?: string;
  /** SHA-256 of the entire synced and verified output, only on success. */
  onHash?: (hex: string) => void;
}

async function compact(input: Movie, source: FileHandle, output: FileHandle, { signal, sourceHash }: CompactOptions) {
  const { sizes, start, largest, head } = input;
  const positions = new Float64Array(sizes.length);
  let previous = Buffer.allocUnsafe(largest), current = Buffer.allocUnsafe(largest);
  let from = start, to = start;
  const original = sourceHash === undefined ? undefined : createHash("sha256").update(head);
  const hash = createHash("sha256");
  for (let i = 0; i < sizes.length; i++) {
    signal?.throwIfAborted();
    const packet = current.subarray(0, sizes[i]!);
    await read(source, packet, from);
    original?.update(packet);
    from += packet.length;
    if (i && sizes[i] === sizes[i - 1] && packet.equals(previous.subarray(0, packet.length))) {
      positions[i] = positions[i - 1]!;
    } else {
      positions[i] = to;
      await write(output, packet, to);
      hash.update(packet);
      to += packet.length;
      [previous, current] = [current, previous];
    }
  }
  if (original && original.update(input.moov).digest("hex") !== sourceHash) return false;
  if (to === input.end) return false;
  const metadata = remap(input, positions, to);
  if (to + metadata.length >= input.end + input.moov.length) return false;
  await write(output, head, 0);
  await write(output, metadata, to);
  await output.sync();

  // Re-read the exact bytes from the new file before the caller can replace an existing graphic.
  check((await output.stat()).size === to + metadata.length);
  const verify = createHash("sha256");
  const scratch = Buffer.allocUnsafe(Math.max(1024 * 1024, metadata.length));
  await read(output, scratch.subarray(0, start), 0);
  check(scratch.subarray(0, start).equals(head));
  const whole = createHash("sha256").update(head);
  for (let at = start; at < to; at += scratch.length) {
    signal?.throwIfAborted();
    const data = scratch.subarray(0, Math.min(to - at, scratch.length));
    await read(output, data, at);
    verify.update(data);
    whole.update(data);
  }
  await read(output, scratch.subarray(0, metadata.length), to);
  check(scratch.subarray(0, metadata.length).equals(metadata) && verify.digest().equals(hash.digest()));
  return whole.update(metadata).digest("hex");
}

/** Write a verified, smaller ProRes graphic to a new path. Leave the original and any existing destination alone. */
export async function compactGraphicMovie(source: string, destination: string, options: CompactOptions = {}): Promise<boolean> {
  const { signal, onHash } = options;
  signal?.throwIfAborted();
  const before = await lstat(source);
  if (!before.isFile()) return false;
  let created: Stats | undefined, keep = false;
  const ownsDestination = async () => {
    const now = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return created && now && now.dev === created.dev && now.ino === created.ino;
  };
  try {
    const file = await open(source, "r");
    let verified: string | false;
    try {
      const input = await movie(file, before.size);
      if (!input.possible) return false;
      signal?.throwIfAborted();
      const output = await open(destination, "wx+", 0o600);
      try {
        created = await output.stat();
        verified = await compact(input, file, output, options);
      } finally {
        await output.close();
      }
    } finally {
      await file.close();
    }
    if (!verified || !await ownsDestination()) return false;
    const after = await lstat(source);
    signal?.throwIfAborted();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) return false;
    onHash?.(verified);
    keep = true;
    return true;
  } catch (error) {
    if (error instanceof UnsupportedMovie) return false;
    throw error;
  } finally {
    if (created && !keep && await ownsDestination()) await unlink(destination);
  }
}
