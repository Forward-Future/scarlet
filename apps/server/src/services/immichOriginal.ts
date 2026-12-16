import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import { extname, join, parse, relative, resolve } from "node:path";
import { badRequest, forbidden, HttpError } from "../errors.js";
import { sameStamp, type FileStamp } from "../util.js";
import { VIDEO_EXTENSIONS } from "./folderMedia.js";
import { localPath } from "./requestedMedia.js";

export type ImmichFolder = Readonly<{
  root: string; serverFolder: string; dev: bigint; ino: bigint;
  mount?: { identity: string; paths: ReadonlySet<string> };
}>;
type Video = { originalPath?: string; checksum?: string };
type Unavailable = { reason: string };
type Original = { path: string; stamp: FileStamp };
type Verified = Original & { hash: string; verify: (linkedPath?: string) => Promise<void> };

const changed = () => forbidden("The original changed. Refresh the album and try again.");
const unavailable = "Check that the original is mounted and readable.";
const invalidPart = (part: string) => !part || part.startsWith(".") || /[\\:\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(part) ||
  (process.platform === "win32" && (/[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)));

export function validImmichPath(path: string) {
  return !path.replace(/^\//, "").split("/").some(invalidPart);
}

/** Pin the chosen directory for this connection. Immich may use relative paths such as upload/library. */
export async function approveImmichFolder(localFolder: string, serverFolder: string): Promise<ImmichFolder> {
  const prefix = serverFolder.replace(/\/$/, "");
  if (!validImmichPath(prefix)) {
    throw badRequest("invalid_immich_folder", "Immich did not share a safe folder path.");
  }
  const root = resolve(localPath(localFolder));
  const info = await lstat(root, { bigint: true }).catch(() => undefined);
  const canonical = await realpath(root).catch(() => undefined);
  if (!info?.isDirectory() || !info.ino || !canonical || relative(root, canonical) || root === parse(root).root) {
    throw badRequest("invalid_immich_folder", "Check that the network drive is connected and refresh the album.");
  }
  return { root: canonical, serverFolder: prefix, dev: info.dev, ino: info.ino };
}

async function inspect(folder: ImmichFolder, parts: string[]) {
  const root = await lstat(folder.root, { bigint: true });
  if (!root.isDirectory() || root.dev !== folder.dev || root.ino !== folder.ino) {
    throw forbidden("The drive or folder changed. Refresh the album.");
  }
  // Reject links and nested mounts before descending into each directory.
  let path = folder.root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    const dir = await lstat(path, { bigint: true });
    if (!dir.isDirectory() || dir.dev !== folder.dev) throw forbidden(unavailable);
  }
  path = join(path, parts.at(-1)!);
  const info = await lstat(path, { bigint: true });
  if (!info.isFile() || !info.size || !info.ino || info.dev !== folder.dev || info.nlink !== 1n ||
      relative(path, await realpath(path))) throw forbidden(unavailable);
  return { path, info };
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Preserve Node's fractional milliseconds for comparison with existing linked media.
const milliseconds = (ns: bigint) => Number(ns / 1_000_000n) + Number(ns % 1_000_000n) / 1_000_000;

export function resolveImmichOriginal(folder: ImmichFolder, video: Video): Promise<Original | Unavailable>;
export function resolveImmichOriginal(folder: ImmichFolder, video: Video, signal: AbortSignal, expected?: FileStamp): Promise<Verified | Unavailable>;
export async function resolveImmichOriginal(folder: ImmichFolder, video: Video, signal?: AbortSignal, expected?: FileStamp): Promise<Original | Verified | Unavailable> {
  signal?.throwIfAborted();
  const { originalPath, checksum } = video;
  if (!originalPath) return { reason: "Immich did not share the original path." };
  if (!checksum || !/^[A-Za-z0-9+/]{27}=$/.test(checksum)) return { reason: "Immich did not share a file checksum." };
  // A different video can share the prefix but have two possible mounts.
  if (folder.mount && !folder.mount.paths.has(originalPath)) return { reason: "No unique match on the approved drive." };
  const prefix = folder.serverFolder + "/";
  const parts = originalPath.slice(prefix.length).split("/");
  if (!originalPath.startsWith(prefix) || parts.length > 64 || parts.some(invalidPart)) {
    return { reason: "The original is outside the approved drive or has an invalid path." };
  }
  if (!VIDEO_EXTENSIONS.has(extname(originalPath).toLowerCase())) return { reason: "Unsupported video format." };

  try {
    const { path, info } = await inspect(folder, parts);
    const stamp = { size: Number(info.size), mtimeMs: milliseconds(info.mtimeNs), ctimeMs: milliseconds(info.ctimeNs) };
    // Reviewing a large album should never read the video contents across the network.
    if (!signal) {
      await access(path, constants.R_OK);
      return { path, stamp };
    }

    // A replacement may be much larger than the file the editor chose to read.
    if (expected && !sameStamp(stamp, expected)) throw changed();
    const verify = async (linkedPath?: string) => {
      signal.throwIfAborted();
      const current = await inspect(folder, parts).catch(() => undefined);
      if (linkedPath !== path || !current || !sameFile(info, current.info)) throw changed();
      signal.throwIfAborted();
    };
    // One bounded read checks Immich's SHA-1 and supplies Scarlet's own fingerprint.
    const sha1 = createHash("sha1");
    const sha256 = createHash("sha256");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!sameFile(info, await handle.stat({ bigint: true }))) throw changed();
      await verify(path);
      const input = handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024, end: stamp.size - 1, signal });
      for await (const chunk of input) {
        sha1.update(chunk);
        sha256.update(chunk);
      }
      if (input.bytesRead !== stamp.size || !sameFile(info, await handle.stat({ bigint: true }))) throw changed();
    } finally { await handle.close(); }
    await verify(path);
    if (sha1.digest("base64") !== checksum) return { reason: "This file does not match the Immich original." };
    return { path, stamp, hash: sha256.digest("hex"), verify };
  } catch (error) {
    signal?.throwIfAborted();
    return { reason: error instanceof HttpError ? error.message : unavailable };
  }
}
