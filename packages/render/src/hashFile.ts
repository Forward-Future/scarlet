/** Fingerprinting files: a large one on a thread of its own, so the engine's only thread keeps answering meanwhile. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";

/** A smaller file is hashed sooner than a thread is worth starting. */
const LARGE = 64 * 1024 * 1024;

/**
 * What the thread runs, inline because the packaged engine is one file with no module to start a thread from. It reads
 * the next block while this one is hashed. A drive may hand over less than it was asked for in the middle of a file,
 * so only a read of nothing is its end.
 */
export const HASH_THREAD = `
  const { createHash } = require("node:crypto");
  const { open } = require("node:fs/promises");
  const { parentPort, workerData } = require("node:worker_threads");
  const BLOCK = 4 * 1024 * 1024, TELL_MS = 100;
  (async () => {
    const file = await open(workerData, "r"), hash = createHash("sha256");
    const fill = async (block, from) => {
      let filled = 0;
      for (let read = 1; read && filled < BLOCK; filled += read) read = (await file.read(block, filled, BLOCK - filled, from + filled)).bytesRead;
      return filled;
    };
    let block = Buffer.allocUnsafeSlow(BLOCK), other = Buffer.allocUnsafeSlow(BLOCK), bytes = 0, told = Date.now();
    for (let filling = fill(block, 0), filled = BLOCK; filled === BLOCK; [block, other] = [other, block]) {
      filled = await filling;
      if (filled === BLOCK) filling = fill(other, bytes + BLOCK);
      hash.update(block.subarray(0, filled));
      bytes += filled;
      if (Date.now() - told >= TELL_MS) { parentPort.postMessage({ bytes }); told = Date.now(); }
    }
    await file.close();
    parentPort.postMessage({ bytes, digest: hash.digest("hex") });
  })();
`;

/**
 * Hash a file on a thread of its own. A 3.1 GB file took 1.5 s there, beside 3.8 s on the engine's thread, which it
 * kept three quarters busy. Cancelling ends the thread, which closes the file.
 */
export function hashApart(file: string, onBytesRead?: (bytes: number) => void, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // Cancelled, a file that can't be read, or a thread that couldn't run: reading it here says which, or does it.
    const here = () => hashHere(file, onBytesRead, signal).then(resolve, reject);
    let worker: Worker;
    try { worker = new Worker(HASH_THREAD, { eval: true, workerData: file }); }
    catch { return void here(); }
    const stop = () => void worker.terminate();
    signal?.addEventListener("abort", stop, { once: true });
    let digest: string | undefined;
    worker.on("message", (told: { bytes: number; digest?: string }) => {
      if (signal?.aborted) return;
      digest = told.digest;
      onBytesRead?.(told.bytes);
    });
    worker.on("error", () => {}); // Its exit follows.
    worker.once("exit", () => {
      signal?.removeEventListener("abort", stop);
      if (digest) resolve(digest);
      else void here();
    });
  });
}

function hashHere(file: string, onBytesRead?: (bytes: number) => void, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // Node opens a file for a stream that is already cancelled and never closes it. This is the error it gives.
    if (signal?.aborted) return reject(Object.assign(new Error("The operation was aborted", { cause: signal.reason }), { name: "AbortError", code: "ABORT_ERR" }));
    const hash = createHash("sha256");
    const input = createReadStream(file, { highWaterMark: 1024 * 1024, signal });
    input
      .on("data", (chunk) => {
        hash.update(chunk);
        onBytesRead?.(input.bytesRead);
      })
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Streaming sha256 of a file's contents (hex). */
export async function hashFile(file: string, onBytesRead?: (bytes: number) => void, signal?: AbortSignal): Promise<string> {
  const large = await stat(file).then(info => info.size >= LARGE, () => false);
  return large && !signal?.aborted ? hashApart(file, onBytesRead, signal) : hashHere(file, onBytesRead, signal);
}
