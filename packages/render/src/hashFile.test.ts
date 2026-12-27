import { createHash, randomBytes } from "node:crypto";
import { createReadStream, readdirSync } from "node:fs";
import { mkdtemp, open, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashApart, hashFile, HASH_THREAD } from "./hashFile.js";

/** What a hashing thread runs before its own code, to stand in for a drive that misbehaves. */
const drive = vi.hoisted(() => ({ code: "" }));
vi.mock("node:worker_threads", async load => {
  const threads = await load<typeof import("node:worker_threads")>();
  return { ...threads, Worker: class extends threads.Worker {
    constructor(code: string, options: import("node:worker_threads").WorkerOptions) { super(drive.code + code, options); }
  } };
});

const BLOCK = 4 * 1024 * 1024;
let dir: string;
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "scarlet-hash-")); });
afterAll(() => rm(dir, { recursive: true, force: true }));

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function made(name: string, size: number) {
  const bytes = randomBytes(size), file = path.join(dir, name);
  await writeFile(file, bytes);
  return { file, digest: sha256(bytes) };
}
/** A large file that takes no room: all zeros, never written. */
async function empty(name: string, size: number) {
  const file = path.join(dir, name), handle = await open(file, "w");
  await handle.truncate(size);
  await handle.close();
  return file;
}

describe("hashing a file on a thread of its own", () => {
  it.each([0, 1, BLOCK - 1, BLOCK, BLOCK + 1, 2 * BLOCK, 3 * BLOCK + 12_345])("reads every byte of a file of %i bytes, once and in order", async size => {
    const { file, digest } = await made(`sized-${size}`, size);
    const told: number[] = [];
    expect(await hashApart(file, bytes => told.push(bytes))).toBe(digest);
    expect(told.at(-1)).toBe(size);
    expect(told).toEqual([...told].sort((a, b) => a - b));
  });

  it("goes on when a drive hands over less than it was asked for in the middle of a file", async () => {
    const { file, digest } = await made("short", 2 * BLOCK + 777);
    const slow = `{
      const files = require("node:fs/promises"), open = files.open;
      files.open = async (...args) => {
        const file = await open(...args), read = file.read.bind(file);
        file.read = (into, at, length, from) => read(into, at, Math.min(length, 1_000_003), from);
        return file;
      };
    }`;
    const last = await new Promise<{ digest?: string }>((resolve, reject) => {
      const worker = new Worker(slow + HASH_THREAD, { eval: true, workerData: file });
      worker.on("message", message => { if (message.digest) resolve(message); });
      worker.once("error", reject);
    });
    expect(last.digest).toBe(digest);
  });

  it("reads the file on the calling thread when its own fails part-way", async () => {
    const { file, digest } = await made("failing", 3 * BLOCK + 777);
    drive.code = `{
      const files = require("node:fs/promises"), open = files.open;
      files.open = async (...args) => {
        const file = await open(...args), read = file.read.bind(file);
        file.read = async (into, at, length, from) => {
          if (from >= ${2 * BLOCK}) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
          return read(into, at, length, from);
        };
        return file;
      };
    }`;
    try { expect(await hashApart(file)).toBe(digest); } finally { drive.code = ""; }
  });

  it("leaves the calling thread free for a large file", async () => {
    const size = 256 * 1024 * 1024, file = await empty("large", size);
    const told: number[] = [], before = performance.eventLoopUtilization();
    const digest = await hashFile(file, bytes => told.push(bytes));
    expect(performance.eventLoopUtilization(before).utilization).toBeLessThan(0.4);
    const zeros = createHash("sha256"), block = Buffer.alloc(BLOCK);
    for (let at = 0; at < size; at += BLOCK) zeros.update(block);
    expect(digest).toBe(zeros.digest("hex"));
    expect(told.at(-1)).toBe(size);
  });

  it("rests while it is held, reads on when let go, and still stops when cancelled", async () => {
    const { file, digest } = await made("held", 3 * BLOCK + 5), hold = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(hold, 0, 1);
    const cancel = new AbortController(), stopped = hashApart(file, undefined, cancel.signal, { hold });
    cancel.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    const read = hashApart(file, undefined, undefined, { hold });
    Atomics.store(hold, 0, 0);
    Atomics.notify(hold, 0);
    expect(await read).toBe(digest);
    // Never let go, it goes on at its slowest and ends all the same.
    Atomics.store(hold, 0, 1);
    expect(await hashApart(file, undefined, undefined, { hold })).toBe(digest);
  });

  it("stops at once when cancelled, before it starts and part-way, as reading here does", async () => {
    const file = await empty("cancelled", 2 * 1024 ** 3), small = (await made("small", 10)).file;
    const gone = new AbortController();
    gone.abort(new Error("The project was closed."));
    const here = await hashFile(small, undefined, gone.signal).catch(error => error);
    expect(here).toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: gone.signal.reason });
    // The same words as a stream's own, which a caller may have logged.
    const stream = await new Promise(resolve => createReadStream(small, { signal: gone.signal }).on("error", resolve)) as Error;
    expect({ ...here, message: here.message }).toEqual({ ...stream, message: stream.message });
    expect(await hashFile(file, undefined, gone.signal).catch(error => error)).toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: gone.signal.reason });
    let began = performance.now();
    await hashFile(file);
    const whole = performance.now() - began;
    const later = new AbortController();
    began = performance.now();
    const hashing = hashFile(file, () => later.abort(new Error("The import was paused.")), later.signal);
    expect(await hashing.catch(error => error)).toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: later.signal.reason });
    expect(performance.now() - began).toBeLessThan(whole / 2);
  });

  it("reports nothing more once it is cancelled", async () => {
    const file = await empty("silent", 2 * 1024 ** 3), cancelled = new AbortController();
    let told = 0;
    const hashing = hashFile(file, () => {
      // Several reports gather while this thread is held up, and the cancel comes with the first of them.
      if (++told === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 450);
      else cancelled.abort();
    }, cancelled.signal);
    await expect(hashing).rejects.toThrow(/abort/i);
    expect(told).toBe(2);
  });

  // Windows can't delete or replace a file that is still open, and has no list of open files to check.
  it.skipIf(process.platform === "win32")("leaves no file open behind a cancel", async () => {
    const opened = () => readdirSync("/dev/fd").length;
    const file = await empty("closed", 2 * 1024 ** 3), small = (await made("small-closed", 10)).file;
    const before = opened();
    for (let i = 0; i < 5; i++) {
      const gone = AbortSignal.abort(), later = new AbortController();
      await hashFile(small, undefined, gone).catch(() => {});
      await hashFile(file, undefined, gone).catch(() => {});
      await hashFile(file, () => later.abort(), later.signal).catch(() => {});
    }
    expect(opened()).toBe(before);
  });

  it("reports a file it can't read as reading here does", async () => {
    const missing = path.join(dir, "not-there.mov");
    const here = await hashFile(missing).catch(error => error);
    expect(here).toMatchObject({ code: "ENOENT", syscall: "open", path: missing });
    expect(await hashApart(missing).catch(error => error)).toMatchObject({ code: "ENOENT", syscall: "open", path: missing });
  });

  it("rejects symlinks when noFollow is set without falling back to the calling thread", async () => {
    const { file: small, digest: smallDigest } = await made("nofollow-small", 16);
    const large = await empty("nofollow-large", 64 * 1024 * 1024);
    const largeDigest = await hashFile(large);
    const smallLink = path.join(dir, "nofollow-small.link");
    const largeLink = path.join(dir, "nofollow-large.link");
    const swapLink = path.join(dir, "nofollow-swap.link");
    await symlink(small, smallLink);
    await symlink(large, largeLink);
    await symlink(small, swapLink);

    expect(await hashFile(smallLink)).toBe(smallDigest);
    expect(await hashFile(largeLink)).toBe(largeDigest);
    await expect(hashFile(smallLink, undefined, undefined, { noFollow: true })).rejects.toMatchObject({ code: "ELOOP", syscall: "open", path: smallLink });
    await expect(hashFile(largeLink, undefined, undefined, { noFollow: true })).rejects.toMatchObject({ code: "ELOOP", syscall: "open", path: largeLink });

    // Replace the symlink with a regular file after the worker's open fails; a fallback to hashHere would succeed.
    drive.code = `{
      const files = require("node:fs/promises"), fs = require("node:fs"), origOpen = files.open;
      files.open = async (p, flags, ...rest) => {
        try { return await origOpen(p, flags, ...rest); }
        catch (err) {
          if (err && err.code === "ELOOP") { fs.unlinkSync(p); fs.writeFileSync(p, "replaced"); }
          throw err;
        }
      };
    }`;
    try {
      await expect(hashApart(swapLink, undefined, undefined, { noFollow: true })).rejects.toMatchObject({ code: "ELOOP", syscall: "open", path: swapLink });
    } finally {
      drive.code = "";
    }
    await unlink(swapLink).catch(() => {});

    // Also verify the fallback check used on platforms without O_NOFOLLOW.
    drive.code = `{
      const Module = require("node:module"), origLoad = Module._load;
      Module._load = function (id, ...rest) {
        const mod = origLoad.call(this, id, ...rest);
        if (id === "node:fs") return { ...mod, constants: { ...mod.constants, O_NOFOLLOW: undefined } };
        return mod;
      };
    }`;
    try {
      await expect(hashApart(smallLink, undefined, undefined, { noFollow: true })).rejects.toMatchObject({ code: "ELOOP", syscall: "open", path: smallLink });
      expect(await hashApart(small, undefined, undefined, { noFollow: true })).toBe(smallDigest);
    } finally {
      drive.code = "";
    }
  });

  it("reports the exact final byte count on completion and honors abort in the final callback", async () => {
    const emptyFile = (await made("final-empty", 0)).file;
    const emptyTold: number[] = [];
    expect(await hashFile(emptyFile, bytes => emptyTold.push(bytes))).toBe(sha256(Buffer.alloc(0)));
    expect(emptyTold).toEqual([0]);

    const { file: small, digest: smallDigest } = await made("final-small", 12_345);
    const smallTold: number[] = [];
    expect(await hashFile(small, bytes => smallTold.push(bytes))).toBe(smallDigest);
    expect(smallTold.at(-1)).toBe(12_345);

    const largeSize = 64 * 1024 * 1024 + 123;
    const large = await empty("final-large", largeSize);
    const largeTold: number[] = [];
    await hashFile(large, bytes => largeTold.push(bytes));
    expect(largeTold.at(-1)).toBe(largeSize);

    const emptyAbort = new AbortController();
    await expect(hashFile(emptyFile, () => emptyAbort.abort("stop"), emptyAbort.signal)).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: "stop" });

    const apartAbort = new AbortController();
    await expect(hashApart(small, bytes => { if (bytes === 12_345) apartAbort.abort("too-big"); }, apartAbort.signal))
      .rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: "too-big" });
  });
});
