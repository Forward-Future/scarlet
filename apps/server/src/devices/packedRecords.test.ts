import { Readable } from "node:stream";
import zlib from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { digest } from "./files.js";
import { MIN_PACKED_BYTES, packRecords, readRecords, UNPACK_FAILED, unpacks } from "./packedRecords.js";
import { PACKED_HEADER } from "./transport.js";

afterEach(() => { vi.restoreAllMocks(); });
const MB = 1024 * 1024;
/** Versions of one timeline: each 600 KB that hardly repeats within itself, so repeats are further apart than gzip looks. */
const version = Array.from({ length: 12_000 }, (_, i) => digest("clip " + i).slice(0, 44) + " ünï").join("\n");
const text = JSON.stringify(Array.from({ length: 12 }, (_, i) => version + i));
const pack = async (value = text) => (await packRecords(value, digest(value), unpacks()))!;
const body = (bytes: Uint8Array) => new Response(new Uint8Array(bytes));

it("packs versions far smaller and gives back the same text", async () => {
  const init = await pack();
  expect((init.body as Buffer).length).toBeLessThan(Buffer.byteLength(text) / 8);
  expect(new Headers(init.headers).get(PACKED_HEADER)).toBe(digest(text));
  expect(await readRecords(body(init.body as Buffer), digest(text), 16 * MB)).toBe(text);
});

it("reads plain text as before, within the same limit", async () => {
  expect(await readRecords(new Response(text), null, 16 * MB)).toBe(text);
  await expect(readRecords(new Response(text), null, 1000)).rejects.toMatchObject({ status: 413 });
});

it("sends plain text to a computer that didn't say it unpacks, for a short list, and where Node has no zstd", async () => {
  for (const theirs of [undefined, null, [], "zstd", ["br"]]) expect(await packRecords(text, digest(text), theirs)).toBeUndefined();
  const short = "x".repeat(MIN_PACKED_BYTES - 1);
  expect(await packRecords(short, digest(short), ["zstd"])).toBeUndefined();
  vi.spyOn(zlib, "zstdCompress").mockImplementation(((_: unknown, __: unknown, done: (e: Error) => void) => done(new Error("no memory"))) as never);
  expect(await packRecords(text, digest(text), ["zstd"])).toBeUndefined();
  vi.restoreAllMocks();
  const without = ["zstdCompress", "zstdDecompress"].map(name => [name, Object.getOwnPropertyDescriptor(zlib, name)!] as const);
  try {
    for (const [name, had] of without) Object.defineProperty(zlib, name, { ...had, value: undefined });
    expect(unpacks()).toEqual([]);
    expect(await packRecords(text, digest(text), ["zstd"])).toBeUndefined();
    await expect(readRecords(body(Buffer.from("x")), digest("x"), MB)).rejects.toMatchObject({ code: UNPACK_FAILED });
  } finally { for (const [name, had] of without) Object.defineProperty(zlib, name, had); }
});

it("unpacks no more than the limit", async () => {
  const bomb = zlib.zstdCompressSync(Buffer.alloc(256 * MB)), before = process.memoryUsage().arrayBuffers;
  const unzip = vi.spyOn(zlib, "zstdDecompress");
  await expect(readRecords(body(bomb), digest(""), 4 * MB)).rejects.toMatchObject({ status: 413 });
  expect(unzip.mock.calls[0]![1]).toMatchObject({ maxOutputLength: 4 * MB });
  expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(64 * MB);
});

it("refuses a list that is damaged, cut short, not the one named, or needs a larger window", async () => {
  const good = (await pack()).body as Buffer;
  const damaged = Buffer.from(good);
  damaged[damaged.length >> 1]! ^= 0xff;
  const { constants: c } = zlib;
  // Streamed, so that it doesn't settle for a window as small as the text.
  const wide = Buffer.concat(await Readable.from([Buffer.from(text)]).pipe(zlib.createZstdCompress({ params: { [c.ZSTD_c_windowLog]: 27 } })).toArray() as Buffer[]);
  for (const bytes of [damaged, good.subarray(0, good.length >> 1), good.subarray(0, -100), Buffer.from(text), Buffer.alloc(0)])
    await expect(readRecords(body(bytes), digest(text), 16 * MB)).rejects.toMatchObject({ status: 400, code: UNPACK_FAILED });
  await expect(readRecords(body(good), digest("another"), 16 * MB)).rejects.toMatchObject({ code: UNPACK_FAILED });
  await expect(readRecords(body(wide), digest(text), 16 * MB)).rejects.toMatchObject({ code: UNPACK_FAILED });
});

it("fails when the connection ends midway, rather than waiting", async () => {
  const good = (await pack()).body as Buffer;
  const dropped = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(good.subarray(0, 1000))); },
    pull(c) { c.error(new Error("socket hang up")); },
  });
  await expect(readRecords({ body: dropped }, digest(text), 16 * MB)).rejects.toThrow("socket hang up");
});
