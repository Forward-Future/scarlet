import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, type Stats } from "node:fs";
import { lstat, link, open, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { graphicFileStamp, rememberGraphicStamp } from "./graphicStamp.js";
import { extractSeekableGraphic } from "./seekableGraphic.js";

interface GraphicRef {
  path: string;
  storage?: string;
  id?: string;
  kind?: string;
  hash?: string;
  hasAudio?: boolean;
  graphic?: { source?: string };
  provenance?: { by?: string };
}

/** Only the library's own silent, redrawable movies have a packed representation. */
export function packedGraphicPath(root: string, asset: GraphicRef): string | undefined {
  if ((asset.storage !== undefined && asset.storage !== "library") || asset.kind !== "graphic" || asset.hasAudio || asset.provenance?.by !== "agent" ||
      !asset.id || !/^med_[a-zA-Z0-9]+$/.test(asset.id) || asset.path !== asset.id + ".mov" ||
      !asset.hash || !/^[a-f0-9]{64}$/.test(asset.hash) || !asset.graphic?.source?.match(/^graphics\/gfx_[a-zA-Z0-9]+\/index\.html$/)) return;
  return resolve(root, asset.path + ".zst");
}

const restoring = new Map<string, Promise<string | undefined>>();
const info = (path: string) => lstat(path).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== "ENOENT") throw e;
  return undefined;
});

function matches(before: Stats, after: Stats | undefined) {
  return after?.isFile() && before.dev === after.dev && before.ino === after.ino &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

async function publish(staged: string, path: string) {
  try {
    await link(staged, path);
  } catch (error) {
    // A library can be copied to a drive without hard links. Only rename a complete, verified
    // movie within its own directory, checking for another publisher just before the rename.
    if (!["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    if (lstatSync(path, { throwIfNoEntry: false })) throw Object.assign(new Error("Graphic already exists."), { code: "EEXIST" });
    renameSync(staged, path);
    return;
  }
  await unlink(staged);
}

/** A crash between publication and removal leaves both good copies. */
async function restore(archive: string, hash: string) {
  const root = dirname(archive);
  const path = archive.slice(0, -4);
  if (!(await info(root))?.isDirectory()) return;
  const existing = await info(path);
  if (existing) return existing.isFile() ? path : undefined;
  const packed = await info(archive);
  if (!packed?.isFile()) return (await info(path))?.isFile() ? path : undefined;
  const original = graphicFileStamp(path, { path: basename(path), kind: "graphic", hash }, undefined);
  const staged = join(root, "." + randomUUID() + ".part");
  let owned = false;
  try {
    await extractSeekableGraphic(archive, staged, { sourceHash: hash });
    owned = true;
    if (!matches(packed, await info(archive))) {
      if ((await info(path))?.isFile()) return path;
      throw new Error("The stored graphic changed while being read.");
    }
    const verified = await lstat(staged);
    await publish(staged, path);
    owned = false;
    const movie = await lstat(path);
    if (movie.dev !== verified.dev || movie.ino !== verified.ino || movie.size !== verified.size ||
        movie.mtimeMs !== verified.mtimeMs || !movie.isFile()) throw new Error("The restored movie was replaced.");
    if (original) rememberGraphicStamp(path, hash, original, movie, false);
    try {
      if (process.platform !== "win32") {
        const directory = await open(root, "r");
        try { await directory.sync(); } finally { await directory.close(); }
      }
      if (matches(movie, await info(path)) && matches(packed, await info(archive))) await unlink(archive);
    } catch { /* Keep both copies if the folder cannot be synced or the archive is still in use. */ }
    return path;
  } catch (error) {
    if (["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "") && (await info(path))?.isFile()) return path;
    throw error;
  } finally {
    if (owned) await unlink(staged).catch(() => {});
  }
}

// A large render may inspect every source at once. Bound outstanding decompressions and file writes.
let active = 0;
const waiting: (() => void)[] = [];
async function boundedRestore(archive: string, hash: string) {
  if (active < 2) active++;
  else await new Promise<void>(start => waiting.push(start));
  try {
    return await restore(archive, hash);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/** Share a restoration across preview, export and inspection. A cancelled seek must not cancel another reader. */
export async function restoreGraphicFile(mediaRoot: string, asset: GraphicRef, signal?: AbortSignal) {
  const archive = packedGraphicPath(mediaRoot, asset);
  if (!archive) return;
  signal?.throwIfAborted();
  const key = archive + ":" + asset.hash;
  let pending = restoring.get(key);
  if (!pending) {
    pending = boundedRestore(archive, asset.hash!).finally(() => restoring.delete(key));
    restoring.set(key, pending);
  }
  const file = await pending;
  signal?.throwIfAborted();
  return file;
}
