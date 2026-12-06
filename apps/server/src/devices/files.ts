import { createHash } from "node:crypto";
import { constants, createReadStream, createWriteStream, lstatSync, realpathSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod/v3";
import { badRequest } from "../errors.js";

export const Id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const FileEntry = z.object({ name: z.string().min(1).max(2048), size: z.number().int().nonnegative().safe() });
export type FileEntry = z.infer<typeof FileEntry>;
export type LocalFile = FileEntry & { file: string; stamp: number };
export const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

export function relativeFile(name: string) {
  if (isAbsolute(name) || name.split("/").some(s => !s || s === "." || s === ".." || /[\\:\x00-\x1f]/.test(s)))
    throw badRequest("device_file", "Invalid file in the transfer.");
  return name;
}
export function inside(root: string, name: string) {
  const path = join(root, relativeFile(name));
  let at = root;
  for (const piece of ["", ...name.split("/")]) {
    at = join(at, piece);
    if (lstatSync(at, { throwIfNoEntry:false })?.isSymbolicLink()) throw new Error("A linked folder changed during the transfer.");
  }
  return path;
}

export async function listFiles(root: string, skip = new Set<string>()): Promise<LocalFile[]> {
  const files: LocalFile[] = [];
  async function walk(folder: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (folder === root && skip.has(entry.name)) continue;
      const file = join(folder, entry.name);
      const name = relative(root, file).split(sep).join("/");
      relativeFile(name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) {
        const info = await stat(file);
        files.push({ file, name, size: info.size, stamp: info.mtimeMs });
      } else throw new Error("A file in the library is a shortcut or special file. Make it a regular file before moving.");
    }
  }
  if (lstatSync(root, {throwIfNoEntry:false})) {
    if (realpathSync(root) !== resolve(root) && lstatSync(root).isSymbolicLink()) throw new Error("The library folder is a shortcut.");
    await walk(root);
  }
  return files.sort((a,b) => a.name < b.name ? -1 : 1);
}

export async function hashFileOnDisk(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  const source = createReadStream(file, { flags: (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) as unknown as string });
  for await (const chunk of source) {
    signal?.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export function streamFile(file: LocalFile, progress?: (bytes:number)=>void, startOffset = 0) {
  const hash = startOffset === 0 ? createHash("sha256") : undefined;
  const source = createReadStream(file.file, {
    flags: (constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) as unknown as string,
    ...(startOffset > 0 ? { start: startOffset } : {}),
  });
  const observer = new Transform({ transform(chunk, _, done) { hash?.update(chunk); progress?.(chunk.length); done(null, chunk); } });
  source.on("error", e => observer.destroy(e));
  observer.once("close", () => source.destroy());
  return { body: Readable.toWeb(source.pipe(observer)) as ReadableStream<Uint8Array>, hash };
}

export async function receiveFile(root: string, spec: FileEntry, body: ReadableStream<Uint8Array> | null, signal: AbortSignal, offset = 0) {
  const target = inside(root, spec.name);
  await mkdir(dirname(target), { recursive:true, mode:0o700 });
  const partial = `${target}.part`;
  if (!body) throw new Error("Missing file contents.");
  if (offset > 0) {
    const info = await stat(partial).catch(() => null);
    if (!info?.isFile() || info.size !== offset) throw new Error("Partial file offset mismatch.");
  }
  const hash = offset === 0 ? createHash("sha256") : undefined;
  let bytes = offset;
  const meter = new Transform({ transform(chunk, _, next) {
    bytes += chunk.length;
    if (bytes > spec.size) return next(new Error("File size changed during transfer."));
    hash?.update(chunk); next(null, chunk);
  } });
  try {
    await pipeline(
      Readable.fromWeb(body as never),
      meter,
      createWriteStream(partial, { flags: offset > 0 ? "a" : "w", mode: 0o600, flush: true }),
      { signal },
    );
  } catch (err) {
    // Keep valid partial bytes on disconnects/aborts so resume continues from offset; delete on size overflow.
    if (bytes > spec.size) await rm(partial, { force: true }).catch(() => {});
    throw err;
  }
  if (bytes !== spec.size) throw new Error("File transfer was interrupted.");
  const finalHash = hash ? hash.digest("hex") : await hashFileOnDisk(partial, signal);
  await rename(partial, target);
  return finalHash;
}

