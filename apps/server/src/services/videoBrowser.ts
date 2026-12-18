import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import type { LibraryMediaResponse } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { forbidden, HttpError, notFound } from "../errors.js";
import { isVideoFile, VIDEO_EXTENSIONS } from "./folderMedia.js";
import { boundedVideoAccess, statInTime } from "./videoFolderAccess.js";
import { isInsideDir, oneSpelling, visibleVideoDirectory } from "./videoFolderScan.js";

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

async function startingPlaces(ctx: Ctx, home: string, defaultFolders: string[]): Promise<Location[]> {
  if (videoBrowsingMode(ctx) === "folders") {
    // Scarlet makes a folder of its own when the first video is saved there. Until then there is nothing to open.
    const made = await Promise.all(defaultFolders.map(path => statInTime(path, 1_000).then(() => realpath(path))
      .catch(error => error.code === "ENOENT" ? undefined : path)));
    // The one in the home folder can be a link to the other.
    const own = defaultFolders.filter((_, i) => made[i] && made.indexOf(made[i]) === i);
    return [...own, ...ctx.settings().remoteVideoFolders].map(path => ({ name: basename(path), path }));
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
async function allowed(ctx: Ctx, path: string, defaultFolders: string[]) {
  if (!browsingEnabled(ctx)) return false;
  const real = await realpath(path);
  if (oneSpelling(real) !== oneSpelling(path)) return false;
  const library = await realpath(ctx.paths.root);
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

export async function browseVideos(ctx: Ctx, home: string, defaultFolders: string[], id: string, offset: number,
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
      const places = await startingPlaces(ctx, home, defaultFolders);
      return { ...base, directories: places.map(directory) };
    }
    const listed = locations.get(ctx)?.get(id);
    if (!listed || id !== digest(grant, listed.path)) throw notFound("folder");
    // It may be a link by choice or have become one since. Either way, where it leads is what gets checked and listed.
    const place = { name: listed.name, path: await realpath(listed.path) };
    if (!await allowed(ctx, place.path, defaultFolders)) throw notFound("folder");
    const library = await realpath(ctx.paths.root);
    const entries = (await readdir(place.path, { withFileTypes: true })).filter(entry => {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() ||
          isInsideDir(oneSpelling(library), oneSpelling(join(place.path, entry.name)))) return false;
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
      if (oneSpelling(await realpath(path).catch(() => "")) !== oneSpelling(path)) continue;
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
