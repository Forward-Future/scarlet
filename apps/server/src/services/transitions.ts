/**
 * Global custom video transition packs: transparent alpha swipes (.mov/.webm), light leaks / film burns (.mp4),
 * and black-and-white luma wipe masks. Stored once under `paths.transitions` so every project and skill can use them.
 */
import { createWriteStream, mkdirSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { fileInDirectory, renameWithRetry } from "@scarlet/render";
import { TransitionPack } from "@scarlet/shared";
import { newId, type TransitionPackMode } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import type { ProbeResult } from "../render/adapter.js";
import { listSaved, mendSaved, readSaved, writeSaved, type SavedList } from "./savedList.js";

export const MAX_TRANSITION_PACK_BYTES = 200 * 1024 * 1024;
const ALLOWED_EXT = new Set([".mov", ".mp4", ".m4v", ".webm", ".mkv", ".avi"]);
const PACK_ID_RE = /^[a-zA-Z0-9_-]+$/;
const UNNAMED = "Custom transition";

/** Check that a pack's id and filename stay a regular video file and can never collide with index.json or escape the folder. */
export function isValidTransitionFilename(id: string, filename: string): boolean {
  if (!PACK_ID_RE.test(id) || id.toLowerCase() === "index") return false;
  if (basename(filename) !== filename) return false;
  const ext = extname(filename);
  return ALLOWED_EXT.has(ext.toLowerCase()) && filename === `${id}${ext}`;
}

function transitionPackFile(ctx: Pick<Ctx, "paths">, pack: Pick<TransitionPack, "id" | "path">): string | undefined {
  if (!isValidTransitionFilename(pack.id, pack.path)) return undefined;
  return fileInDirectory(ctx.paths.transitions, pack.path);
}

const PACKS: SavedList<TransitionPack> = {
  kind: "transition",
  called: "transitions",
  folder: ctx => ctx.paths.transitions,
  schema: TransitionPack,
  isFile: isValidTransitionFilename,
  describe: async (ctx, file) => ({ name: UNNAMED, ...packFacts(await ctx.render.probeMedia(file, ctx.shutdown), basename(file)) }),
};

/** The saved transitions, or an error when the list of them can't be read. */
export const readTransitionPacks = (ctx: Pick<Ctx, "paths">): TransitionPack[] => readSaved(ctx, PACKS);
export const writeTransitionPacks = (ctx: Pick<Ctx, "paths">, change: (items: TransitionPack[]) => TransitionPack[]) => writeSaved(ctx, PACKS, change);
export const mendTransitionPacks = (ctx: Ctx, reads?: boolean) => mendSaved(ctx, PACKS, reads);

/** The file's extension, or a refusal when it isn't a video Scarlet takes as a transition. Asked before a file is opened for it. */
export function transitionPackExtension(filename: string): string {
  const ext = extname(filename).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    throw badRequest("unsupported_transition_file", "Choose a video file (.mov, .mp4, .webm, or .mkv) for a transition pack.");
  }
  return ext;
}

/** Friendly pack display name from a filename ("35mm-film_burn.mp4" → "35mm film burn"). */
function friendlyPackName(filename: string): string {
  const stem = basename(filename, extname(filename))
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stem) return UNNAMED;
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

/** Pick the best compositing mode for an imported transition clip when the user didn't specify one. */
export function detectTransitionPackMode(filename: string, hasAlpha: boolean | undefined): TransitionPackMode {
  if (hasAlpha) return "alpha";
  if (/(?:^|[^a-z0-9])(matte|mask|luma|wipe|alpha)(?:$|[^a-z0-9])/i.test(filename)) return "luma";
  return "screen";
}

/** What an imported file is as a transition, from what the probe says of it. */
function packFacts(probe: ProbeResult, filename: string, mode?: TransitionPackMode) {
  if (probe.kind !== "video" && probe.kind !== "graphic") {
    throw badRequest("not_a_video", "That file doesn’t have a video picture Scarlet can use as a transition.");
  }
  const duration = probe.duration && probe.duration > 0 ? Math.min(10, Math.max(0.1, probe.duration)) : 0.8;
  return {
    mode: mode ?? detectTransitionPackMode(filename, probe.hasAlpha),
    duration: Math.round(duration * 100) / 100,
    width: probe.width,
    height: probe.height,
    fps: probe.fps,
    hasAlpha: !!probe.hasAlpha,
  };
}

/** What can be read of the saved transitions. */
export function listTransitionPacks(ctx: Pick<Ctx, "paths">): TransitionPack[] {
  return listSaved(ctx, PACKS);
}

export function getTransitionPack(ctx: Pick<Ctx, "paths">, packId: string): { pack: TransitionPack; file: string } | undefined {
  if (!PACK_ID_RE.test(packId) || packId.toLowerCase() === "index") return undefined;
  const pack = listTransitionPacks(ctx).find(p => p.id === packId);
  if (!pack) return undefined;
  const file = transitionPackFile(ctx, pack);
  return file ? { pack, file } : undefined;
}

export async function importTransitionPack(
  ctx: Ctx,
  input: { filename: string; stream: NodeJS.ReadableStream | AsyncIterable<Uint8Array>; name?: string; mode?: TransitionPackMode },
  signal?: AbortSignal,
): Promise<TransitionPack> {
  const ext = transitionPackExtension(input.filename);
  mkdirSync(ctx.paths.transitions, { recursive: true, mode: 0o700 });
  const id = newId("txp");
  const relPath = `${id}${ext}`;
  const dest = join(ctx.paths.transitions, relPath);
  const part = `${dest}.part`;
  let bytes = 0;
  try {
    const src = Readable.from(input.stream as AsyncIterable<Uint8Array>);
    const out = createWriteStream(part, { mode: 0o600 });
    src.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_TRANSITION_PACK_BYTES) {
        src.destroy(new HttpError(413, "transition_pack_too_large", `A transition file can be up to ${MAX_TRANSITION_PACK_BYTES / 1024 / 1024} MB.`));
      }
    });
    await pipeline(src, out, { signal });
    const info = await stat(part);
    if (!info.size) throw badRequest("empty_file", "That transition file is empty.");
    const facts = packFacts(await ctx.render.probeMedia(part, signal), input.filename, input.mode);
    const name = (input.name?.trim() || friendlyPackName(input.filename)).slice(0, 120);
    // The probe has just read this file, so a crash on another is that file's own.
    await mendTransitionPacks(ctx, true);
    await renameWithRetry(part, dest, signal);
    const pack: TransitionPack = {
      id,
      name,
      fileName: basename(input.filename),
      path: relPath,
      ...facts,
      size: info.size,
      createdAt: now(),
    };
    writeTransitionPacks(ctx, packs => [pack, ...packs.filter(p => p.id !== id)]);
    ctx.log(`[transitions] imported pack ${pack.id} “${pack.name}” (${pack.mode}, ${pack.duration}s)`);
    return pack;
  } catch (err) {
    await rm(part, { force: true }).catch(() => undefined);
    await rm(dest, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function deleteTransitionPack(ctx: Pick<Ctx, "paths" | "log">, packId: string): Promise<void> {
  if (!PACK_ID_RE.test(packId) || packId.toLowerCase() === "index") throw notFound("transition pack");
  const existing = readTransitionPacks(ctx).find(p => p.id === packId);
  const file = existing && transitionPackFile(ctx, existing);
  if (!existing || !file) throw notFound("transition pack");
  await rm(file, { force: true });
  writeTransitionPacks(ctx, packs => packs.filter(p => p.id !== packId));
  ctx.log(`[transitions] deleted pack ${packId}`);
}

export async function setLinkedTransition(ctx: Pick<Ctx, "paths">, pack: TransitionPack) {
  if (!transitionPackFile(ctx, pack)) throw badRequest("invalid_transition", "Invalid transition pack file.");
  writeTransitionPacks(ctx, current => [pack, ...current.filter(item => item.id !== pack.id)]);
}
