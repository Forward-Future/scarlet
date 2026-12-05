import { accessSync, constants, statSync } from "node:fs";

/** An optional runtime can be missing, an empty placeholder, or locked during an update. None should block startup. */
export function usableFile(path: string, mode = constants.R_OK) {
  try {
    const file = statSync(path);
    if (!file.isFile() || file.size === 0) return false;
    accessSync(path, mode);
    return true;
  } catch { return false; }
}
