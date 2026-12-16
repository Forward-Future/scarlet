import { notePreparing, raceTimeout, unmeasured } from "./tool-result.js";

interface Job<T> { done: Promise<T>; missed: Map<string, string>; finished?: number }

/** How long a result waits for the call that comes back for it. Later, what it lists may have been heard or kept since. */
const KEPT_MS = 30_000;

/** Node gives up on an answer that hasn't begun after five minutes, and the engine stops working on it. */
const unanswered = (err: unknown) => (err as { cause?: { code?: unknown } } | undefined)?.cause?.code === "UND_ERR_HEADERS_TIMEOUT";

/** Ask the engine for something that can take longer than Node waits for an answer. It keeps what it has read, so the next ask goes on from there. */
export async function askThrough<T>(ask: () => Promise<T>, tries = 4): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await ask();
    } catch (err) {
      if (n >= tries || !unanswered(err)) throw err;
    }
  }
}

/**
 * Work that can outlast the call that asks for it. What isn't done when the call has to answer goes on, and the next
 * call with the same key gets it. A result is handed over once, so a later ask is a fresh reading.
 *
 * The closing check of a 12-minute edit took 3 min 51 s on a busy Mac. Its harness ended the call at 3 minutes, what it
 * had found was lost, and the model asked for all of it again (2026-12-15).
 */
export class CarriedWork<T> {
  private readonly jobs = new Map<string, Job<T>>();

  /** Hand none of the work so far to anyone: something it reads has changed. Work asked for as `but` already knows of it. */
  forget(but?: string) {
    for (const key of this.jobs.keys()) if (key !== but) this.jobs.delete(key);
  }

  /** Until the work with that key, if any, has ended either way. */
  async ended(key: string): Promise<void> {
    await this.jobs.get(key)?.done.catch(() => undefined);
  }

  /** What `run` gives, or undefined when it is still going after `waitMs`. */
  async collect(key: string, run: () => Promise<T>, waitMs: number): Promise<T | undefined> {
    for (const [id, job] of this.jobs) if (job.finished !== undefined && Date.now() - job.finished > KEPT_MS) this.jobs.delete(id);
    let job = this.jobs.get(key);
    if (!job) {
      const missed = new Map<string, string>();
      const made: Job<T> = { done: unmeasured.run(missed, run), missed };
      const finish = () => { made.finished = Date.now(); };
      void made.done.then(finish, finish);
      this.jobs.set(key, job = made);
    }
    const going = Symbol("still going");
    try {
      const result = await raceTimeout<T, symbol>(job.done, waitMs, going);
      if (result === going) {
        notePreparing();
        return undefined;
      }
      for (const [what, why] of job.missed) unmeasured.getStore()?.set(what, why);
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      return result as T;
    } catch (err) {
      // The failure goes to the call that waits for it, and the next one starts again.
      if (this.jobs.get(key) === job) this.jobs.delete(key);
      throw err;
    }
  }
}
