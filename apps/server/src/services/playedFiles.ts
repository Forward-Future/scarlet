import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";
import type { Ctx } from "../context.js";
import { rememberLast } from "../util.js";

/** A file that is played on and on is noted this often at most. A clean-up that spares what plays has to wait longer. */
export const NOTE_EVERY_MS = 10 * 60_000;
/** What nobody played for this long is as good as never played. */
const FORGET_MS = 30 * 86_400_000;

const noted = new WeakMap<Ctx, Map<string, number>>();

/**
 * The file under each of its names: on a drive without clones, a playback file is a hard link to its section. Its number
 * is read whole. Windows gives longer ones than plain `Stats` can hold, where files made one after another share one.
 */
const fileId = (info: BigIntStats) => `${info.ino}-${info.size}`;

/**
 * Notes that one of Scarlet's own playback files was handed to the player, for the clean-up (`trimPlaybackCache`) to
 * keep what was just watched: most systems don't note that a file was read again. The note is kept in the library, not
 * in the file's own times. Scarlet knows a file it has probed, measured or drawn from by those, and would do it again.
 */
export function notePlayed(ctx: Ctx, file: string): void {
  void ctx.track(stat(file, { bigint: true }).then(info => {
    let last = noted.get(ctx);
    if (!last) noted.set(ctx, last = new Map());
    const id = fileId(info), now = Date.now();
    if (!info.ino || (last.get(id) ?? 0) > now - NOTE_EVERY_MS) return;
    ctx.db.unsynced(() => ctx.db.prepare("INSERT OR REPLACE INTO played_files (file, played_at) VALUES (?, ?)").run(id, now));
    rememberLast(last, id, now, 1000);
  }).catch(() => { /* Just cleared, or the library is busy or can't be written to. The file plays all the same. */ }));
}

/** When each file was last noted, or 0, for one pass of the clean-up. */
export function lastPlayed(ctx: Ctx, nowMs: number): (info: BigIntStats) => number {
  try {
    ctx.db.unsynced(() => ctx.db.prepare("DELETE FROM played_files WHERE played_at < ?").run(nowMs - FORGET_MS));
  } catch { /* The library is busy or its drive is full. The clean-up goes on, and old notes can go the next time. */ }
  const note = ctx.db.prepare("SELECT played_at AS at FROM played_files WHERE file = ?");
  return info => (note.get(fileId(info)) as { at: number } | undefined)?.at ?? 0;
}
