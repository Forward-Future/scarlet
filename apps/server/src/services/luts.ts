/**
 * LUTs the editor saved for every project: `.cube` and `.3dl` files dropped on the message box or imported beside the
 * transitions. Kept once under `paths.luts`, which the renderer trusts for `lut` effects, so a clip in any project
 * names one by its file there. Each is checked as it comes in: a file FFmpeg can't read would fail every picture of
 * the clips it is on.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { fileInDirectory, lutProblem } from "@scarlet/render";
import { SavedLut } from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, notFound } from "../errors.js";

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

const manifestPath = (ctx: Pick<Ctx, "paths">) => join(ctx.paths.luts, "index.json");

export function listLuts(ctx: Pick<Ctx, "paths">): SavedLut[] {
  const file = manifestPath(ctx);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap(item => {
      const parsed = SavedLut.safeParse(item);
      return parsed.success && lutFile(ctx, parsed.data) ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

let updates: Promise<void> = Promise.resolve();

/** Change the saved list. Changes wait their turn, so two imports finishing together both stay listed. */
function updateManifest(ctx: Pick<Ctx, "paths">, change: (luts: SavedLut[]) => SavedLut[]): Promise<void> {
  const run = updates.then(async () => {
    mkdirSync(ctx.paths.luts, { recursive: true, mode: 0o700 });
    const file = manifestPath(ctx);
    const tmp = `${file}.tmp.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(change(listLuts(ctx)), null, 2), { mode: 0o600 });
    await rename(tmp, file);
  });
  updates = run.catch(() => undefined);
  return run;
}

/** "Teal_orange-v2.cube" → "Teal orange v2". */
function friendlyName(filename: string): string {
  const stem = basename(filename, extname(filename)).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return stem ? stem.charAt(0).toUpperCase() + stem.slice(1) : "LUT";
}

/** Save a LUT's text for every project. The same file under the same name is the one already saved. */
export async function importLut(ctx: Pick<Ctx, "paths" | "log">, input: { filename: string; text: string; name?: string }): Promise<SavedLut> {
  const extension = extname(input.filename).toLowerCase();
  const problem = lutProblem(input.text, extension);
  if (problem) throw badRequest("bad_lut", problem);
  const name = (input.name?.trim() || friendlyName(input.filename)).slice(0, 120);
  const same = listLuts(ctx).find(l => {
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
    await rename(part, dest);
    const lut: SavedLut = { id, name, fileName: basename(input.filename), path, size: Buffer.byteLength(input.text), createdAt: now() };
    await updateManifest(ctx, luts => [lut, ...luts]);
    ctx.log(`[luts] saved ${lut.id}`);
    return lut;
  } catch (err) {
    await rm(part, { force: true }).catch(() => undefined);
    await rm(dest, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function deleteLut(ctx: Pick<Ctx, "paths" | "log">, lutId: string): Promise<void> {
  const existing = LUT_ID_RE.test(lutId) && lutId.toLowerCase() !== "index" ? listLuts(ctx).find(l => l.id === lutId) : undefined;
  const file = existing && lutFile(ctx, existing);
  if (!existing || !file) throw notFound("LUT");
  await rm(file, { force: true });
  await updateManifest(ctx, luts => luts.filter(l => l.id !== lutId));
  ctx.log(`[luts] deleted ${lutId}`);
}

/** Publish a verified file received from a linked device through the normal serialized manifest writer. */
export function setLinkedLut(ctx: Pick<Ctx, "paths">, lut: SavedLut) {
  if (!lutFile(ctx, lut)) throw badRequest("bad_lut", "Invalid LUT file.");
  return updateManifest(ctx, current => [lut, ...current.filter(item => item.id !== lut.id)]);
}
