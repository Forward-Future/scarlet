/** Fingerprinting files: a large one on a thread of its own, so the engine's only thread keeps answering meanwhile. */
import { createHash } from "node:crypto";
import { constants, createReadStream, type ReadStream } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { Worker } from "node:worker_threads";

/** A smaller file is hashed sooner than a thread is worth starting. */
const LARGE = 64 * 1024 * 1024;
const NOFOLLOW_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

export interface HashFileOptions {
  /** Refuse to follow a symbolic link at the final path component. */
  noFollow?: boolean;
  /** A large file's thread rests while this is 1, for a second at most before its next block. Shared memory, so it is heard mid-read. */
  hold?: Int32Array;
}

const abortError = (signal: AbortSignal) =>
  Object.assign(new Error("The operation was aborted", { cause: signal.reason }), { name: "AbortError", code: "ABORT_ERR" });

const symlinkError = (file: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${file}'`), { code: "ELOOP", syscall: "open", path: file });

/**
 * What the thread runs, inline because the packaged engine is one file with no module to start a thread from. It reads
 * the next block while this one is hashed. A drive may hand over less than it was asked for in the middle of a file,
 * so only a read of nothing is its end.
 */
export const HASH_THREAD = `
  const { createHash } = require("node:crypto");
  const { constants } = require("node:fs");
  const { lstat, open } = require("node:fs/promises");
  const { parentPort, workerData } = require("node:worker_threads");
  const BLOCK = 4 * 1024 * 1024, TELL_MS = 100;
  const target = typeof workerData === "string" ? workerData : workerData.file;
  const noFollow = typeof workerData === "object" && !!workerData?.noFollow;
  const hold = typeof workerData === "object" ? workerData?.hold : undefined;
  const checkNoFollow = noFollow && !constants.O_NOFOLLOW;
  const symlinkError = () => Object.assign(
    new Error("ELOOP: too many symbolic links encountered, open '" + target + "'"),
    { code: "ELOOP", syscall: "open", path: target },
  );
  (async () => {
    let before;
    if (checkNoFollow) {
      before = await lstat(target, { bigint: true });
      if (before.isSymbolicLink()) throw symlinkError();
    }
    const flags = noFollow ? (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) : "r";
    const file = await open(target, flags), hash = createHash("sha256");
    let closed = false;
    try {
      if (checkNoFollow) {
        const [after, opened] = await Promise.all([lstat(target, { bigint: true }), file.stat({ bigint: true })]);
        if (after.isSymbolicLink() || before.dev !== opened.dev || before.ino !== opened.ino || after.dev !== opened.dev || after.ino !== opened.ino) {
          throw symlinkError();
        }
      }
      const fill = async (block, from) => {
        let filled = 0;
        for (let read = 1; read && filled < BLOCK; filled += read) read = (await file.read(block, filled, BLOCK - filled, from + filled)).bytesRead;
        return filled;
      };
      let block = Buffer.allocUnsafeSlow(BLOCK), other = Buffer.allocUnsafeSlow(BLOCK), bytes = 0, told = Date.now();
      for (let filling = fill(block, 0), filled = BLOCK; filled === BLOCK; [block, other] = [other, block]) {
        if (hold) Atomics.wait(hold, 0, 1, 1000);
        filled = await filling;
        if (filled === BLOCK) filling = fill(other, bytes + BLOCK);
        hash.update(block.subarray(0, filled));
        bytes += filled;
        if (Date.now() - told >= TELL_MS) { parentPort.postMessage({ bytes }); told = Date.now(); }
      }
      await file.close();
      closed = true;
      parentPort.postMessage({ bytes, digest: hash.digest("hex") });
    } finally {
      if (!closed) await file.close().catch(() => {});
    }
  })();
`;

/**
 * Hash a file on a thread of its own. A 3.1 GB file took 1.5 s there, beside 3.8 s on the engine's thread, which it
 * kept three quarters busy. Cancelling ends the thread, which closes the file.
 */
export function hashApart(
  file: string,
  onBytesRead?: (bytes: number) => void,
  signal?: AbortSignal,
  options?: HashFileOptions,
): Promise<string> {
  const noFollow = !!options?.noFollow;
  return new Promise((resolve, reject) => {
    // Cancelled, a file that can't be read, or a thread that couldn't run: reading it here says which, or does it.
    const here = () => hashHere(file, onBytesRead, signal, options).then(resolve, reject);
    let worker: Worker;
    try { worker = new Worker(HASH_THREAD, { eval: true, workerData: noFollow || options?.hold ? { file, noFollow, hold: options?.hold } : file }); }
    catch { return void here(); }
    const stop = () => void worker.terminate();
    signal?.addEventListener("abort", stop, { once: true });
    let digest: string | undefined;
    let symlinkRejected: NodeJS.ErrnoException | undefined;
    worker.on("message", (told: { bytes: number; digest?: string }) => {
      if (signal?.aborted) return;
      digest = told.digest;
      onBytesRead?.(told.bytes);
    });
    worker.on("error", (error: NodeJS.ErrnoException) => {
      if (noFollow && (error.code === "ELOOP" || error.code === "EMLINK")) symlinkRejected = error;
    }); // Its exit follows.
    worker.once("exit", () => {
      signal?.removeEventListener("abort", stop);
      if (digest && !signal?.aborted) resolve(digest);
      else if (symlinkRejected && !signal?.aborted) reject(symlinkRejected);
      else void here();
    });
  });
}

async function openNoFollow(file: string, signal?: AbortSignal): Promise<FileHandle> {
  // Windows has no O_NOFOLLOW; verify the path stays a non-symlink referring to the same file around open().
  const before = await lstat(file, { bigint: true });
  if (before.isSymbolicLink()) throw symlinkError(file);
  if (signal?.aborted) throw abortError(signal);
  const handle = await open(file, constants.O_RDONLY);
  try {
    const [after, opened] = await Promise.all([lstat(file, { bigint: true }), handle.stat({ bigint: true })]);
    if (after.isSymbolicLink() || before.dev !== opened.dev || before.ino !== opened.ino || after.dev !== opened.dev || after.ino !== opened.ino) {
      throw symlinkError(file);
    }
    if (signal?.aborted) throw abortError(signal);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

function hashHere(
  file: string,
  onBytesRead?: (bytes: number) => void,
  signal?: AbortSignal,
  options?: HashFileOptions,
): Promise<string> {
  const noFollow = !!options?.noFollow;
  const read = (input: ReadStream, resolve: (value: string) => void, reject: (reason?: unknown) => void) => {
    const hash = createHash("sha256");
    let reported = -1;
    input
      .on("data", (chunk) => {
        if (signal?.aborted) return;
        hash.update(chunk);
        reported = input.bytesRead;
        onBytesRead?.(reported);
      })
      .on("error", reject)
      .on("end", () => {
        if (signal?.aborted) return reject(abortError(signal));
        if (reported !== input.bytesRead) onBytesRead?.(input.bytesRead);
        if (signal?.aborted) return reject(abortError(signal));
        resolve(hash.digest("hex"));
      });
  };
  return new Promise((resolve, reject) => {
    // Node opens a file for a stream that is already cancelled and never closes it. This is the error it gives.
    if (signal?.aborted) return reject(abortError(signal));
    if (noFollow && !constants.O_NOFOLLOW) {
      void openNoFollow(file, signal).then(
        handle => {
          if (signal?.aborted) {
            void handle.close().catch(() => {});
            return reject(abortError(signal));
          }
          read(handle.createReadStream({ highWaterMark: 1024 * 1024, signal }), resolve, reject);
        },
        reject,
      );
      return;
    }
    const input = createReadStream(file, {
      highWaterMark: 1024 * 1024,
      signal,
      ...(noFollow ? { flags: NOFOLLOW_FLAGS as unknown as string } : {}),
    });
    read(input, resolve, reject);
  });
}

/** Streaming sha256 of a file's contents (hex). */
export async function hashFile(
  file: string,
  onBytesRead?: (bytes: number) => void,
  signal?: AbortSignal,
  options?: HashFileOptions,
): Promise<string> {
  const noFollow = !!options?.noFollow;
  const large = await (noFollow ? lstat(file) : stat(file))
    .then(info => (!noFollow || !info.isSymbolicLink()) && info.size >= LARGE, () => false);
  return large && !signal?.aborted ? hashApart(file, onBytesRead, signal, options) : hashHere(file, onBytesRead, signal, options);
}
