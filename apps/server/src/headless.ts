import { constants, realpathSync, statSync } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Ctx } from "./context.js";
import { badRequest, forbidden } from "./errors.js";
import type { outputFolder } from "./services/headlessOutput.js";
import { fileIdentity } from "./services/requestedMedia.js";

/**
 * An engine started with `--headless` runs with no desktop app and so no editor to approve a file. The operator names
 * one folder when starting it, and a client holding the library's access token may import media files from inside it
 * (`import-local`). With a separate export folder, a client may save a new MP4 there by filename. Other paths are
 * refused by the standalone client's restrictions and by `refuseHeadlessPath`.
 */
export interface HeadlessOptions {
  /** The folder files may be imported from, canonical. Without one every import by path is refused. */
  importDir?: string;
  /** An explicit launch grant, independent of imports. No client supplies an output directory. */
  exportDir?: ReturnType<typeof outputFolder>;
}

/** The operator's import folder as given at startup, resolved through any links once. Throws when it is not a folder. */
export function importFolder(input: string): string {
  let folder: string;
  try {
    folder = realpathSync.native(resolve(input));
  } catch {
    throw new Error(`The import folder ${input} does not exist.`);
  }
  if (!statSync(folder).isDirectory()) throw new Error(`The import folder ${input} is not a folder.`);
  return folder;
}

/** Whether `path` names something below `folder`. A name that only begins with two dots, like `..take.wav`, is inside. */
export function insideFolder(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/** A headless engine opens no path a client names outside `import-local`. */
export function refuseHeadlessPath(ctx: Pick<Ctx, "options">) {
  if (ctx.options.headless) {
    throw forbidden("A headless engine opens no file or folder a client names. Upload the file, or import media from the engine's import folder.");
  }
}

/**
 * The identity of a file a headless client asked to import, once it is known to be inside the import folder. The
 * named path is checked before anything outside the folder is read, then the file it resolves to: a link inside the
 * folder that leads out of it is refused, and `fileIdentity` refuses any link on the way to the file at all.
 */
export async function headlessImportFile(options: HeadlessOptions, path: string) {
  const folder = options.importDir;
  if (!folder) throw forbidden("This engine has no import folder. Start it with --import-dir to allow imports.");
  const outside = () => forbidden("Only files inside the engine's import folder can be imported.");
  if (!insideFolder(folder, path)) throw outside();
  const canonical = await realpath(path).catch(() => undefined);
  if (!canonical) throw badRequest("path_not_found", "Scarlet could not open the requested file. Check its location and permissions.");
  if (!insideFolder(folder, canonical)) throw outside();
  const identity = await fileIdentity(path);
  // A second name for the same file could sit outside the folder, where the operator didn't approve it.
  if (identity.info.nlink !== 1) throw forbidden("This file has another name on disk (a hard link). Copy it into the import folder and try again.");
  return identity;
}

/**
 * Open the checked file once, so the copy reads the file that was checked even if a folder on its path is swapped
 * for a link afterwards. Linux names an open file at `/proc/self/fd/N`; elsewhere this returns undefined and the copy
 * reads the path, so there the import folder must not be writable by clients. O_NONBLOCK keeps a pipe swapped in
 * from holding the open; it then fails the identity check like any other file.
 */
export async function openCheckedFile(path: string, info: { dev: number; ino: number }): Promise<{ handle: FileHandle; path: string } | undefined> {
  if (process.platform !== "linux") return undefined;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw forbidden("The file changed during import. Check the original and try again.");
  });
  const opened = await handle.stat().catch(() => undefined);
  if (!opened || opened.dev !== info.dev || opened.ino !== info.ino) {
    await handle.close();
    throw forbidden("The file changed during import. Check the original and try again.");
  }
  return { handle, path: `/proc/self/fd/${handle.fd}` };
}
