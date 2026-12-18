/**
 * A virus scanner, the search indexer or a backup opens a file that was just written. Until it lets go, usually a
 * moment later, Windows refuses to rename or delete that file and the folder it is in.
 */
import { renameSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { logRender } from "./exec.js";

/** What Windows answers meanwhile. A folder that isn't there and a full disk have codes of their own. */
export function isHeldFile(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/** Rename a finished file or folder. One that is held is tried again for up to 3.75 s, then the refusal is thrown. */
export async function renameWithRetry(from: string, to: string, signal?: AbortSignal,
  { retries = 6, delayMs = 250 }: { retries?: number; delayMs?: number } = {}): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fs.rename(from, to);
    } catch (error) {
      if (!isHeldFile(error) || attempt >= retries) throw error;
      // A stop during the wait is thrown above, as the reason its signal gives.
      await delay(delayMs * attempt, undefined, { signal }).catch(() => {});
    }
  }
}

/**
 * The same for a step that can't pause, such as a save's transaction. The engine does nothing else while this waits, so
 * it waits only on Windows, and for no more than 550 ms.
 */
export function renameWithRetrySync(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return renameSync(from, to);
    } catch (error) {
      const wait = [50, 150, 350][attempt];
      if (process.platform !== "win32" || !isHeldFile(error) || wait === undefined) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

/** Delete a file or folder. One that is held is tried again for up to 1.5 s, then the refusal is thrown. */
export async function removeWithRetry(file: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      // Without `maxRetries`: `rm` counts those anew in every folder inside, a minute for a file in a subfolder.
      return await fs.rm(file, { recursive: true, force: true });
    } catch (error) {
      // A file deleted while another program has it open can stay in its folder until that program lets go.
      if (attempt > 5 || !(isHeldFile(error) || (error as NodeJS.ErrnoException).code === "ENOTEMPTY")) throw error;
      await delay(100 * attempt);
    }
  }
}

/** The same for a temporary one once the work in it is over. Left behind, it never takes the place of the work's own result or error. */
export async function removeTemporary(file: string): Promise<void> {
  await removeWithRetry(file).catch((error: NodeJS.ErrnoException) =>
    logRender(() => `[render] couldn't remove ${path.basename(file)}: ${error.code ?? error.message}`));
}
