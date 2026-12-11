/**
 * Work that takes longer than a call can wait, asked for again until it is done: the first ask starts it, every ask
 * for the same thing waits on that one run for as long as it can, and a finished result is kept a few minutes for the
 * ask that comes back for it. A run that fails is forgotten, so the next ask starts it again and hears why it failed.
 */
export class RecentWork<T> {
  private readonly runs = new Map<string, Promise<T>>();
  /** Runs that have finished: only these are let go to keep the count down. */
  private readonly settled = new Map<Promise<T>, ReturnType<typeof setTimeout>>();

  constructor(private readonly keepMs = 5 * 60_000, private readonly most = 3) {}

  /**
   * Results are held in memory, so only the latest few finished ones are kept. A run still going is never let go: the
   * ask that comes back for it would start it again from the beginning, and with several asked at once (watches run
   * side by side) each would push the others out and none would finish.
   */
  private trim() {
    for (const [key, run] of this.runs) {
      if (this.runs.size <= this.most) return;
      const timer = this.settled.get(run);
      if (timer !== undefined) {
        // The expiry callback itself holds the promise, including the finished clip.
        clearTimeout(timer);
        this.runs.delete(key);
        this.settled.delete(run);
      }
    }
  }

  /** The result, or nothing when it isn't ready within `waitMs`. */
  async get(key: string, make: () => Promise<T>, waitMs: number): Promise<T | undefined> {
    let run = this.runs.get(key);
    if (!run) {
      const started = run = make();
      this.runs.set(key, started);
      const forget = () => { this.settled.delete(started); if (this.runs.get(key) === started) this.runs.delete(key); };
      started.then(() => {
        const timer = setTimeout(forget, this.keepMs);
        timer.unref?.();
        this.settled.set(started, timer);
        this.trim();
      }, forget);
      this.trim();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), waitMs); });
    try {
      return await Promise.race([run, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
