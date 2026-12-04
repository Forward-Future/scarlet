import type { StorageDisk } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { minFreeBytes, outOfDiskError } from "./diskSpace.js";
import { cacheLimits, libraryDisk, libraryDiskSync, relieveDiskSpaceIfLow } from "./storage.js";

/** A cancelled viewer must release its render slot even if an external drive is still waking up. */
async function waitForCleanup(work: Promise<unknown>, signal: AbortSignal) {
  signal.throwIfAborted();
  let stop!: () => void;
  try {
    await Promise.race([work, new Promise<void>(resolve => {
      stop = resolve;
      signal.addEventListener("abort", stop, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
  signal.throwIfAborted();
}

/**
 * Full background copies yield first, leaving space for short playback requests and exports.
 * Check the actual volume throughout the write: bitrate, concurrent jobs and the temporary
 * second copy made while joining checkpoints all make a size estimate unreliable.
 */
export async function withCacheSpace<T>(
  ctx: Ctx, projectId: string, signal: AbortSignal, background: boolean, write: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const reserve = (total: number) => {
    const limits = cacheLimits(total);
    return minFreeBytes(background ? limits.backgroundReserve : limits.playbackReserve, ctx.options.env);
  };
  const cleanup = (disk: StorageDisk) => relieveDiskSpaceIfLow(ctx, projectId, disk).catch(error => {
    ctx.log(`[storage] couldn't make room for playback: ${(error as Error).message}`);
  });
  const low = () => outOfDiskError(background ? "prepare the full preview" : "continue");
  const disk = libraryDiskSync(ctx);
  if (disk && disk.freeBytes < reserve(disk.totalBytes)) {
    await waitForCleanup(cleanup(disk), signal);
    const after = libraryDiskSync(ctx);
    if (!after || after.freeBytes < reserve(after.totalBytes)) throw low();
  } else if (disk && disk.freeBytes < cacheLimits(disk.totalBytes).startCleanup) {
    // Playback can start immediately while older projects make room.
    void cleanup(disk);
  }

  const space = new AbortController();
  const writing = AbortSignal.any([signal, space.signal]);
  let checking = false, finished = false;
  const timer = setInterval(async () => {
    if (checking || writing.aborted) return;
    checking = true;
    const current = await libraryDisk(ctx);
    checking = false;
    if (!current || finished || writing.aborted) return;
    if (current.freeBytes < cacheLimits(current.totalBytes).startCleanup) void cleanup(current);
    if (current.freeBytes < reserve(current.totalBytes)) space.abort(low());
  }, 1000);
  timer.unref();
  try {
    const result = await write(writing);
    writing.throwIfAborted();
    return result;
  } catch (error) {
    // Encoders often report a generic cancellation. Keep the actionable disk error.
    throw space.signal.reason ?? error;
  } finally {
    finished = true;
    clearInterval(timer);
  }
}

export function makeProjectProxy(
  ctx: Ctx, projectId: string, input: string, output: string,
  options: Parameters<Ctx["render"]["makeProxy"]>[2] & { signal: AbortSignal },
) {
  return withCacheSpace(ctx, projectId, options.signal, !options.range && !!options.height,
    signal => ctx.render.makeProxy(input, output, { ...options, signal }));
}
