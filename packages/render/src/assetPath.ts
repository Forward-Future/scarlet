import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { restoreGraphicFile } from "./graphicRestore.js";

function containsFile(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Check the spelling before touching the filesystem (including UNC paths),
 * then check the real target so symlinks cannot leave the trusted directory. */
export function fileInDirectory(directory: string, name: string): string | undefined {
  const root = path.resolve(directory);
  const file = path.resolve(root, name);
  if (!containsFile(root, file)) return undefined;
  try {
    const target = fs.realpathSync(file);
    return containsFile(fs.realpathSync(root), target) && fs.statSync(target).isFile() ? target : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether nothing is at a name inside a directory: its file was deleted. False for anything there that
 * `fileInDirectory` refuses, and for a name under a link that leaves the directory. Undefined for a name outside it.
 */
export function missingInDirectory(directory: string, name: string): boolean | undefined {
  const root = path.resolve(directory);
  const file = path.resolve(root, name);
  if (!containsFile(root, file)) return undefined;
  const there = (at: string) => !!fs.lstatSync(at, { throwIfNoEntry: false });
  try {
    if (there(file)) return false;
    let folder = path.dirname(file);
    while (containsFile(root, folder) && !there(folder)) folder = path.dirname(folder);
    return !containsFile(root, folder) || containsFile(fs.realpathSync(root), fs.realpathSync(folder));
  } catch {
    return false;
  }
}

/**
 * Resolve request-time paths asynchronously so a busy media drive does not hold up other engine requests.
 */
export function fileInDirectoryAsync(directory: string, name: string): Promise<string | undefined> {
  return resolveInDirectory(directory, name);
}

async function resolveInDirectory(directory: string, name: string, asset?: MediaPathRef, signal?: AbortSignal): Promise<string | undefined> {
  const root = path.resolve(directory);
  const file = path.resolve(root, name);
  if (!containsFile(root, file)) return undefined;
  try {
    const [target, realRoot] = await Promise.all([fs.promises.realpath(file), fs.promises.realpath(root)]);
    return containsFile(realRoot, target) && (await fs.promises.stat(target)).isFile() ? target : undefined;
  } catch (error) {
    // Recheck confinement after publication, just as for an already present original.
    if (asset && (error as NodeJS.ErrnoException).code === "ENOENT" && name.endsWith(".mov") &&
        await restoreGraphicFile(directory, asset, signal)) return fileInDirectoryAsync(directory, name);
    return undefined;
  }
}

export interface MediaPathRef {
  path: string;
  storage?: "library" | "linked";
}

export function isLinkedMedia(asset: Pick<MediaPathRef, "storage">): boolean {
  return asset.storage === "linked";
}

/**
 * Resolve a media asset's on-disk path without touching the filesystem.
 * Library assets stay relative to `mediaRoot`; linked assets use their recorded absolute path.
 */
export function mediaFilePath(mediaRoot: string, asset: MediaPathRef): string {
  if (asset.storage === "linked") return path.resolve(asset.path);
  return path.join(mediaRoot, asset.path);
}

// A drive waking up, a sync client or a burst of opens can briefly refuse either lookup.
// Retry the full check once at the recorded location. Never search for an alternative file.
function retryLinkedLookup(error: unknown): boolean {
  return ["EBUSY", "EAGAIN", "EPERM", "EACCES", "EMFILE", "ENFILE", "ESTALE"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

/**
 * Resolve and verify an existing media file synchronously.
 * Library assets are strictly confined inside `mediaRoot`; linked assets must be an absolute path to a real file.
 */
export function resolveMediaFile(mediaRoot: string, asset: MediaPathRef): string | undefined {
  if (asset.storage === "linked") {
    if (!asset.path || asset.path.includes("\0") || !path.isAbsolute(asset.path)) return undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const target = fs.realpathSync(asset.path);
        return fs.statSync(target).isFile() ? target : undefined;
      } catch (error) {
        if (attempt || !retryLinkedLookup(error)) return undefined;
      }
    }
  }
  return fileInDirectory(mediaRoot, asset.path);
}

/**
 * Resolve and verify an existing media file asynchronously.
 * Library assets are strictly confined inside `mediaRoot`; linked assets must be an absolute path to a real file.
 */
export async function resolveMediaFileAsync(mediaRoot: string, asset: MediaPathRef, signal?: AbortSignal,
  options?: { retryMissing?: boolean }): Promise<string | undefined> {
  if (asset.storage === "linked") {
    if (!asset.path || asset.path.includes("\0") || !path.isAbsolute(asset.path)) return undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        const target = await fs.promises.realpath(asset.path);
        return (await fs.promises.stat(target)).isFile() ? target : undefined;
      } catch (error) {
        // A cloud folder can briefly look empty. Only retry a requested source, never every poster in a library scan.
        const missing = options?.retryMissing && (error as NodeJS.ErrnoException)?.code === "ENOENT";
        if (attempt || (!missing && !retryLinkedLookup(error))) return undefined;
        await delay(50, undefined, { signal });
      }
    }
  }
  return resolveInDirectory(mediaRoot, asset.path, asset, signal);
}
