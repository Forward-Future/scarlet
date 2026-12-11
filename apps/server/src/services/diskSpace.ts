/**
 * Disk-space detection and pre-flight guards for heavy writes (graphics, web videos, database writes).
 * Surfaces a clear HTTP 507 `insufficient_space` error instead of cryptic ffmpeg/PyInstaller/SQLite 500s.
 */
import { statfs } from "node:fs/promises";
import { HttpError } from "../errors.js";

/** Room to leave on the destination drive when bringing a recording into the library. */
export const IMPORT_RESERVE_BYTES = 1024 ** 3;

const OUT_OF_DISK_TEXT =
  /ENOSPC|SQLITE_FULL|no space left on device|database or disk is full|there isn['’]t enough free disk space|not enough (?:free )?(?:disk )?space|insufficient (?:disk |storage )?space/i;

/** Whether an error (or its cause chain) indicates the drive ran out of free space. */
export function isOutOfDiskError(error: unknown, depth = 0): boolean {
  if (!error || depth > 4) return false;
  if (typeof error === "string") return OUT_OF_DISK_TEXT.test(error);
  if (typeof error !== "object") return false;
  const e = error as { code?: unknown; errcode?: unknown; message?: unknown; stderr?: unknown; cause?: unknown };
  if (e.code === "ENOSPC" || e.code === "SQLITE_FULL" || e.errcode === 13) return true;
  if (typeof e.message === "string" && OUT_OF_DISK_TEXT.test(e.message)) return true;
  if (typeof e.stderr === "string" && OUT_OF_DISK_TEXT.test(e.stderr)) return true;
  if (e.cause && e.cause !== error) return isOutOfDiskError(e.cause, depth + 1);
  return false;
}

/** HTTP 507 error matching Scarlet's `out_of_disk` failure-reason telemetry and clear guidance for the editor. */
export function outOfDiskError(what?: string): HttpError {
  const action = what ? ` to ${what}` : "";
  return new HttpError(
    507,
    "insufficient_space",
    `There isn’t enough free disk space${action}. Free up space on the drive (or move the library in Settings → Storage), then try again.`,
  );
}

/** Available free bytes on the filesystem containing `dir`, or undefined when unreadable. */
export async function freeDiskBytes(dir: string): Promise<number | undefined> {
  try {
    const stats = await statfs(dir);
    const bytes = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective minimum-free-space threshold. `SCARLET_MIN_FREE_BYTES` overrides the default
 * (setting `"0"` disables the pre-flight check).
 */
export function minFreeBytes(defaultBytes: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SCARLET_MIN_FREE_BYTES?.trim();
  if (raw !== undefined && /^\d+$/.test(raw)) return Number(raw);
  return defaultBytes;
}

/** Fail fast with HTTP 507 when the drive containing `dir` has fewer than `minBytes` free. */
export async function assertDiskSpace(
  dir: string,
  minBytes: number,
  what: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const required = minFreeBytes(minBytes, env);
  if (required <= 0) return;
  const free = await freeDiskBytes(dir);
  if (free !== undefined && free < required) throw outOfDiskError(what);
}
