import type { CacheLimitGb } from "./api.js";

/** A cleanup selection is tied to the Trash generation the user reviewed. */
export interface StorageSelection {
  id: string;
  deletedAt: string | null;
}

export interface StorageDisk {
  /** Space available to the current user on the library volume, in bytes. */
  freeBytes: number;
  /** Total capacity of the library volume, in bytes. */
  totalBytes: number;
  /** True when available disk space is below Scarlet's low-disk warning threshold. */
  low: boolean;
}

export interface UnusedGraphicFile {
  mediaId: string;
  /** Filename inside the project's `media/` folder. */
  mediaFile: string;
  /** Optional source folder name inside the project's `graphics/` folder. */
  graphicDir?: string;
}

export type StorageCacheScope = "segments" | "renders" | "proxies" | "unusedGraphics";

export interface StorageProject extends StorageSelection {
  name: string;
  /** When a trashed project is removed for good, as the Trash lists it. Old engines omit this field. */
  purgeAt?: string;
  busy: boolean;
  missingSource: boolean;
  /** Engine-owned, reproducible files relative to the project's segment cache (`segments/`). */
  segments: string[];
  /** Finished, unowned assembled previews and already-saved exports relative to `renders/`. */
  renders?: string[];
  /** Engine-owned playback proxy files and chunk/checkpoint folders relative to `proxies/`. */
  proxies?: string[];
  /** Unreferenced agent-drawn graphic drafts that no timeline version or change uses. */
  unusedGraphics?: UnusedGraphicFile[];
}

export interface StorageResponse {
  projects: StorageProject[];
  disk?: StorageDisk;
  /** Configured automatic cache budget (`"auto"`, `"unlimited"`, or a GiB cap). */
  cacheLimitGb?: CacheLimitGb;
  /** Effective automatic cache cap in bytes, or `null` when set to unlimited. */
  cacheLimitBytes?: number | null;
}

export interface StorageCleanup {
  kind: "cache" | "trash";
  projects: StorageSelection[];
  /** Optional subset of cache scopes when `kind === "cache"`. Omit to clear all rebuildable caches. */
  scopes?: StorageCacheScope[];
}
