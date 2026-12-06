import type { Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

const MAX_DEPTH = 6;
const MAX_ENTRIES_PER_FOLDER = 5_000;
const IGNORED_DIRS = new Set(["__macosx", "$recycle.bin", "system volume information", "node_modules"]);
const BUNDLE_DIR_EXTS = new Set([
  ".app", ".photoslibrary", ".fcpbundle", ".imovielibrary", ".logicx",
  ".pkg", ".framework", ".bundle", ".xcodeproj", ".xcworkspace",
]);

export interface AllowedVideoFolderRoot {
  path: string;
  realPath: string;
  name: string;
  isDefaultFolder: boolean;
}

/** Whether `candidate` is equal to or strictly inside `root` (both canonicalized paths). */
export function isInsideDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function samePathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = resolve(p);
  return platform === "darwin" || platform === "win32" ? normalized.toLowerCase() : normalized;
}

interface FolderFile {
  root: AllowedVideoFolderRoot;
  name: string;
  realPath: string;
  info: Stats;
}

/** Visit files before subfolders, with a separate budget for each enabled folder.
 * Listings filter for videos. Transfers can reuse other media from the same folders. */
export async function* filesInVideoFolders(
  roots: readonly AllowedVideoFolderRoot[],
  libraryReal: string,
  signal?: AbortSignal,
): AsyncGenerator<FolderFile> {
  for (const root of roots) {
    const visited = new Set<string>();
    // Enabling a parent folder doesn't enable Scarlet's private library, even through a link.
    const skipLibrary = !isInsideDir(libraryReal, root.realPath);
    const allowed = (path: string) =>
      isInsideDir(root.realPath, path) && !(skipLibrary && isInsideDir(libraryReal, path));
    let scanned = 0;

    async function* walk(dir: string, depth: number): AsyncGenerator<FolderFile> {
      signal?.throwIfAborted();
      if (depth > MAX_DEPTH || scanned >= MAX_ENTRIES_PER_FOLDER) return;
      const dirReal = await realpath(dir).catch(() => null);
      if (!dirReal || !allowed(dirReal)) return;
      const key = samePathKey(dirReal);
      if (visited.has(key)) return;
      visited.add(key);

      const entries = await readdir(dirReal, { withFileTypes: true }).catch(() => []);
      const subdirs: string[] = [];
      for (const entry of entries) {
        signal?.throwIfAborted();
        if (scanned >= MAX_ENTRIES_PER_FOLDER) return;
        scanned++;
        if (entry.name.startsWith(".")) continue;
        const full = join(dirReal, entry.name);
        const link = entry.isSymbolicLink();
        if (!link && !entry.isDirectory() && !entry.isFile()) continue;
        const path = link ? await realpath(full).catch(() => null) : full;
        if (!path || (link && !allowed(path))) continue;
        const info = entry.isDirectory() ? undefined : await stat(path).catch(() => null);
        if (entry.isDirectory() || (link && info?.isDirectory())) {
          const lower = entry.name.toLowerCase();
          if (!IGNORED_DIRS.has(lower) && !BUNDLE_DIR_EXTS.has(extname(lower))) subdirs.push(path);
        } else if (info?.isFile()) {
          yield { root, name: entry.name, realPath: path, info };
        }
      }
      for (const sub of subdirs) {
        if (scanned >= MAX_ENTRIES_PER_FOLDER) break;
        yield* walk(sub, depth + 1);
      }
    }

    yield* walk(root.realPath, 0);
  }
}
