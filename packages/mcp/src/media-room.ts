import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { WATCH_BYTES_A_SECOND, WATCH_LEAST_BYTES_A_SECOND } from "@scarlet/shared";

/** How much of the room watching a whole edit through once may take. The rest is for the passages heard and watched again. */
const WATCHED_ONCE = 0.7;
const megabytes = (bytes: number) => +(bytes / 1e6).toFixed(1);

/**
 * The sound and video a run has been handed to open, against what one conversation of its harness holds
 * (`mediaBytes`). Past that the harness ends the run and loses its work: a final review that had watched a 12-minute
 * edit through went past it on its eighth passage of sound, with nothing reported (2026-12-15).
 */
export function mediaRoom(most: number, folder: () => string | Promise<string>) {
  let handed = 0, told = 0;
  // A conversation carried on after a stop still holds what it opened before, whose files are still in its folder.
  let earlier: Promise<number> | undefined;
  const used = async () => handed + await (earlier ??= (async () => {
    const dir = await folder();
    const files = (await Promise.all(["listen", "watch"].map(async name =>
      (await readdir(join(dir, name)).catch(() => [])).map(file => join(dir, name, file))))).flat();
    return (await Promise.all(files.map(file => stat(file).then(s => s.size, () => 0)))).reduce((sum, size) => sum + size, 0);
  })());
  return {
    /** Before the first file is written, so it isn't counted twice. */
    async add(bytes: number) {
      await used();
      handed += bytes;
    },
    /** The most a clip that plays for `plays` seconds may weigh, out of `whole` seconds to watch, or none when its ordinary size fits. */
    async clip(plays: number, whole = plays) {
      const room = Math.min(most * WATCHED_ONCE * plays / Math.max(whole, plays), most - await used());
      return room < plays * WATCH_BYTES_A_SECOND ? Math.round(Math.max(room, plays * WATCH_LEAST_BYTES_A_SECOND)) : undefined;
    },
    /** What the model should know after a call that handed it something, once half the room is gone. */
    async note() {
      const now = await used();
      if (handed === told || now < most / 2) return undefined;
      told = handed;
      const so = `This run has been handed ${megabytes(now)} MB of sound and video, and one conversation of yours holds about ${megabytes(most)} MB (pictures don't count). Opening a file past that ends the conversation with an error and loses its work.`;
      return now > most
        ? `Don't open this file here. ${so} Judge what is left from pictures and the transcript, or have a subagent open it, whose own conversation starts empty, and finish.`
        : `${so} Hear and watch what matters most first.`;
    },
  };
}
