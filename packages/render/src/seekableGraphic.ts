import { createHash, type Hash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, unlink, type FileHandle } from "node:fs/promises";
import * as zlib from "node:zlib";

// Zstandard seekable format, with a checksum in both the frame and its table entry.
// https://github.com/facebook/zstd/blob/dev/contrib/seekable_format/zstd_seekable_compression_format.md
const BLOCK = 4 * 1024 * 1024;
const MAX_PACKED = BLOCK + 64 * 1024;
const MAX_BLOCKS = 262_144; // 1 TiB, and at most 3 MiB of untrusted seek table entries
const TABLE_MAGIC = 0x184d2a5e;
const FOOTER_MAGIC = 0x8f92eab1;
const ENTRY = 12, HEADER = 8, FOOTER = 9;

export function seekableGraphicsSupported(): boolean {
  const c = zlib.constants;
  return typeof zlib.zstdCompress === "function" && typeof zlib.zstdDecompress === "function" &&
    [c.ZSTD_c_compressionLevel, c.ZSTD_c_checksumFlag, c.ZSTD_d_windowLogMax].every(Number.isInteger);
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid or damaged seekable graphic.");
}

async function readAt(file: FileHandle, position: number, length: number) {
  const data = Buffer.allocUnsafe(length);
  for (let at = 0; at < length;) {
    const { bytesRead } = await file.read(data, at, length - at, position + at);
    check(bytesRead > 0);
    at += bytesRead;
  }
  return data;
}

async function writeAt(file: FileHandle, position: number, data: Buffer) {
  for (let at = 0; at < data.length;) {
    const { bytesWritten } = await file.write(data, at, data.length - at, position + at);
    if (!bytesWritten) throw new Error("Could not write the graphic.");
    at += bytesWritten;
  }
}

function encode(data: Buffer) {
  const c = zlib.constants;
  return new Promise<Buffer>((resolve, reject) => zlib.zstdCompress(data, {
    params: { [c.ZSTD_c_compressionLevel]: 3, [c.ZSTD_c_checksumFlag]: 1 },
    pledgedSrcSize: data.length, chunkSize: 256 * 1024, maxOutputLength: MAX_PACKED,
  }, (error, bytes) => error ? reject(error) : resolve(bytes)));
}

// The native decoder may accept trailing bytes or several concatenated frames. Require exactly one
// checksummed, dictionary-free frame in each entry and reject oversized windows before decoding.
function checkFrame(frame: Buffer, size: number, checksum: number) {
  check(frame.length >= 13 && frame.readUInt32LE(0) === 0xfd2fb528 && frame.readUInt32LE(frame.length - 4) === checksum);
  const flags = frame[4]!;
  check((flags & 0x1f) === 4);
  const single = (flags & 32) !== 0;
  let at = 5;
  if (!single) check(frame[at++]! <= 96); // window <= 2^22
  const length = [single ? 1 : 0, 2, 4, 8][flags >> 6]!;
  check(at + length + 7 <= frame.length);
  if (length) {
    const stated = length === 8 ? Number(frame.readBigUInt64LE(at)) : frame.readUIntLE(at, length);
    check(stated + (length === 2 ? 256 : 0) === size);
    at += length;
  }
  for (let n = 0; ; n++) {
    check(at + 7 <= frame.length && n < 4096);
    const header = frame.readUIntLE(at, 3);
    const type = (header >> 1) & 3;
    const bytes = header >> 3;
    check(type !== 3 && bytes <= 128 * 1024);
    at += 3 + (type === 1 ? 1 : bytes);
    if (header & 1) break;
  }
  check(at + 4 === frame.length);
}

async function indexOf(file: FileHandle) {
  const { size: packedSize } = await file.stat();
  check(Number.isSafeInteger(packedSize) && packedSize >= HEADER + ENTRY + FOOTER + 13);
  const footer = await readAt(file, packedSize - FOOTER, FOOTER);
  const count = footer.readUInt32LE(0);
  check(footer.readUInt32LE(5) === FOOTER_MAGIC && (footer[4]! & 0xfc) === 0x80 && count > 0 && count <= MAX_BLOCKS);
  const bytes = HEADER + count * ENTRY + FOOTER;
  const start = packedSize - bytes;
  check(start >= 13 * count);
  const table = await readAt(file, start, bytes);
  check(table.readUInt32LE(0) === TABLE_MAGIC && table.readUInt32LE(4) === bytes - HEADER && table.subarray(-FOOTER).equals(footer));
  const offsets = new Float64Array(count);
  let position = 0, size = 0;
  for (let i = 0; i < count; i++) {
    const at = HEADER + i * ENTRY;
    const compressed = table.readUInt32LE(at), original = table.readUInt32LE(at + 4);
    check(compressed >= 13 && compressed <= MAX_PACKED && position + compressed <= start);
    check(original > 0 && original <= BLOCK && (i === count - 1 || original === BLOCK));
    offsets[i] = position;
    position += compressed;
    size += original;
  }
  check(position === start);
  return { size, packedSize, table, offsets };
}

type Index = Awaited<ReturnType<typeof indexOf>>;

async function decode(file: FileHandle, index: Index, block: number, packed?: Hash) {
  const at = HEADER + block * ENTRY;
  const frame = await readAt(file, index.offsets[block]!, index.table.readUInt32LE(at));
  const length = index.table.readUInt32LE(at + 4);
  checkFrame(frame, length, index.table.readUInt32LE(at + 8));
  packed?.update(frame);
  const data = await new Promise<Buffer>((resolve, reject) => zlib.zstdDecompress(frame, {
    params: { [zlib.constants.ZSTD_d_windowLogMax]: 22 }, maxOutputLength: length, chunkSize: 256 * 1024,
  }, (error, bytes) => error ? reject(error) : resolve(bytes)));
  check(data.length === length);
  return data;
}

export interface SeekableGraphic {
  readonly size: number;
  readonly packedSize: number;
  /** End is exclusive. Use stream for reads over 16 MiB. */
  read(start: number, endExclusive: number, signal?: AbortSignal): Promise<Buffer>;
  stream(start?: number, endExclusive?: number, signal?: AbortSignal): AsyncGenerator<Buffer>;
  close(): Promise<void>;
}

// A caller may abandon a shared decode without cancelling another reader of the same frame.
function waitFor(data: Promise<Buffer>, signal?: AbortSignal) {
  if (!signal) return data;
  signal.throwIfAborted();
  return new Promise<Buffer>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    data.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

function reader(file: FileHandle, index: Index): SeekableGraphic {
  const { size, packedSize } = index;
  const hot = new Map<number, Buffer>();
  const pending = new Map<number, Promise<Buffer>>();
  // Concurrent requests can queue many seeks. Allocate space for just one in-flight decode at a time.
  let tail = Promise.resolve(), closed = false;
  function frame(i: number) {
    const cached = hot.get(i);
    if (cached) {
      hot.delete(i);
      hot.set(i, cached);
      return Promise.resolve(cached);
    }
    const shared = pending.get(i);
    if (shared) return shared;
    const work = tail.then(async () => {
      if (closed) throw new Error("Graphic reader closed.");
      const data = await decode(file, index, i);
      if (hot.size >= 2) hot.delete(hot.keys().next().value!);
      hot.set(i, data);
      return data;
    }).finally(() => pending.delete(i));
    pending.set(i, work);
    tail = work.then(() => {}, () => {});
    return work;
  }
  function range(start: number, end: number) {
    if (closed) throw new Error("Graphic reader closed.");
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > size) {
      throw new RangeError("Graphic range is out of bounds.");
    }
  }
  async function* slices(start: number, end: number, signal?: AbortSignal) {
    range(start, end);
    signal?.throwIfAborted();
    for (let at = start; at < end;) {
      signal?.throwIfAborted();
      if (closed) throw new Error("Graphic reader closed.");
      const data = await waitFor(frame(Math.floor(at / BLOCK)), signal);
      signal?.throwIfAborted();
      const part = data.subarray(at % BLOCK, at % BLOCK + end - at);
      yield part;
      at += part.length;
    }
  }
  return {
    size, packedSize,
    async read(start, end, signal) {
      range(start, end);
      signal?.throwIfAborted();
      if (end - start > 4 * BLOCK) throw new RangeError("Use streaming for graphic reads over 16 MiB.");
      const result = Buffer.allocUnsafe(end - start);
      let at = 0;
      for await (const part of slices(start, end, signal)) at += part.copy(result, at);
      return result;
    },
    async *stream(start = 0, end = size, signal) {
      for await (const part of slices(start, end, signal)) yield Buffer.from(part);
    },
    async close() {
      if (closed) return;
      closed = true;
      await tail;
      hot.clear();
      await file.close();
    },
  };
}

function unchanged(before: Stats, after: Stats) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function openInput(path: string) {
  const before = await lstat(path);
  check(before.isFile());
  const file = await open(path, "r");
  try {
    check(unchanged(before, await file.stat()));
    return { file, before };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function openSeekableGraphic(path: string, { signal }: { signal?: AbortSignal } = {}): Promise<SeekableGraphic> {
  signal?.throwIfAborted();
  if (!seekableGraphicsSupported()) throw new Error("Seekable graphics are unavailable on this runtime.");
  const { file } = await openInput(path);
  try {
    const index = await indexOf(file);
    signal?.throwIfAborted();
    return reader(file, index);
  } catch (error) {
    await file.close();
    throw error;
  }
}

interface Options {
  signal?: AbortSignal;
  /** Expected SHA-256 of the original movie, in either direction. */
  sourceHash?: string;
}

async function exclusive<T>(path: string, write: (out: FileHandle) => Promise<T | undefined>) {
  const out = await open(path, "wx+", 0o600);
  let owned: Stats | undefined, keep = false;
  const ours = async () => {
    const now = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    return owned && now && owned.dev === now.dev && owned.ino === now.ino;
  };
  try {
    let result;
    try {
      owned = await out.stat();
      result = await write(out);
    } finally {
      await out.close();
    }
    if (result !== undefined) {
      check(await ours());
      keep = true;
    }
    return result;
  } finally {
    if (!keep && await ours()) await unlink(path);
  }
}

export interface PackedGraphic {
  size: number;
  packedSize: number;
  hash: string;
  packedHash: string;
}

/** Stage a new archive only if it saves space. Read every synced frame back and verify both complete files. */
export async function packSeekableGraphic(source: string, destination: string, { signal, sourceHash }: Options = {}): Promise<PackedGraphic | undefined> {
  signal?.throwIfAborted();
  if (!seekableGraphicsSupported()) return;
  const { file, before } = await openInput(source);
  try {
    const size = before.size, count = Math.ceil(size / BLOCK);
    if (!count || count > MAX_BLOCKS) return;
    return await exclusive(destination, async out => {
      const original = createHash("sha256"), packed = createHash("sha256");
      const table = Buffer.alloc(HEADER + count * ENTRY + FOOTER);
      table.writeUInt32LE(TABLE_MAGIC);
      table.writeUInt32LE(table.length - HEADER, 4);
      table.writeUInt32LE(count, table.length - FOOTER);
      table[table.length - 5] = 0x80;
      table.writeUInt32LE(FOOTER_MAGIC, table.length - 4);
      let offset = 0;
      for (let i = 0; i < count; i++) {
        signal?.throwIfAborted();
        const data = await readAt(file, i * BLOCK, Math.min(BLOCK, size - i * BLOCK));
        original.update(data);
        const frame = await encode(data);
        signal?.throwIfAborted();
        if (offset + frame.length + table.length >= size) return;
        const at = HEADER + i * ENTRY;
        table.writeUInt32LE(frame.length, at);
        table.writeUInt32LE(data.length, at + 4);
        // A checksummed Zstd frame ends with the same low 32 bits of XXH64 required by the seek table.
        table.writeUInt32LE(frame.readUInt32LE(frame.length - 4), at + 8);
        await writeAt(out, offset, frame);
        packed.update(frame);
        offset += frame.length;
      }
      const hash = original.digest("hex");
      if (sourceHash !== undefined && sourceHash !== hash) return;
      const packedHash = packed.update(table).digest("hex");
      await writeAt(out, offset, table);
      await out.sync();
      const index = await indexOf(out);
      check(index.size === size && index.packedSize === offset + table.length);
      const restored = createHash("sha256"), stored = createHash("sha256");
      for (let i = 0; i < count; i++) {
        signal?.throwIfAborted();
        restored.update(await decode(out, index, i, stored));
      }
      check(stored.update(index.table).digest("hex") === packedHash && restored.digest("hex") === hash);
      check(unchanged(before, await lstat(source)));
      signal?.throwIfAborted();
      return { size, packedSize: index.packedSize, hash, packedHash };
    });
  } finally {
    await file.close();
  }
}

/** Recreate the original movie at a fresh path, leaving the archive intact on success or failure. */
export async function extractSeekableGraphic(source: string, destination: string, { signal, sourceHash }: Options = {}) {
  const input = await openSeekableGraphic(source, { signal });
  try {
    const result = await exclusive(destination, async out => {
      const decoded = createHash("sha256"), stored = createHash("sha256");
      let size = 0;
      for await (const data of input.stream(0, input.size, signal)) {
        decoded.update(data);
        await writeAt(out, size, data);
        size += data.length;
      }
      const hash = decoded.digest("hex");
      check(sourceHash === undefined || sourceHash === hash);
      await out.sync();
      check(size === input.size && (await out.stat()).size === size);
      for (let at = 0; at < size; at += BLOCK) {
        signal?.throwIfAborted();
        stored.update(await readAt(out, at, Math.min(BLOCK, size - at)));
      }
      check(stored.digest("hex") === hash);
      signal?.throwIfAborted();
      return { size, hash };
    });
    return result!;
  } finally {
    await input.close();
  }
}
