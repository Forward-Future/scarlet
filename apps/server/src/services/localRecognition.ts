import type { AudioLane, AudioWork } from "./audioWork.js";
import { localWorkerFailure } from "../transcribe/workerFailure.js";

type Reading = {
  lane: AudioLane; work: AudioWork; signal: AbortSignal; more: boolean;
  policy: AbortSignal; projectId: string; model?: string; manual: boolean;
  log: (line: string) => void;
};

// One engine, project and local runtime. Changing the transcription settings replaces the policy signal.
type Failures = { recordings: Set<string>; last: number; step: number; wait?: Backoff };
const failures = new WeakMap<AbortSignal, Map<string, Failures>>();
const delays = [30_000, 90_000, 300_000];

class Backoff {
  readonly released = new AbortController();
  constructor(readonly until: number) {}

  async outsideLane(signal: AbortSignal) {
    const wake = AbortSignal.any([signal, this.released.signal]);
    if (wake.aborted) return;
    await new Promise<void>(resolve => {
      const finish = () => {
        wake.removeEventListener("abort", finish);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, this.until - Date.now()));
      wake.addEventListener("abort", finish, { once: true });
    });
  }
}

/** Check at the front of the lane, since a whole import can already be queued before the first worker exits.
 * After three different recordings crash, release the lane and let the next recording test recovery after a delay.
 * An explicit Retry can go first. A successful reading releases the rest of the batch immediately. */
export async function runLocalRecognition<T>(reading: Reading, read: () => Promise<T>): Promise<T> {
  const { lane, work, signal, more, policy, projectId, model, manual, log } = reading;
  const key = JSON.stringify([projectId, model]);
  const recent = failures.get(policy) ?? new Map<string, Failures>();
  failures.set(policy, recent);
  for (;;) {
    try {
      return await lane.run(work, signal, async () => {
        const previous = recent.get(key);
        if (!manual && previous?.wait && previous.wait.until > Date.now()) throw previous.wait;
        try {
          const result = await read();
          recent.get(key)?.wait?.released.abort();
          recent.delete(key);
          return result;
        } catch (error) {
          if (!signal.aborted && localWorkerFailure(error) === "crashed") {
            const now = Date.now();
            const streak: Failures = previous && now - previous.last < 600_000 ? previous : { recordings: new Set<string>(), last: now, step: 0 };
            streak.last = now;
            if (streak.recordings.size < 3) streak.recordings.add(work.mediaId);
            if (streak.recordings.size >= 3) {
              const delay = delays[Math.min(streak.step++, delays.length - 1)]!;
              streak.wait?.released.abort();
              streak.wait = new Backoff(now + delay);
              log(`[transcribe] worker_backoff delayMs=${delay} reason=crashed`);
            }
            recent.set(key, streak);
          }
          throw error;
        }
      }, { more });
    } catch (error) {
      if (!(error instanceof Backoff)) throw error;
      await error.outsideLane(signal);
      signal.throwIfAborted();
    }
  }
}
