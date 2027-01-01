import type { Stats } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

const IGNORED_DIRS = new Set([
  "__macosx",
  "$recycle.bin",
  "system volume information",
  "lost+found",
  "node_modules",
  ".git",
  ".trash",
  ".trashes",
]);
const BUNDLE_DIR_EXTS = new Set([
  ".app",
  ".photoslibrary",
  ".fcpbundle",
  ".imovielibrary",
  ".logicx",
  ".pkg",
  ".framework",
  ".bundle",
  ".xcodeproj",
  ".xcworkspace",
]);

export function visibleVideoDirectory(name: string) {
  const lower = name.toLowerCase();
  return !name.startsWith(".") && !IGNORED_DIRS.has(lower) && !BUNDLE_DIR_EXTS.has(extname(lower));
}

const MAX_DEPTH = 6;
export const MAX_ENTRIES_PER_FOLDER = 5_000;

/** Whether `candidate` is equal to or strictly inside `root` (both canonicalized paths). */
export function isInsideDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function samePathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = resolve(p);
  return platform === "darwin" || platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * One spelling of a path, only to compare it with another. On an exFAT or FAT drive macOS lists a name with its accents
 * apart, and gives the real path of the same file with them joined. Elsewhere those are two names. macOS also has a second
 * path for everything on its data volume, and a real path can be either one.
 */
export function oneSpelling(path: string): string {
  return process.platform === "darwin" ? path.normalize("NFC").replace(/^\/System\/Volumes\/Data(?=\/)/, "") : path;
}

/** Enabling a parent folder must not include Scarlet’s private library through a directory or file link.
 * A folder explicitly chosen inside the library remains available. All paths are canonical. */
export function insidePrivateLibrary(root: string, library: string, candidate: string): boolean {
  const inLibrary = (path: string) => isInsideDir(oneSpelling(library), oneSpelling(path));
  return inLibrary(candidate) && !inLibrary(root);
}

interface FolderFile {
  name: string;
  realPath: string;
  info: Stats;
}

/**
 * Walk one enabled folder, yielding its files before its subfolders. The picker
 * stops after enough videos, while transfer matching also needs audio and images.
 * Keep the entry name for display even when it links to a differently named file.
 * `onError` also says whether it was something inside the folder rather than the folder itself.
 * When `matchName` is supplied, non-matching regular files skip `stat()` after counting
 * toward `MAX_ENTRIES_PER_FOLDER`; symlinks and directories are still resolved and traversed.
 */
export function scanVideoFolder(
  root: string,
  library: string,
  signal?: AbortSignal,
  onError?: (error: unknown, inside: boolean) => void,
  matchName?: (name: string) => boolean,
): AsyncGenerator<FolderFile> {
  const visited = new Set<string>();
  const allowed = (path: string) => isInsideDir(root, path) && !insidePrivateLibrary(root, library, path);
  const skipped = (inside: boolean) => (error: unknown) => { onError?.(error, inside); return null; };
  let scanned = 0;

  async function* walk(dir: string, depth: number): AsyncGenerator<FolderFile> {
    signal?.throwIfAborted();
    if (depth > MAX_DEPTH || scanned >= MAX_ENTRIES_PER_FOLDER) return;
    const current = await realpath(dir).catch(skipped(depth > 0));
    if (!current || !allowed(current)) return;
    const key = samePathKey(current);
    if (visited.has(key)) return;
    visited.add(key);

    const entries = await readdir(current, { withFileTypes: true }).catch(skipped(depth > 0));
    if (!entries) return;
    const subdirs: string[] = [];
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (scanned >= MAX_ENTRIES_PER_FOLDER) break;
      scanned++;
      if (entry.name.startsWith(".")) continue;
      if (matchName && entry.isFile() && !matchName(entry.name)) continue;
      const full = join(current, entry.name);
      const linked = entry.isSymbolicLink();
      const target = linked ? await realpath(full).catch(skipped(true)) : full;
      if (!target || (linked && !allowed(target))) continue;

      // Ordinary directories need no stat. Resolve links before deciding whether to descend.
      const info = linked || entry.isFile() ? await stat(target).catch(skipped(true)) : null;
      if (entry.isDirectory() || (linked && info?.isDirectory())) {
        if (visibleVideoDirectory(entry.name)) subdirs.push(target);
      } else if (info?.isFile()) {
        yield { name: entry.name, realPath: target, info };
      }
    }
    for (const sub of subdirs) {
      if (scanned >= MAX_ENTRIES_PER_FOLDER) break;
      yield* walk(sub, depth + 1);
    }
  }

  return walk(root, 0);
}
