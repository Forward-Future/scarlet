/** An answer another computer gave, still gzipped as it came. `hash` is of its unpacked text. */
export type HeldAnswer = { hash: string; packed: Buffer; length: number };
/** What is remembered of one computer's answers, by the address asked for. */
export type HeldFor = { get(path: string): HeldAnswer | undefined; put(path: string, answer: HeldAnswer): void };

const MAX_BYTES = 16 * 1024 * 1024;

/**
 * The latest large answers from linked computers, in memory only, so one that hasn't changed needn't cross the network
 * again. They never stand in for asking: the other computer makes its answer afresh, with every check, and only says it is
 * the same. The least recently used go first.
 */
export class HeldAnswers {
  private answers = new Map<string, HeldAnswer & { node: string }>();
  private bytes = 0;
  private removals = 0;
  constructor(private readonly maxBytes = MAX_BYTES) {}

  for(node: string): HeldFor {
    const key = (path: string) => node + "\n" + path;
    // An answer still arriving when its computer is removed isn't kept.
    const since = this.removals;
    return {
      get: path => {
        const found = this.answers.get(key(path));
        if (found) { this.answers.delete(key(path)); this.answers.set(key(path), found); }
        return found;
      },
      put: (path, answer) => {
        if (since !== this.removals) return;
        this.delete(key(path));
        // One answer never pushes out most of the others.
        if (answer.packed.length > this.maxBytes / 4) return;
        this.answers.set(key(path), { ...answer, node });
        this.bytes += answer.packed.length;
        for (const oldest of this.answers.keys()) {
          if (this.bytes <= this.maxBytes) break;
          this.delete(oldest);
        }
      },
    };
  }

  drop(node: string) {
    this.removals++;
    for (const [key, answer] of this.answers) if (answer.node === node) this.delete(key);
  }

  clear() {
    this.removals++;
    this.answers.clear();
    this.bytes = 0;
  }

  private delete(key: string) {
    this.bytes -= this.answers.get(key)?.packed.length ?? 0;
    this.answers.delete(key);
  }
}
