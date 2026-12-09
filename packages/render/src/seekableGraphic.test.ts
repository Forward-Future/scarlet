import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractSeekableGraphic, openSeekableGraphic, packSeekableGraphic, seekableGraphicsSupported } from "./seekableGraphic.js";

const count = vi.hoisted(() => ({ decoded: 0 }));
vi.mock("node:zlib", async importOriginal => {
  const native = await importOriginal<typeof import("node:zlib")>();
  return {
    ...native,
    zstdDecompress: native.zstdDecompress && ((...args: Parameters<typeof native.zstdDecompress>) => {
      count.decoded++;
      return native.zstdDecompress(...args);
    }),
  };
});

const block = 4 * 1024 * 1024;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
let dir: string;
const path = (name: string) => join(dir, name);

beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "scarlet-seekable-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

it("detects runtimes without the native codec before opening a source", async () => {
  expect(seekableGraphicsSupported()).toBe(typeof zlib.zstdCompress === "function" && typeof zlib.zstdDecompress === "function");
  if (!seekableGraphicsSupported()) expect(await packSeekableGraphic(path("missing"), path("not-created"))).toBeUndefined();
});

describe.skipIf(!seekableGraphicsSupported())("seekable graphic storage", () => {
  const source = () => path("original.mov"), archive = () => path("packed.zst");
  const frames = 5, size = 4 * block + 123;
  let packed: Buffer, table: number, hash: string;

  beforeAll(async () => {
    const data = Buffer.alloc(size);
    for (let i = 0; i < frames; i++) data.fill(i + 1, i * block, Math.min(size, (i + 1) * block));
    data.write("first");
    data.write("last", size - 4);
    hash = digest(data);
    await writeFile(source(), data);
    const saved = await packSeekableGraphic(source(), archive(), { sourceHash: hash });
    packed = await readFile(archive());
    table = packed.length - (8 + frames * 12 + 9);
    expect(saved).toEqual({ size, packedSize: packed.length, hash, packedHash: digest(packed) });
  });

  it("writes standard independent checksummed frames and a skippable seek table", async () => {
    expect(packed.length).toBeLessThan(size);
    expect(packed.readUInt32LE(table)).toBe(0x184d2a5e);
    expect(packed.readUInt32LE(table + 4)).toBe(frames * 12 + 9);
    expect(packed.readUInt32LE(packed.length - 9)).toBe(frames);
    expect(packed.at(-5)).toBe(0x80);
    expect(packed.readUInt32LE(packed.length - 4)).toBe(0x8f92eab1);
    const original = createHash("sha256");
    let at = 0;
    for (let i = 0; i < frames; i++) {
      const row = table + 8 + 12 * i;
      const length = packed.readUInt32LE(row);
      const frame = packed.subarray(at, at + length);
      expect(frame.readUInt32LE(0)).toBe(0xfd2fb528);
      expect(frame[4]! & 4).toBe(4);
      expect(frame.readUInt32LE(length - 4)).toBe(packed.readUInt32LE(row + 8));
      const data = zlib.zstdDecompressSync(frame);
      expect(data.length).toBe(packed.readUInt32LE(row + 4));
      original.update(data);
      at += length;
    }
    expect(at).toBe(table);
    expect(original.digest("hex")).toBe(hash);
    const output = path("restored.mov");
    expect(await extractSeekableGraphic(archive(), output, { sourceHash: hash })).toEqual({ size, hash });
    expect(digest(await readFile(output))).toBe(hash);
    expect(digest(await readFile(source()))).toBe(hash);
    expect((await readFile(archive())).equals(packed)).toBe(true);
  });

  it("seeks across blocks, shares inflight reads and never exposes mutable cache buffers", async () => {
    const reader = await openSeekableGraphic(archive());
    try {
      expect(reader.size).toBe(size);
      expect(reader.packedSize).toBe(packed.length);
      const before = count.decoded;
      const controller = new AbortController();
      const abandoned = reader.read(0, 100, controller.signal);
      const same = reader.read(0, 5);
      controller.abort();
      await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
      const bytes = await same;
      expect(bytes.toString()).toBe("first");
      bytes.fill(0);
      expect((await reader.read(0, 5)).toString()).toBe("first");
      expect(count.decoded - before).toBe(1);
      expect(await reader.read(block - 2, block + 2)).toEqual(Buffer.from([1, 1, 2, 2]));
      const parts: Buffer[] = [];
      for await (const part of reader.stream(block - 1, block + 2)) parts.push(part);
      expect(Buffer.concat(parts)).toEqual(Buffer.from([1, 2, 2]));
      parts[0]!.fill(9);
      expect(await reader.read(block - 1, block)).toEqual(Buffer.from([1]));
      expect((await reader.read(size - 4, size)).toString()).toBe("last");
      expect((await reader.read(size, size)).length).toBe(0);
      for (const [a, b] of [[-1, 0], [1, 0], [0, NaN], [0.5, 2], [size, size + 1], [0, size]] as const) {
        await expect(reader.read(a, b)).rejects.toBeInstanceOf(RangeError);
      }
      const streamed = createHash("sha256");
      for await (const part of reader.stream()) streamed.update(part);
      expect(streamed.digest("hex")).toBe(hash);
    } finally {
      await reader.close();
    }
    await reader.close();
    await expect(reader.read(0, 1)).rejects.toThrow("closed");
  });

  it("rejects impossible or oversized tables before allocating any decoded frames", async () => {
    const pathBad = path("index.zst");
    const bad = (offset: number, value: number) => {
      const bytes = Buffer.from(packed);
      bytes.writeUInt32LE(value, offset);
      return bytes;
    };
    const before = count.decoded;
    for (const bytes of [
      packed.subarray(0, -1), packed.subarray(-8), bad(packed.length - 9, 0xffffffff),
      bad(packed.length - 5, 0), bad(table, 0), bad(table + 4, 9),
      bad(table + 8, 0), bad(table + 8, 0xffffffff), bad(table + 12, block - 1),
      bad(table + 8, packed.readUInt32LE(table + 8) + 1), bad(packed.length - 17, block + 1),
    ]) {
      await writeFile(pathBad, bytes);
      await expect(openSeekableGraphic(pathBad)).rejects.toThrow();
    }
    expect(count.decoded).toBe(before);
  });

  it("detects frame, length and checksum corruption, including damage that agrees with the index", async () => {
    const input = path("corrupt.zst"), output = path("damaged.mov");
    const length = packed.readUInt32LE(table + 8);
    for (const mutate of [
      (data: Buffer) => { data[4] = data[4]! & ~4; },
      (data: Buffer) => { data[5] = 255; },
      (data: Buffer) => { data[table + 16] = data[table + 16]! ^ 1; },
      (data: Buffer) => { data[length - 1] = data[length - 1]! ^ 1; data[table + 19] = data[table + 19]! ^ 1; },
      (data: Buffer) => {
        data.writeUInt32LE(length + 1, table + 8);
        data.writeUInt32LE(data.readUInt32LE(table + 20) - 1, table + 20);
        data.writeUInt32LE(data.readUInt32LE(length - 3), table + 16);
      },
    ]) {
      const data = Buffer.from(packed);
      mutate(data);
      await writeFile(input, data);
      const reader = await openSeekableGraphic(input);
      try {
        expect((await reader.read(size - 4, size)).toString()).toBe("last");
        await expect(reader.read(0, 1)).rejects.toThrow();
      } finally {
        await reader.close();
      }
      await expect(extractSeekableGraphic(input, output, { sourceHash: hash })).rejects.toThrow();
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("leaves originals and existing destinations intact when cancelled, mismatched, or not smaller", async () => {
    const output = path("unused");
    const wrong = "0".repeat(64);
    expect(await packSeekableGraphic(source(), output, { sourceHash: wrong })).toBeUndefined();
    await expect(extractSeekableGraphic(archive(), output, { sourceHash: wrong })).rejects.toThrow();
    const controller = new AbortController();
    const job = packSeekableGraphic(source(), output, { signal: controller.signal });
    controller.abort();
    await expect(job).rejects.toMatchObject({ name: "AbortError" });
    await expect(extractSeekableGraphic(archive(), output, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    const noise = path("random.mov");
    await writeFile(noise, randomBytes(65536));
    expect(await packSeekableGraphic(noise, output)).toBeUndefined();
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(packSeekableGraphic(source(), archive())).rejects.toMatchObject({ code: "EEXIST" });
    await expect(extractSeekableGraphic(archive(), source())).rejects.toMatchObject({ code: "EEXIST" });
    expect(digest(await readFile(source()))).toBe(hash);
    expect((await readFile(archive())).equals(packed)).toBe(true);
  });
});
