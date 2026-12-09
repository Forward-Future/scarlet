import { spawnObserver } from "./exec.js";

export interface SharedAudio<T> {
  controller: AbortController;
  readers: Set<() => boolean>;
  result: Promise<T>;
}

/** One worker per shared read or write. A viewer can leave independently, but the last waits for encoder cleanup. */
export async function shareAudio<T>(jobs: Map<string, SharedAudio<T>>, file: string, signal: AbortSignal | undefined,
  write: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const priority = spawnObserver.priority;
  const background = priority?.current();
  // Each read has its own lifetime, even when two requests have the same priority callback.
  const reader = () => background?.() ?? false;
  let job = jobs.get(file);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    // Prefetch can reach the same loudness or mix first. Let a waiting player
    // promote the existing process and any later subprocesses it needs.
    const readers = new Set([reader]);
    const stillBackground = () => {
      for (const isBackground of readers) if (!isBackground()) return false;
      return true;
    };
    const run = () => write(controller.signal);
    const result = (priority ? priority.run(stillBackground, run) : run()).finally(() => {
      if (jobs.get(file)?.controller === controller) jobs.delete(file);
    });
    jobs.set(file, job = { controller, readers, result });
  } else {
    job.readers.add(reader);
    priority?.check();
  }
  let abort: (() => void) | undefined;
  try {
    if (!signal) return await job.result;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([job.result, cancelled]);
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    job.readers.delete(reader);
    if (job.readers.size && signal?.aborted) priority?.check();
    if (!job.readers.size && signal?.aborted) {
      job.controller.abort(signal.reason);
      await job.result.catch(() => undefined);
    }
  }
}
