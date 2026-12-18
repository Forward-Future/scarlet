import { ScarletApiError, type ExpandMediaPathsResponse } from "@scarlet/shared";
import { api, activeDevice, localApi, engineUnavailable } from "./client";
import { isLink } from "./pendingImports";

/** The most paths the engine takes in one request. */
const PATHS_AT_ONCE = 1000;

/**
 * Expand any dropped folders into the media and references inside them; individual files and http(s) links pass through.
 * Falls back cleanly to the original paths against older engines (404) or while the engine is unreachable.
 */
export async function expandDroppedPaths(paths: string[]): Promise<Required<ExpandMediaPathsResponse>> {
  const found: Required<ExpandMediaPathsResponse> = { files: [], folders: 0, emptyFolders: [], limitedFolders: [], fileFolders: {} };
  if (!paths.length || paths.every(isLink)) return { ...found, files: paths };
  const files = new Set<string>();
  for (let from = 0; from < paths.length; from += PATHS_AT_ONCE) {
    const asked = paths.slice(from, from + PATHS_AT_ONCE);
    let part: ExpandMediaPathsResponse = { files: asked, folders: 0, emptyFolders: [] };
    try {
      part = await (activeDevice ? localApi() : api).expandMediaPaths(asked);
    } catch (error) {
      if (!engineUnavailable(error) && !(error instanceof ScarletApiError && error.status === 404)) throw error;
    }
    for (const file of part.files) {
      // A file dropped by itself keeps its place when a folder in a later part holds it too.
      if (files.has(file)) continue;
      files.add(file);
      const folder = part.fileFolders?.[file];
      if (folder) found.fileFolders[file] = folder;
    }
    found.folders += part.folders;
    found.emptyFolders.push(...part.emptyFolders);
    found.limitedFolders.push(...part.limitedFolders ?? []);
  }
  return { ...found, files: [...files] };
}

export function emptyFolderMessage(emptyFolders: ReadonlyArray<{ name: string }>): string {
  if (!emptyFolders.length) return "";
  if (emptyFolders.length === 1) return `No supported files found in “${emptyFolders[0]!.name}”.`;
  return `No supported files found in ${emptyFolders.map(f => `“${f.name}”`).join(", ")}.`;
}

export function limitedFolderMessage(limitedFolders: ReadonlyArray<{ name: string }>): string {
  if (!limitedFolders.length) return "";
  return `Some files in ${limitedFolders.map(f => `“${f.name}”`).join(", ")} may have been left out. Scarlet can only add so much at once.`;
}

/** All there is to say of dropped folders, in one message. */
export function folderMessage({ emptyFolders, limitedFolders }: Pick<Required<ExpandMediaPathsResponse>, "emptyFolders" | "limitedFolders">): string {
  return [emptyFolderMessage(emptyFolders), limitedFolderMessage(limitedFolders)].filter(Boolean).join(" ");
}
