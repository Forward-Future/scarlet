import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, readlink, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { LibraryMediaResponse, VideoDirectoryGroup, VideoDirectoryIcon } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { forbidden, HttpError, notFound } from "../errors.js";
import { isVideoFile, VIDEO_EXTENSIONS } from "./folderMedia.js";
import { boundedVideoAccess, statInTime } from "./videoFolderAccess.js";
import { isInsideDir, oneSpelling, samePathKey, visibleVideoDirectory } from "./videoFolderScan.js";

export interface StandardVideoFolder {
  name: string;
  path: string;
}

type Location = { name: string; path: string; icon?: VideoDirectoryIcon; group?: VideoDirectoryGroup; detail?: string };
type Clip = Location & { id: string; size: number; mtimeMs: number; ctimeMs: number; folderName: string; isDefaultFolder: false };
const locations = new WeakMap<Ctx, Map<string, { name: string; path: string }>>();
const clips = new WeakMap<Ctx, Map<string, Clip>>();
const stuckProtectedReads = new WeakMap<Ctx, Set<string>>();
const pageSize = 100;
const directoryOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const browseTimeoutMs = 4_000;
const browseSlotWaitMs = 1_500;
const entryConcurrency = 4;

function inTime<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
  return Promise.race([work.catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

function standardFolderIcon(name: string): VideoDirectoryIcon {
  if (name === "Movies" || name === "Videos") return "film";
  if (name === "Downloads") return "download";
  if (name === "Desktop") return "monitor";
  return "folder";
}

function stuckSet(ctx: Ctx) {
  let set = stuckProtectedReads.get(ctx);
  if (!set) stuckProtectedReads.set(ctx, set = new Set());
  return set;
}

/**
 * Folders where macOS synchronously blocks `opendir`/`readdir` while waiting for a Files and Folders
 * permission prompt (or delaying it while the screen is locked).
 */
export function isMacProtectedFolder(canonicalPath: string, canonicalHome: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  const target = samePathKey(oneSpelling(canonicalPath), platform);
  const home = samePathKey(oneSpelling(canonicalHome), platform);
  if (["Desktop", "Downloads", "Documents"].some(name => isInsideDir(samePathKey(join(home, name), platform), target))) {
    return true;
  }
  // Startup volume links (e.g. /Volumes/Macintosh HD) resolve to "/"; mounted drives stay under /Volumes.
  const volumes = samePathKey("/Volumes", platform);
  return target !== volumes && isInsideDir(volumes, target);
}

function remember<T>(cache: WeakMap<Ctx, Map<string, T>>, ctx: Ctx, id: string, value: T) {
  let map = cache.get(ctx);
  if (!map) cache.set(ctx, map = new Map());
  map.delete(id);
  map.set(id, value);
  if (map.size > 10000) map.delete(map.keys().next().value!);
}

function digest(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 32);
}

export function videoBrowsingMode(ctx: Ctx) {
  return ctx.settings().videoBrowsing ?? "computer";
}

export function browsingEnabled(ctx: Ctx) {
  const mode = videoBrowsingMode(ctx);
  return mode === "folders" || mode === "computer";
}

async function startingPlaces(
  ctx: Ctx,
  home: string,
  defaultFolders: string[],
  standardFolders: readonly StandardVideoFolder[] = [],
): Promise<Location[]> {
  if (videoBrowsingMode(ctx) === "folders") {
    // Scarlet makes a folder of its own when the first video is saved there. Until then there is nothing to open.
    const made = await Promise.all(defaultFolders.map(path => statInTime(path, 1_000).then(() => realpath(path))
      .catch(error => error.code === "ENOENT" ? undefined : path)));
    // The one in the home folder can be a link to the other.
    const own = defaultFolders.filter((_, i) => made[i] && made.indexOf(made[i]) === i);
    return [...own, ...ctx.settings().remoteVideoFolders].map(path => ({ name: basename(path), path }));
  }

  const platform = process.platform;
  const env = ctx.options.env ?? process.env;
  const keyOf = (path: string) => samePathKey(oneSpelling(path), platform);
  const [library, homeReal] = await Promise.all([
    realpath(ctx.paths.root).catch(() => undefined),
    statInTime(home, 500).then(() => realpath(home)).catch(() => undefined),
  ]);
  const inLibrary = (path: string) => Boolean(library && isInsideDir(oneSpelling(library), oneSpelling(path)));
  const homeKeys = new Set([keyOf(home), ...(homeReal ? [keyOf(homeReal)] : [])]);
  const seen = new Set<string>(homeKeys);

  const checked = await Promise.all(standardFolders.map(async folder => {
    try {
      const info = await statInTime(folder.path, 500);
      if (!info.isDirectory()) return;
      const real = await realpath(folder.path).catch(() => undefined);
      if (real && inLibrary(real)) return;
      return { folder, key: keyOf(real ?? folder.path) };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // Keep a folder macOS/Windows gates behind a permission error so opening it reports the real reason.
      if (code === "EACCES" || code === "EPERM") return { folder, key: keyOf(folder.path) };
      return;
    }
  }));

  const primary: Location[] = [];
  for (const item of checked) {
    if (!item || seen.has(item.key)) continue;
    seen.add(item.key);
    primary.push({ name: item.folder.name, path: item.folder.path, icon: standardFolderIcon(item.folder.name) });
  }
  primary.push({ name: "Home", path: home, icon: "home" });

  const drives: Location[] = [];
  const more: Location[] = [];
  if (platform === "win32") {
    const systemDrive = (env.SystemDrive ?? "C:").replace(/\\+$/, "").toUpperCase();
    const found = await Promise.all(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", async letter => {
      const path = letter + ":\\";
      const info = await statInTime(path, 500).catch(() => undefined);
      return info?.isDirectory() ? { name: letter + ":", path } : undefined;
    }));
    for (const drive of found) {
      if (!drive) continue;
      if (drive.name === systemDrive) {
        more.push({ ...drive, icon: "drive", group: "more", detail: "Entire drive" });
      } else {
        const key = keyOf(drive.path);
        if (seen.has(key) || inLibrary(drive.path)) continue;
        seen.add(key);
        drives.push({ ...drive, icon: "drive", group: "drives" });
      }
    }
  } else if (platform === "darwin") {
    const entries = await inTime(readdir("/Volumes", { withFileTypes: true }) as Promise<Dirent[]>, 500) ?? [];
    entries.sort((a, b) => directoryOrder.compare(a.name, b.name));
    let startupDisk = "Macintosh HD";
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join("/Volumes", entry.name);
      if (entry.isSymbolicLink()) {
        if (await inTime(readlink(full), 250) === "/") startupDisk = entry.name;
        continue;
      }
      if (!entry.isDirectory() || !visibleVideoDirectory(entry.name)) continue;
      const key = keyOf(full);
      if (seen.has(key) || inLibrary(full)) continue;
      seen.add(key);
      drives.push({ name: entry.name, path: full, icon: "drive", group: "drives" });
    }
    more.push({ name: startupDisk, path: "/", icon: "drive", group: "more", detail: "Entire drive" });
  } else {
    const user = env.USER || env.LOGNAME;
    const validUser = Boolean(user && !user.includes("/") && !user.includes("\\") && user !== "." && user !== "..");
    const mountRoots = [...(validUser ? [`/media/${user}`, `/run/media/${user}`] : []), "/mnt"];
    const listings = await Promise.all(mountRoots.map(async mountRoot => ({
      mountRoot,
      entries: await inTime(readdir(mountRoot, { withFileTypes: true }) as Promise<Dirent[]>, 500) ?? [],
    })));
    for (const { mountRoot, entries } of listings) {
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isDirectory() || !visibleVideoDirectory(entry.name)) continue;
        const full = join(mountRoot, entry.name);
        const key = keyOf(full);
        if (seen.has(key) || inLibrary(full)) continue;
        seen.add(key);
        drives.push({ name: entry.name, path: full, icon: "drive", group: "drives" });
      }
    }
    drives.sort((a, b) => directoryOrder.compare(a.name, b.name));
    more.push({ name: "File system", path: "/", icon: "drive", group: "more", detail: "Entire drive" });
  }

  return [...primary, ...drives, ...more];
}

function scope(ctx: Ctx) {
  return digest(videoBrowsingMode(ctx), ctx.settings().remoteVideoFolders);
}

// Never accept a path from a peer. Recheck canonical paths and the current grant on every read.
async function allowed(ctx: Ctx, path: string, defaultFolders: string[], resolved?: { real: string; library: string }) {
  if (!browsingEnabled(ctx)) return false;
  const real = resolved?.real ?? await realpath(path);
  if (oneSpelling(real) !== oneSpelling(path)) return false;
  const library = resolved?.library ?? await realpath(ctx.paths.root);
  if (isInsideDir(oneSpelling(library), oneSpelling(real))) return false;
  if (videoBrowsingMode(ctx) === "computer") return true;
  const shared = [...defaultFolders, ...ctx.settings().remoteVideoFolders];
  if (shared.some(folder => isInsideDir(folder, real))) return true;
  // A shared folder can be a link, or sit under one. Those on a drive that doesn't answer must not hold up the others.
  const targets = await Promise.all(shared.map(folder => statInTime(folder, 500).then(() => realpath(folder)).catch(() => undefined)));
  return targets.some(target => target && isInsideDir(target, real));
}

async function clipAt(path: string, folderName: string): Promise<Clip | undefined> {
  const info = await stat(path);
  if (!info.isFile() || !await isVideoFile(path)) return;
  const { size, mtimeMs, ctimeMs } = info;
  // The change time stays out of the id. It also moves with a tag, or when the video is opened on its own computer.
  return { id: "bv_" + digest(path, size, mtimeMs), path, name: basename(path),
    folderName, isDefaultFolder: false, size, mtimeMs, ctimeMs };
}

export async function browseVideos(
  ctx: Ctx,
  home: string,
  defaultFolders: string[],
  id: string,
  offset: number,
  signal: AbortSignal,
  standardFolders: readonly StandardVideoFolder[] = [],
): Promise<LibraryMediaResponse> {
  if (!browsingEnabled(ctx)) throw forbidden("Folder browsing is off on this computer.");
  const grant = scope(ctx);
  const key = "browse:" + digest(grant, id, offset);
  const result = await boundedVideoAccess(ctx, key, async stop => {
    const directory = ({ path, name, icon, group, detail }: Location) => {
      const dirKey = digest(grant, path);
      remember(locations, ctx, dirKey, { path, name });
      return { id: dirKey, name, ...(icon && { icon }), ...(group && { group }), ...(detail && { detail }) };
    };
    const base = { projects: [], canBrowseFolders: true, canSendVideos: true, canCheckFolderVideos: true };
    if (id === "root") {
      const places = await startingPlaces(ctx, home, defaultFolders, standardFolders);
      return { ...base, directories: places.map(directory) };
    }
    const listed = locations.get(ctx)?.get(id);
    if (!listed || id !== digest(grant, listed.path)) throw notFound("folder");
    // It may be a link by choice or have become one since. Either way, where it leads is what gets checked and listed.
    const [real, library, homeReal] = await Promise.all([
      realpath(listed.path),
      realpath(ctx.paths.root),
      realpath(home).catch(() => home),
    ]);
    const place = { name: listed.name, path: real };
    if (!await allowed(ctx, place.path, defaultFolders, { real, library })) throw notFound("folder");
    const protectedFolder = isMacProtectedFolder(place.path, homeReal);
    if (protectedFolder) stuckSet(ctx).add(key);
    let rawEntries;
    try {
      rawEntries = await readdir(place.path, { withFileTypes: true });
    } finally {
      if (protectedFolder) stuckProtectedReads.get(ctx)?.delete(key);
    }
    stop.throwIfAborted();
    const entries = rawEntries.filter(entry => {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() ||
          isInsideDir(oneSpelling(library), oneSpelling(join(place.path, entry.name)))) return false;
      if (entry.isDirectory()) {
        if (place.path === "/" && ["dev", "proc", "sys"].includes(entry.name)) return false;
        return visibleVideoDirectory(entry.name);
      }
      const ext = extname(entry.name).toLowerCase();
      return entry.isFile() && (VIDEO_EXTENSIONS.has(ext) || ext === ".ts");
    });
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || directoryOrder.compare(a.name, b.name));
    const directories = [];
    const filePaths: string[] = [];
    for (const entry of entries.slice(offset, offset + pageSize)) {
      const path = join(place.path, entry.name);
      if (entry.isDirectory()) directories.push(directory({ path, name: entry.name }));
      else filePaths.push(path);
    }
    const resolvedClips = new Array<Clip | undefined>(filePaths.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < filePaths.length) {
        stop.throwIfAborted();
        const slot = cursor++;
        const path = filePaths[slot]!;
        if (oneSpelling(await realpath(path).catch(() => "")) !== oneSpelling(path)) continue;
        stop.throwIfAborted();
        resolvedClips[slot] = await clipAt(path, place.name).catch(() => undefined);
      }
    };
    await Promise.all(Array.from({ length: Math.min(entryConcurrency, filePaths.length) }, () => worker()));
    const folderVideos = [];
    for (const clip of resolvedClips) {
      if (!clip) continue;
      remember(clips, ctx, clip.id, clip);
      folderVideos.push({ id: clip.id, name: clip.name, folderName: clip.folderName, size: clip.size });
    }
    return { ...base, directories, folderVideos, nextOffset: offset + pageSize < entries.length ? offset + pageSize : undefined };
  }, id === "root"
    ? { signal, pool: "metadata" }
    : { signal, pool: "browse", timeoutMs: browseTimeoutMs, slotWaitMs: browseSlotWaitMs },
  ).catch(error => {
    if (error instanceof HttpError || signal.aborted) throw error;
    if (["EACCES", "EPERM"].includes(error?.code)) throw new HttpError(409, "video_folder_permission", "Allow folder access on the other computer.");
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) throw notFound("folder");
    throw new HttpError(503, "video_folder_unavailable", "The other computer couldn’t open this folder.");
  });
  if (grant !== scope(ctx)) throw forbidden("Folder sharing changed. Refresh and try again.");
  if (!result) {
    const mayNeedPermission = id !== "root" && Boolean(stuckProtectedReads.get(ctx)?.has(key));
    ctx.log(`[media] browsing a folder timed out${mayNeedPermission ? "; macOS may be waiting for permission" : ""}`);
    throw new HttpError(503, "video_folder_unavailable",
      mayNeedPermission
        ? "The folder didn’t respond in time. macOS may be waiting for permission to open it."
        : "The folder didn’t respond in time.",
      { reason: "timeout", ...(mayNeedPermission && { mayNeedPermission: true }) });
  }
  return result;
}

// Only a previously accepted local transfer job supplies a fallback after the engine restarts.
export async function browsedClip(ctx: Ctx, id: string, defaultFolders: string[], signal?: AbortSignal, resumePath?: string) {
  const path = clips.get(ctx)?.get(id)?.path ?? resumePath;
  if (!path || !browsingEnabled(ctx)) return;
  const grant = scope(ctx);
  const clip = await boundedVideoAccess(ctx, "browse-clip:" + digest(grant, id, path), async () => {
    if (!await allowed(ctx, path, defaultFolders)) return null;
    return await clipAt(path, basename(dirname(path))) ?? null;
  }, { signal, metadataOnly: extname(path).toLowerCase() !== ".ts" }).catch(error => {
    if (signal?.aborted) throw error;
    if (["EACCES", "EPERM"].includes(error?.code)) throw new HttpError(409, "video_folder_permission", "Allow folder access on the other computer.");
    return null;
  });
  if (clip === undefined) throw new HttpError(503, "video_folder_unavailable", "The folder didn’t respond in time.", { reason: "timeout" });
  if (!clip || grant !== scope(ctx)) return;
  // A copy queued by an earlier Scarlet has an id with the change time in it.
  if (id === clip.id || id === "bv_" + digest(clip.path, clip.size, clip.mtimeMs, clip.ctimeMs)) return { ...clip, id };
}
