/**
 * Pictures with a see-through WebM in them were drawn with it solid (`webmAlphaInput`). Saying so in their cache keys
 * sets just those apart from the ones kept then.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { MediaAsset, TransitionMotion } from "@scarlet/timeline";
import { fileInDirectory } from "./assetPath.js";
import { restoredTransitionNames } from "./graph.js";

// Neither a graphic nor a transition pack says how it is encoded, only that it is see-through.
const WEBM = /\.(webm|mkv)$/i;

export const webmAlpha = (asset: Pick<MediaAsset, "path" | "hasAlpha">) => !!asset.hasAlpha && WEBM.test(asset.path);

type LibraryPacks = ReadonlyArray<{ id?: string; path?: string } | null>;
const LIBRARY_PACKS_CACHE_LIMIT = 16;
const libraryPacksCache = new Map<string, { stamp: string; packs: LibraryPacks }>();

/** The library's list of transition packs, as the graph reads it. */
function libraryPacks(mediaRoot: string): LibraryPacks {
  const indexPath = path.resolve(mediaRoot, "../../../transitions/index.json");
  try {
    const st = statSync(indexPath, { bigint: true, throwIfNoEntry: false });
    if (!st) {
      libraryPacksCache.delete(indexPath);
      return [];
    }
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    const cached = libraryPacksCache.get(indexPath);
    if (cached?.stamp === stamp) return cached.packs;
    const parsed: unknown = JSON.parse(readFileSync(indexPath, "utf8"));
    const packs: LibraryPacks = Array.isArray(parsed) ? parsed : [];
    if (cached) libraryPacksCache.delete(indexPath);
    else if (libraryPacksCache.size >= LIBRARY_PACKS_CACHE_LIMIT) {
      libraryPacksCache.delete(libraryPacksCache.keys().next().value!);
    }
    libraryPacksCache.set(indexPath, { stamp, packs });
    return packs;
  } catch {
    libraryPacksCache.delete(indexPath);
    return [];
  }
}

/** The see-through packs these transitions play from a WebM. Each one's file is found as the graph finds it. */
export function webmAlphaPacks(moves: ReadonlyArray<Pick<TransitionMotion, "type" | "packId" | "packMode">>, mediaRoot: string, files?: Readonly<Record<string, string | undefined>>): string[] {
  const packs = new Set(moves.flatMap(m => m.type === "pack" && (m.packMode ?? "alpha") === "alpha" && m.packId || []));
  if (!packs.size) return [];
  const library = libraryPacks(mediaRoot);
  return [...packs].sort().filter(id => WEBM.test(restoredTransitionNames(id).find(name => fileInDirectory(mediaRoot, name)) ??
    files?.[id] ?? library.find(pack => pack?.id === id)?.path ?? ""));
}

/**
 * The file each of these transitions' packs plays from, found as the graph finds it, or null when it isn't here. A pack
 * can be deleted, or get here late, after a picture was cached: its join then plays without it, or with it.
 */
export function transitionPackStamps(moves: ReadonlyArray<Pick<TransitionMotion, "type" | "packId">>, mediaRoot: string, files?: Readonly<Record<string, string | undefined>>) {
  const packs = new Set(moves.flatMap(m => m.type === "pack" && m.packId || []));
  if (!packs.size) return [];
  const library = libraryPacks(mediaRoot);
  return [...packs].sort().map((id): [id: string, stamp: [file: string, ...stat: number[]] | null] => {
    const listed = library.find(pack => pack?.id === id)?.path;
    const file = restoredTransitionNames(id).map(name => fileInDirectory(mediaRoot, name)).find(found => found) ?? files?.[id] ??
      (listed && fileInDirectory(path.resolve(mediaRoot, "../../../transitions"), listed));
    const info = file && statSync(file, { throwIfNoEntry: false });
    return [id, info ? [file, info.size, info.mtimeMs, info.ctimeMs] : null];
  });
}

/**
 * Those files as the graph takes them, so that a picture is drawn from what its key names. One that gets here meanwhile
 * would play in pictures kept as without it, which are shown again once it is deleted.
 */
export const packFiles = (packs: ReturnType<typeof transitionPackStamps>) => Object.fromEntries(packs.map(([id, stamp]) => [id, stamp?.[0]]));
