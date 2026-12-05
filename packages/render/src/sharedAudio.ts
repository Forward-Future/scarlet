export interface SharedAudio<T> {
  controller: AbortController;
  waiting: number;
  result: Promise<T>;
}

/** One worker per shared read or write. A viewer can leave independently, but the last waits for encoder cleanup. */
export async function shareAudio<T>(jobs: Map<string, SharedAudio<T>>, file: string, signal: AbortSignal | undefined,
  write: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  let job = jobs.get(file);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    const result = write(controller.signal).finally(() => {
      if (jobs.get(file)?.controller === controller) jobs.delete(file);
    });
    jobs.set(file, job = { controller, waiting: 0, result });
  }
  job.waiting++;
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
    if (--job.waiting === 0 && signal?.aborted) {
      job.controller.abort(signal.reason);
      await job.result.catch(() => undefined);
    }
  }
}
