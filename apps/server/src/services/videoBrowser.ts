import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { LibraryMediaResponse } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { forbidden, HttpError, notFound } from "../errors.js";
import { isVideoFile, VIDEO_EXTENSIONS } from "./folderMedia.js";
import { boundedVideoAccess } from "./videoFolderAccess.js";
import { isInsideDir, visibleVideoDirectory } from "./videoFolderScan.js";

type Location = { name: string; path: string };
type Clip = Location & { id: string; size: number; mtimeMs: number; ctimeMs: number; folderName: string; isDefaultFolder: false };
const locations = new WeakMap<Ctx, Map<string, Location>>();
const clips = new WeakMap<Ctx, Map<string, Clip>>();
const pageSize = 100;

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

async function startingPlaces(ctx: Ctx, home: string, defaultFolder: string): Promise<Location[]> {
  if (videoBrowsingMode(ctx) === "folders") {
    return [defaultFolder, ...ctx.settings().remoteVideoFolders].map(path => ({ name: basename(path), path }));
  }
  const places = [{ name: "Home", path: home }];
  if (process.platform === "win32") {
    const drives = await Promise.all(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", async letter => {
      const path = letter + ":\\";
      return (await stat(path).catch(() => null))?.isDirectory() ? { name: letter + ":", path } : null;
    }));
    for (const drive of drives) if (drive) places.push(drive);
  } else {
    places.push({ name: "File system", path: "/" });
    if (process.platform === "darwin") places.push({ name: "Volumes", path: "/Volumes" });
    else places.push({ name: "Media", path: "/media" }, { name: "Mounts", path: "/mnt" });
  }
  return places;
}

function scope(ctx: Ctx) {
  return digest(videoBrowsingMode(ctx), ctx.settings().remoteVideoFolders);
}

// Never accept a path from a peer. Recheck canonical paths and the current grant on every read.
async function allowed(ctx: Ctx, path: string, defaultFolder: string) {
  if (!browsingEnabled(ctx) || await realpath(path) !== path) return false;
  const library = await realpath(ctx.paths.root);
  if (isInsideDir(library, path)) return false;
  if (videoBrowsingMode(ctx) === "computer") return true;
  return [defaultFolder, ...ctx.settings().remoteVideoFolders].some(root => isInsideDir(root, path));
}

async function clipAt(path: string, folderName: string): Promise<Clip | undefined> {
  const info = await stat(path);
  if (!info.isFile() || !await isVideoFile(path)) return;
  const { size, mtimeMs, ctimeMs } = info;
  return { id: "bv_" + digest(path, size, mtimeMs, ctimeMs), path, name: basename(path),
    folderName, isDefaultFolder: false, size, mtimeMs, ctimeMs };
}

export async function browseVideos(ctx: Ctx, home: string, defaultFolder: string, id: string, offset: number,
  signal: AbortSignal): Promise<LibraryMediaResponse> {
  if (!browsingEnabled(ctx)) throw forbidden("Folder browsing is off on this computer.");
  const grant = scope(ctx);
  const result = await boundedVideoAccess(ctx, "browse:" + digest(grant, id, offset), async stop => {
    const directory = ({ path, name }: Location) => {
      const key = digest(grant, path);
      remember(locations, ctx, key, { path, name });
      return { id: key, name };
    };
    const base = { projects: [], canBrowseFolders: true, canSendVideos: true, canCheckFolderVideos: true };
    if (id === "root") {
      const places = await startingPlaces(ctx, home, defaultFolder);
      return { ...base, directories: places.map(directory) };
    }
    const place = locations.get(ctx)?.get(id);
    if (!place || id !== digest(grant, place.path) || !await allowed(ctx, place.path, defaultFolder)) throw notFound("folder");
    const library = await realpath(ctx.paths.root);
    const entries = (await readdir(place.path, { withFileTypes: true })).filter(entry => {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || isInsideDir(library, join(place.path, entry.name))) return false;
      if (entry.isDirectory()) {
        if (place.path === "/" && ["dev", "proc", "sys"].includes(entry.name)) return false;
        return visibleVideoDirectory(entry.name);
      }
      const ext = extname(entry.name).toLowerCase();
      return entry.isFile() && (VIDEO_EXTENSIONS.has(ext) || ext === ".ts");
    });
    const order = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || order.compare(a.name, b.name));
    const directories = [];
    const folderVideos = [];
    for (const entry of entries.slice(offset, offset + pageSize)) {
      stop.throwIfAborted();
      const path = join(place.path, entry.name);
      if (entry.isDirectory()) {
        directories.push(directory({ path, name: entry.name }));
        continue;
      }
      if (await realpath(path).catch(() => null) !== path) continue;
      const clip = await clipAt(path, place.name).catch(() => undefined);
      if (!clip) continue;
      remember(clips, ctx, clip.id, clip);
      folderVideos.push({ id: clip.id, name: clip.name, folderName: clip.folderName, size: clip.size });
    }
    return { ...base, directories, folderVideos, nextOffset: offset + pageSize < entries.length ? offset + pageSize : undefined };
  }, { signal }).catch(error => {
    if (error instanceof HttpError || signal.aborted) throw error;
    if (["EACCES", "EPERM"].includes(error?.code)) throw new HttpError(409, "video_folder_permission", "Allow folder access on the other computer.");
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) throw notFound("folder");
    throw new HttpError(503, "video_folder_unavailable", "The other computer couldn’t open this folder.");
  });
  if (grant !== scope(ctx)) throw forbidden("Folder sharing changed. Refresh and try again.");
  if (!result) throw new HttpError(503, "video_folder_unavailable", "The folder didn’t respond in time.", { reason: "timeout" });
  return result;
}

// Only a previously accepted local transfer job supplies a fallback after the engine restarts.
export async function browsedClip(ctx: Ctx, id: string, defaultFolder: string, signal?: AbortSignal, resumePath?: string) {
  const path = clips.get(ctx)?.get(id)?.path ?? resumePath;
  if (!path || !browsingEnabled(ctx)) return;
  const grant = scope(ctx);
  const clip = await boundedVideoAccess(ctx, "browse-clip:" + digest(grant, id, path), async () => {
    if (!await allowed(ctx, path, defaultFolder)) return null;
    return await clipAt(path, basename(dirname(path))) ?? null;
  }, { signal, metadataOnly: extname(path).toLowerCase() !== ".ts" }).catch(error => {
    if (signal?.aborted) throw error;
    if (["EACCES", "EPERM"].includes(error?.code)) throw new HttpError(409, "video_folder_permission", "Allow folder access on the other computer.");
    return null;
  });
  if (clip === undefined) throw new HttpError(503, "video_folder_unavailable", "The folder didn’t respond in time.", { reason: "timeout" });
  if (clip?.id === id && grant === scope(ctx)) return clip;
}
