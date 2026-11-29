/**
 * Work that takes longer than a call can wait, asked for again until it is done: the first ask starts it, every ask
 * for the same thing waits on that one run for as long as it can, and a finished result is kept a few minutes for the
 * ask that comes back for it. A run that fails is forgotten, so the next ask starts it again and hears why it failed.
 */
export class RecentWork<T> {
  private readonly runs = new Map<string, Promise<T>>();

  constructor(private readonly keepMs = 5 * 60_000, private readonly most = 3) {}

  /** The result, or nothing when it isn't ready within `waitMs`. */
  async get(key: string, make: () => Promise<T>, waitMs: number): Promise<T | undefined> {
    let run = this.runs.get(key);
    if (!run) {
      const started = run = make();
      this.runs.set(key, started);
      const forget = () => { if (this.runs.get(key) === started) this.runs.delete(key); };
      started.then(() => { setTimeout(forget, this.keepMs).unref?.(); }, forget);
      // Results are held in memory: only the latest few are kept.
      while (this.runs.size > this.most) this.runs.delete(this.runs.keys().next().value!);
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
