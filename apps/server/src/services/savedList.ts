/**
 * The lists of saved LUTs and of saved transitions: `index.json` beside the files it names. One that can't be read never
 * counts as an empty one. Linked computers would delete every file it no longer names, and the next save would lose them.
 */
import { randomUUID } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { FfmpegError, fileInDirectory, outdatedMediaToolMessage } from "@scarlet/render";
import type { SavedLut, TransitionPack } from "@scarlet/shared";
import type { ZodType, ZodTypeDef } from "zod/v3";
import type { Ctx } from "../context.js";
import { digest } from "../devices/files.js";
import { conflict } from "../errors.js";
import { atomicWriteFileSync, errorMessage } from "../util.js";

type Item = SavedLut | TransitionPack;
type Paths = Pick<Ctx, "paths">;

export interface SavedList<T extends Item> {
  kind: "lut" | "transition";
  /** What a message calls them. */
  called: string;
  folder(ctx: Paths): string;
  schema: ZodType<T, ZodTypeDef, unknown>;
  /** Whether a file in the folder can be this item's. */
  isFile(id: string, name: string): boolean;
  /** What a file says of itself, for one that is no longer in the list: a name to go by, and what a new one is saved with. */
  describe(ctx: Ctx, file: string): Promise<Partial<T> & { name: string }>;
}

/** Friendly display name from a filename ("35mm-film_burn.mp4" → "35mm film burn"), or `fallback` when empty. */
export function friendlySavedName(filename: string, fallback: string): string {
  const stem = basename(filename, extname(filename)).replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return stem ? stem.charAt(0).toUpperCase() + stem.slice(1) : fallback;
}

const indexFile = (ctx: Paths, list: Pick<SavedList<Item>, "folder">) => join(list.folder(ctx), "index.json");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
/** How a program ends when something else stops it: the system short of memory or shutting down, or somebody. */
const STOPPED = new Set<NodeJS.Signals | null>(["SIGKILL", "SIGTERM", "SIGINT", "SIGHUP"]);

/** What can be read of a list, and whether that is all of it. `damaged` is its text when that is what's wrong with it. */
function look<T extends Item>(ctx: Paths, list: SavedList<T>): { items: T[]; whole: boolean; damaged?: string } {
  const folder = list.folder(ctx);
  let text: string;
  try {
    text = readFileSync(indexFile(ctx, list), "utf8");
  } catch (error) {
    return { items: [], whole: missing(error) };
  }
  let entries: unknown;
  try { entries = JSON.parse(text); } catch { /* Damaged. */ }
  if (!Array.isArray(entries)) return { items: [], whole: false, damaged: text };
  const items: T[] = [];
  let sound = true, seen = true;
  for (const entry of entries) {
    const parsed = list.schema.safeParse(entry);
    if (!parsed.success || !list.isFile(parsed.data.id, parsed.data.path)) sound = false;
    else if (fileInDirectory(folder, parsed.data.path)) items.push(parsed.data);
    // One whose file is gone leaves the list. A file that only can't be looked at right now isn't gone.
    else try { statSync(join(folder, parsed.data.path)); } catch (error) { seen &&= missing(error); }
  }
  return { items, whole: sound && seen, damaged: sound ? undefined : text };
}

/** What can be read of a list, for whoever only uses what it names. */
export const listSaved = <T extends Item>(ctx: Paths, list: SavedList<T>): T[] => look(ctx, list).items;

/** The whole list, or an error when it can't be read, for whoever goes by what it doesn't name. */
export function readSaved<T extends Item>(ctx: Paths, list: SavedList<T>): T[] {
  const { items, whole } = look(ctx, list);
  if (!whole) throw conflict("library_unreadable", `Scarlet couldn’t read its list of ${list.called}.`);
  return items;
}

/** The new list is on the disk before it takes the old one's place. A power cut could leave an empty one there otherwise. */
function replace<T extends Item>(ctx: Paths, list: SavedList<T>, items: T[]) {
  const file = indexFile(ctx, list);
  atomicWriteFileSync(file, JSON.stringify(items, null, 2), `${file}.tmp.${randomUUID()}`, { flag: "wx", mode: 0o600, flush: true });
}

/** Keep reading and replacing the small index together, including inside an import undo transaction. */
export function writeSaved<T extends Item>(ctx: Paths, list: SavedList<T>, change: (items: T[]) => T[]) {
  // An item that couldn't be read back would make the list count as damaged, so it isn't saved.
  replace(ctx, list, change(readSaved(ctx, list)).map(item => list.schema.parse(item)));
}

/** The items that came through whole in a damaged list. It has one after another, with nothing nested in them. */
function wholeItems<T extends Item>(text: string, list: SavedList<T>): T[] {
  return (text.match(/\{(?:[^{}"]|"(?:[^"\\]|\\.)*")*\}/g) ?? []).flatMap(entry => {
    let item: Record<string, unknown>;
    try { item = JSON.parse(entry); } catch { return []; }
    // An earlier Scarlet could save a longer name than the list holds.
    if (typeof item.name === "string") item.name = item.name.slice(0, 120);
    const parsed = list.schema.safeParse(item);
    return parsed.success && list.isFile(parsed.data.id, parsed.data.path) ? [parsed.data] : [];
  });
}

/**
 * Puts a damaged list right, so nobody has to. What came through whole stays as it was, and a file that lost its place
 * gets one from what it says of itself. The damaged list is kept beside the new one. A list that only can't be opened is
 * left alone: it can still be whole. `reads`: the program that reads these files has just read another, so it works.
 */
export async function mendSaved<T extends Item>(ctx: Ctx, list: SavedList<T>, reads = false): Promise<void> {
  const { damaged } = look(ctx, list);
  if (damaged === undefined) return;
  const folder = list.folder(ctx);
  const kept = wholeItems(damaged, list).filter(item => fileInDirectory(folder, item.path));
  const lost = readdirSync(folder).flatMap(path => {
    const id = basename(path, extname(path));
    const file = list.isFile(id, path) && !kept.some(item => item.id === id) && fileInDirectory(folder, path);
    return file ? [{ id, path, file, info: statSync(file) }] : [];
  }).sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  const names = new Set(kept.map(item => item.name)), made: T[] = [];
  let crash: FfmpegError | undefined;
  for (const { id, path, file, info } of lost) {
    try {
      const said = await list.describe(ctx, file);
      let { name } = said;
      // 120 characters is the most a name can have, its number included.
      for (let n = 2; names.has(name); n++) name = `${said.name.slice(0, 119 - String(n).length)} ${n}`;
      made.push(list.schema.parse({ ...said, id, name, fileName: path, path, size: info.size, createdAt: info.mtime.toISOString() }));
      names.add(name);
    } catch (error) {
      ctx.shutdown.throwIfAborted();
      if (error instanceof FfmpegError) {
        // The program that reads it never started, was stopped or is too old to open any file. That says nothing about
        // this one, so the list waits.
        if (!error.started || STOPPED.has(error.killedBy) || outdatedMediaToolMessage(error.bin, error.stderr)) throw error;
        // Over a file it can't read it ends with 1. Anything else counts as a crash.
        if (error.code !== 1) crash ??= error;
      }
      ctx.log(`[storage] ${path} couldn’t go back into the list of ${list.called}: ${errorMessage(error)}`);
    }
  }
  // A program that crashes on every file may be broken itself. The list waits then too.
  if (crash && !made.length && !reads) throw crash;
  // Something else can have put it right while the files were read.
  if (look(ctx, list).damaged !== damaged) return;
  copyFileSync(indexFile(ctx, list), `${indexFile(ctx, list)}.damaged.${randomUUID()}`);
  giveWay(ctx, list.kind, kept, made);
  replace(ctx, list, [...kept, ...made]);
  ctx.log(`[storage] the list of ${list.called} was damaged and is put right: ${kept.length} came through whole, ${made.length} came back from their files`);
}

/**
 * A name made up here gives way to the one a linked computer still has, and an item that couldn't be brought back is
 * asked for again. Taken for a rename and a delete made here, they would go over what is there. An item marked deleted
 * is back on every computer: its file wouldn't be here otherwise.
 */
function giveWay(ctx: Ctx, kind: string, kept: Item[], made: Item[]) {
  // The table comes with linking.
  if (!ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'linked_assets'").get()) return;
  ctx.db.prepare("DELETE FROM linked_assets WHERE kind = ? AND deleted = 0 AND id NOT IN (SELECT value FROM json_each(?))")
    .run(kind, JSON.stringify([...kept, ...made].map(item => item.id)));
  const older = ctx.db.prepare("UPDATE linked_assets SET time = 0, fingerprint = ? WHERE kind = ? AND id = ? AND deleted = 0");
  for (const item of made) older.run(digest(JSON.stringify(item)), kind, item.id);
}
