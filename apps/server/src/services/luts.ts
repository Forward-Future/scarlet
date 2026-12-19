/**
 * LUTs the editor saved for every project: `.cube` and `.3dl` files dropped on the message box or imported beside the
 * transitions. Kept once under `paths.luts`, which the renderer trusts for `lut` effects, so a clip in any project
 * names one by its file there. Each is checked as it comes in: a clip plays without a file that holds no LUT.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileInDirectory, lutProblem, renameWithRetry, resolveLutFile } from "@scarlet/render";
import { SavedLut } from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, notFound } from "../errors.js";
import { listSaved, mendSaved, readSaved, writeSaved, type SavedList } from "./savedList.js";

export const MAX_LUT_BYTES = 64 * 1024 * 1024;
const ALLOWED_LUT_EXT = new Set([".cube", ".3dl"]);
const LUT_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Check that a LUT's id and filename stay a regular .cube/.3dl file and can never collide with index.json or escape the folder. */
export function isValidLutFilename(id: string, filename: string): boolean {
  if (!LUT_ID_RE.test(id) || id.toLowerCase() === "index") return false;
  if (basename(filename) !== filename) return false;
  const ext = extname(filename);
  return ALLOWED_LUT_EXT.has(ext.toLowerCase()) && filename === `${id}${ext}`;
}

function lutFile(ctx: Pick<Ctx, "paths">, lut: Pick<SavedLut, "id" | "path">): string | undefined {
  if (!isValidLutFilename(lut.id, lut.path)) return undefined;
  return fileInDirectory(ctx.paths.luts, lut.path);
}

/** What a `lut` effect calls a file it was given by its full path, or by a name with a `./` in it, say: where it is in the
 * project's media, the styles or the saved LUTs. Only that plain name also finds it in a backup and on another computer.
 * A path anywhere else stays as it is. */
export function lutName(ctx: Pick<Ctx, "paths">, projectId: string, file: string): string {
  const media = ctx.paths.media(projectId), { lutRoots } = ctx.paths;
  const under = (root: string) => relative(root, resolve(root, file)).split(sep).join("/");
  if (under(media) === file) return file;
  const given = resolveLutFile(file, media, lutRoots);
  for (const root of [media, ...lutRoots]) {
    const name = under(root);
    if (!name || isAbsolute(name) || name.split("/")[0] === "..") continue;
    // A project opened from a backup has its own copy of the look under that name.
    const found = resolveLutFile(name, media, lutRoots);
    if (!given || found === given || (found && readFileSync(found).equals(readFileSync(given)))) return name;
  }
  return file;
}

/** Edits or a saved video with every `lut` effect calling its file by that name. */
export function nameLuts<T>(ctx: Pick<Ctx, "paths">, projectId: string, value: T): T {
  if (Array.isArray(value)) return value.map(item => nameLuts(ctx, projectId, item)) as T;
  if (!value || typeof value !== "object") return value;
  const named = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, nameLuts(ctx, projectId, item)]));
  if (named.type === "lut" && named.params) for (const key of ["file", "path"]) {
    if (typeof named.params[key] === "string") named.params[key] = lutName(ctx, projectId, named.params[key]);
  }
  return named as T;
}

const LUTS: SavedList<SavedLut> = {
  kind: "lut",
  called: "LUTs",
  folder: ctx => ctx.paths.luts,
  schema: SavedLut,
  isFile: isValidLutFilename,
  async describe(_ctx, file) {
    // One that can't be read right now, as another program holds it, keeps its place all the same.
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") throw error; });
    if (text === undefined) return { name: "LUT" };
    const problem = lutProblem(text, extname(file).toLowerCase());
    if (problem) throw new Error(problem);
    return { name: /^\s*TITLE\s+"?([^"\r\n]+)/im.exec(text)?.[1]?.trim().slice(0, 120) || "LUT" };
  },
};

/** What can be read of the saved LUTs. */
export const listLuts = (ctx: Pick<Ctx, "paths">): SavedLut[] => listSaved(ctx, LUTS);
/** The saved LUTs, or an error when the list of them can't be read. */
export const readLuts = (ctx: Pick<Ctx, "paths">): SavedLut[] => readSaved(ctx, LUTS);
export const writeLuts = (ctx: Pick<Ctx, "paths">, change: (items: SavedLut[]) => SavedLut[]) => writeSaved(ctx, LUTS, change);
export const mendLuts = (ctx: Ctx) => mendSaved(ctx, LUTS);

/** "Teal_orange-v2.cube" → "Teal orange v2". */
function friendlyName(filename: string): string {
  const stem = basename(filename, extname(filename)).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return stem ? stem.charAt(0).toUpperCase() + stem.slice(1) : "LUT";
}

/** Save a LUT's text for every project. The same file under the same name is the one already saved. */
export async function importLut(ctx: Ctx, input: { filename: string; text: string; name?: string; separate?: boolean }): Promise<SavedLut> {
  const extension = extname(input.filename).toLowerCase();
  const problem = lutProblem(input.text, extension);
  if (problem) throw badRequest("bad_lut", problem);
  const name = (input.name?.trim() || friendlyName(input.filename)).slice(0, 120);
  await mendLuts(ctx);
  const same = !input.separate && readLuts(ctx).find(l => {
    const file = lutFile(ctx, l);
    return l.name === name && !!file && readFileSync(file, "utf8") === input.text;
  });
  if (same) return same;
  mkdirSync(ctx.paths.luts, { recursive: true, mode: 0o700 });
  const id = newId("lut");
  const path = `${id}${extension}`;
  const dest = join(ctx.paths.luts, path);
  const part = `${dest}.part`;
  try {
    await writeFile(part, input.text, { mode: 0o600 });
    await renameWithRetry(part, dest);
    const lut: SavedLut = { id, name, fileName: basename(input.filename), path, size: Buffer.byteLength(input.text), createdAt: now() };
    writeLuts(ctx, luts => [lut, ...luts]);
    ctx.log(`[luts] saved ${lut.id}`);
    return lut;
  } catch (err) {
    await rm(part, { force: true }).catch(() => undefined);
    await rm(dest, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function deleteLut(ctx: Pick<Ctx, "paths" | "log">, lutId: string): Promise<void> {
  const existing = LUT_ID_RE.test(lutId) && lutId.toLowerCase() !== "index" ? readLuts(ctx).find(l => l.id === lutId) : undefined;
  const file = existing && lutFile(ctx, existing);
  if (!existing || !file) throw notFound("LUT");
  await rm(file, { force: true });
  writeLuts(ctx, luts => luts.filter(l => l.id !== lutId));
  ctx.log(`[luts] deleted ${lutId}`);
}

/** Publish a verified file received from a linked device through the normal serialized manifest writer. */
export async function setLinkedLut(ctx: Pick<Ctx, "paths">, lut: SavedLut) {
  if (!lutFile(ctx, lut)) throw badRequest("bad_lut", "Invalid LUT file.");
  writeLuts(ctx, current => [lut, ...current.filter(item => item.id !== lut.id)]);
}
