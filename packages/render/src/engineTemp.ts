import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let directory: string | undefined;

/**
 * This engine's own folder for the tables FFmpeg reads. Every account on a Linux computer shares /tmp, so a file under a
 * known name there may be somebody else's. Its process is in the name, so a later start can clear it (`leftovers.ts`).
 */
export function engineTempFolder(): string {
  if (!directory || !existsSync(directory)) {
    const created = mkdtempSync(join(tmpdir(), `scarlet-luts-${process.pid}-`));
    directory = created;
    process.once("exit", () => {
      try { rmSync(created, { recursive: true, force: true }); } catch { /* The OS can clear a busy temporary file. */ }
    });
  }
  return directory;
}
