import { randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { link, lstat, open, realpath, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { badRequest, conflict, forbidden, HttpError } from "../errors.js";
import { assertDiskSpace, IMPORT_RESERVE_BYTES, isOutOfDiskError, outOfDiskError } from "./diskSpace.js";
import { isWindowsReservedFileName } from "./fileName.js";
import { inspectWindowsHeadlessDir, openWindowsExport, WindowsHeadlessError } from "./headlessWindows.js";
import { steadyCopy } from "./steadyCopy.js";

type Identity = Readonly<{ dev: bigint; ino: bigint }>;
const same = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino;
const changed = () => forbidden("The output folder changed or is unavailable. Check it and restart the engine.");
const exists = () => conflict("output_exists", "That output file already exists. Choose a different name.");
const invalidOutput = () => badRequest("invalid_output", "Choose a filename ending in .mp4 without a folder, for example movie.mp4.");

/** Remember which directory was approved at startup, including before the first export. */
export function outputFolder(input: string) {
  if (process.platform !== "linux" && process.platform !== "darwin" && process.platform !== "win32") {
    throw new Error("Headless video export requires Linux, macOS or Windows.");
  }
  if (!input.trim()) throw new Error("Choose an output folder.");
  const root = realpathSync.native(resolve(input));
  const info = lstatSync(root, { bigint: true });
  if (!info.isDirectory()) throw new Error("The output path is not a folder.");
  if (process.platform === "win32") {
    try {
      const { dev, ino } = inspectWindowsHeadlessDir(root, true);
      return { root, dev, ino } as const;
    } catch (error) {
      if (error instanceof WindowsHeadlessError) {
        if (error.code === "reparse") throw new Error("The output folder cannot be a link, junction or reparse point.");
        if (error.code === "notfound") throw new Error("The output folder does not exist.");
        if (error.code === "invalid") throw new Error("The output path is not a folder.");
        if (error.code === "denied") throw new Error("The output folder is not writable.");
        throw new Error("Could not verify the output folder.");
      }
      throw error;
    }
  }
  accessSync(root, constants.W_OK | constants.X_OK);
  return { root, dev: info.dev, ino: info.ino } as const;
}

function saveError(error: unknown) {
  if (error instanceof HttpError) return error;
  if (error instanceof WindowsHeadlessError) {
    if (error.code === "exists") return exists();
    if (error.code === "changed" || error.code === "reparse") return changed();
    if (error.code === "invalid") return invalidOutput();
    if (error.code === "nospace") return outOfDiskError("save this export");
  }
  if ((error as NodeJS.ErrnoException)?.code === "EEXIST") return exists();
  if (isOutOfDiskError(error)) return outOfDiskError("save this export");
  return new HttpError(500, "export_save_failed", "Couldn’t save the video. Check the output folder and try again.");
}

/** Only a direct child is accepted. No component of a client-provided name is ever used as a directory. */
export async function prepareHeadlessOutput(expected: ReturnType<typeof outputFolder>, requested: string, env?: NodeJS.ProcessEnv) {
  if (!/^[^/\\:\x00-\x1f\x7f]+\.mp4$/i.test(requested) || Buffer.byteLength(requested) > 255 ||
      (process.platform === "win32" && (/[*?"<>|]/.test(requested) || isWindowsReservedFileName(requested)))) {
    throw invalidOutput();
  }
  const { root } = expected;
  if (process.platform === "win32") {
    let session: Awaited<ReturnType<typeof openWindowsExport>>;
    try {
      session = await openWindowsExport(root, expected.dev, expected.ino, requested);
    } catch (error) {
      throw saveError(error);
    }
    let publishing: Promise<void> | undefined, closed = false;
    return {
      async publish(source: string, signal?: AbortSignal) {
        if (publishing || closed) throw conflict("output_closed", "Prepare a new output file for this export.");
        publishing = (async () => {
          try {
            await session.publish(source, signal, remaining => assertDiskSpace(root, remaining + IMPORT_RESERVE_BYTES, "save this export", env));
          } catch (error) {
            signal?.throwIfAborted();
            throw saveError(error);
          }
        })();
        await publishing;
      },
      async close() {
        closed = true;
        await publishing?.catch(() => {});
        await session.close();
      },
    };
  }
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch(() => { throw changed(); });
  // Node has no linkat. On Linux the open directory descriptor pins the parent. On macOS use
  // the volume's file ID with the directory held open. Never fall back to a mutable path.
  const pinned = process.platform === "linux" ? `/proc/self/fd/${directory.fd}` : `/.vol/${expected.dev}/${expected.ino}`;
  const destination = join(pinned, requested);
  async function checkFolder() {
    const current = await lstat(root, { bigint: true }).catch(() => undefined);
    if (!current?.isDirectory() || !same(current, expected) || await realpath(root).catch(() => "") !== root) throw changed();
  }
  try {
    if (!same(await directory.stat({ bigint: true }), expected) || !same(await stat(pinned, { bigint: true }), expected)) throw changed();
    await checkFolder();
    const existing = await lstat(destination).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing) throw exists();
  } catch (error) {
    await directory.close();
    throw saveError(error);
  }

  // Stage a private copy on the destination volume, even if the render cache is on another disk.
  // Linking the completed file claims the final name atomically and never replaces an existing entry.
  async function copy(source: string, signal?: AbortSignal) {
    const partial = join(pinned, `.${randomUUID()}.partial`);
    let staged = false;
    try {
      signal?.throwIfAborted();
      await checkFolder();
      const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const original = await input.stat({ bigint: true });
        if (!original.isFile() || !original.size) throw new Error("Empty or unavailable render.");
        const file = await open(partial, "wx", 0o600);
        staged = true;
        try {
          await steadyCopy(input, file, signal, {
            checkSpace: remaining => assertDiskSpace(pinned, remaining + IMPORT_RESERVE_BYTES, "save this export", env),
          });
          const saved = await file.stat({ bigint: true });
          if (saved.size !== original.size || saved.nlink !== 1n || !same(saved, await lstat(partial, { bigint: true }))) {
            throw new Error("Incomplete export.");
          }
          await checkFolder();
          signal?.throwIfAborted();
          await link(partial, destination);
        } finally { await file.close(); }
      } finally { await input.close(); }
    } catch (error) {
      signal?.throwIfAborted();
      throw saveError(error);
    } finally {
      if (staged) await unlink(partial).catch(() => {});
    }
  }

  let publishing: Promise<void> | undefined, closed = false;
  return {
    async publish(source: string, signal?: AbortSignal) {
      if (publishing || closed) throw conflict("output_closed", "Prepare a new output file for this export.");
      publishing = copy(source, signal);
      await publishing;
    },
    async close() {
      closed = true;
      await publishing?.catch(() => {});
      await directory.close();
    },
  };
}
