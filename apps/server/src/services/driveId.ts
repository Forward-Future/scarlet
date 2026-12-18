import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const VOLUME_ID = `ObjC.import("Foundation");
function run([folder]) {
  const id = Ref();
  $.NSURL.fileURLWithPath(folder).getResourceValueForKeyError(id, "NSURLVolumeUUIDStringKey", null);
  return ObjC.unwrap(id[0]);
}`;

/**
 * The ID a drive or card was given when it was formatted. It has the same one in any port, and no other card has it.
 * `folder` is on the drive, and `dev` is the drive's number now. None when the drive has none, and on Windows, whose
 * number for a drive is its own already.
 */
export async function driveId(folder: string, dev: bigint, byId = "/dev/disk/by-uuid"): Promise<string | undefined> {
  if (process.platform === "linux") {
    for (const id of await readdir(byId)) {
      if ((await stat(join(byId, id), { bigint: true }).catch(() => undefined))?.rdev === dev) return id;
    }
  }
  if (process.platform === "darwin") {
    // macOS remembers the ID from when the drive was connected. `diskutil` reads it from the drive, which wakes one that
    // sleeps.
    const { stdout } = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", VOLUME_ID, folder], { timeout: 10_000 });
    return stdout.trim() || undefined;
  }
  return undefined;
}
