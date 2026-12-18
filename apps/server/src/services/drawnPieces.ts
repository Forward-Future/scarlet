import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * Files drawn a piece at a time and kept for the asks that come back for them: a watch copy of the edit is drawn in
 * fixed stretches of its timeline, so the next stretch a model watches reuses the pieces it shares with the last and the
 * pieces after it are already being drawn. A few are drawn at once; a piece asked for now goes ahead of one drawn ahead.
 * Each group (one version of one edit) has its own folder; only the latest few groups are kept, and the folder of one
 * let go is removed once its pieces settle. A group a caller is still reading (`use`) is never let go: four watches of
 * four versions at once let the oldest go between its pieces being drawn and FFmpeg opening them (2026-11-30). A piece
 * that fails is forgotten, so the next ask draws it again.
 */
export class DrawnPieces {
  private readonly groups = new Map<string, { dir: string; pieces: Map<number | string, Promise<string>>; users: number }>();
  /** Folders made, so a group drawn again after it was let go never shares the folder being removed. */
  private made = 0;
  private readonly waiting: { group: string; index: number | string; start: () => void; drop: () => void }[] = [];
  /** Pieces waiting their turn that were drawn ahead, as `group:index`. */
  private readonly aheadOf = new Set<string>();
  private running = 0;

  constructor(private readonly root: string, private readonly atOnce = 2, private readonly keepGroups = 3) {}

  /** Whether piece `index` of `group` is drawn or being drawn, not only in line. */
  begun(group: string, index: number | string) {
    return !!this.groups.get(group)?.pieces.has(index) && !this.waiting.some(w => w.group === group && w.index === index);
  }

  /**
   * The file of piece `index` of `group`, drawn by `draw` into the path it is given unless it is drawn or being drawn.
   * `ahead`: drawn for an ask likely to come, after every piece asked for now.
   */
  get(group: string, index: number | string, draw: (out: string) => Promise<void>, ahead = false): Promise<string> {
    const held = this.group(group);
    const known = held.pieces.get(index);
    if (known) {
      // Asked for now while still waiting its turn as a piece drawn ahead: it goes first.
      if (!ahead) this.promote(group, index);
      return known;
    }
    const piece = new Promise<string>((resolve, reject) => {
      const start = () => {
        this.running++;
        const out = join(held.dir, `${index}.mp4`);
        mkdir(held.dir, { recursive: true })
          .then(() => draw(out))
          .then(() => resolve(out), reject)
          .finally(() => { this.running--; this.next(); });
      };
      const entry = { group, index, start, drop: () => reject(new Error("This version of the edit is no longer kept.")) };
      if (ahead) {
        this.aheadOf.add(`${group}:${index}`);
        this.waiting.push(entry);
      } else this.waiting.splice(this.firstAhead(), 0, entry);
      this.next();
    });
    held.pieces.set(index, piece);
    piece.catch(() => { if (held.pieces.get(index) === piece) held.pieces.delete(index); });
    this.trim();
    return piece;
  }

  /**
   * Run `work`, which reads `group`'s pieces, with the group kept: none of its pieces is dropped and its folder stays
   * until `work` settles, however many other groups are asked for meanwhile.
   */
  async use<T>(group: string, work: () => Promise<T>): Promise<T> {
    const held = this.group(group);
    held.users++;
    this.trim();
    try {
      return await work();
    } finally {
      held.users--;
      if (!held.users) this.trim();
    }
  }

  /** Pieces waiting their turn, drawn ahead ones last. For tests. */
  get queued() { return this.waiting.map(w => `${w.group}:${w.index}`); }

  private group(group: string) {
    let held = this.groups.get(group);
    if (held) {
      // The latest asked for stays longest.
      this.groups.delete(group);
      this.groups.set(group, held);
      return held;
    }
    held = { dir: join(this.root, `${group.replace(/[^\w.-]+/g, "-")}-${++this.made}`), pieces: new Map(), users: 0 };
    this.groups.set(group, held);
    return held;
  }

  /**
   * Let go of the oldest groups past the latest few, never one in use or the one asked for last. With every other
   * group in use, more are kept for a while, and let go as their uses end.
   */
  private trim() {
    const latest = [...this.groups.keys()].at(-1);
    for (const [name, gone] of this.groups) {
      if (this.groups.size <= this.keepGroups) return;
      if (gone.users || name === latest) continue;
      this.groups.delete(name);
      // Its pieces still waiting their turn aren't drawn: they fail, as a piece of a group let go.
      for (let i = this.waiting.length - 1; i >= 0; i--) {
        const entry = this.waiting[i]!;
        if (entry.group !== name) continue;
        this.waiting.splice(i, 1);
        this.aheadOf.delete(`${entry.group}:${entry.index}`);
        entry.drop();
      }
      // A folder that can't be removed (Windows refuses while anything holds a file in it) stays until Scarlet next starts.
      void Promise.allSettled(gone.pieces.values()).then(() => rm(gone.dir, { recursive: true, force: true })).catch(() => {});
    }
  }

  private firstAhead() {
    const at = this.waiting.findIndex(w => this.aheadOf.has(`${w.group}:${w.index}`));
    return at < 0 ? this.waiting.length : at;
  }

  private promote(group: string, index: number | string) {
    const key = `${group}:${index}`;
    if (!this.aheadOf.delete(key)) return;
    const at = this.waiting.findIndex(w => w.group === group && w.index === index);
    if (at < 0) return;
    const [entry] = this.waiting.splice(at, 1);
    this.waiting.splice(this.firstAhead(), 0, entry!);
  }

  private next() {
    while (this.running < this.atOnce && this.waiting.length) {
      const entry = this.waiting.shift()!;
      this.aheadOf.delete(`${entry.group}:${entry.index}`);
      entry.start();
    }
  }
}
