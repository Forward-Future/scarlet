import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isImagePath, isLinkedMedia, resolveMediaFileAsync, type MediaPathRef } from "@scarlet/render";
import type { ProjectSummary } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { atomicWriteFileSync } from "../util.js";
import { isInsideDir, samePathKey } from "./videoFolderScan.js";

/** Imports and Locate resolve their source first. A project's private files can disappear with the project. */
export function isProjectFile(ctx: Ctx, resolved: string): boolean {
  return isInsideDir(samePathKey(join(realpathSync.native(ctx.paths.root), "projects")), samePathKey(resolved));
}

/**
 * Whether FFmpeg would take a picture's path for a pattern and look for other files. `my%20dog.jpg`, a name saved from
 * the web, has `%20d` in it: a number in a sequence of pictures. FFmpeg 8 and older also take `%[` or `%{` for one of
 * names. Such a picture can only be read under another name.
 */
export const readsAsPattern = (path: string) => isImagePath(path) && /%(\d*d|[*?[\]{}])/.test(path);

/**
 * Older versions could link one project's file into another. Include trashed projects, which can be restored.
 * Only resolve the local library path here. Links already store canonical paths and may be on offline drives.
 */
export function hasDependentMediaLinks(ctx: Ctx, projectId: string, file?: string, ignoredProjects?: ReadonlySet<string>): boolean {
  const rows = ctx.db.prepare(`SELECT project_id, json_extract(json, '$.path') AS path FROM media
    WHERE json_extract(json, '$.storage') = 'linked' AND (? IS NOT NULL OR project_id <> ?)`)
    .all(file ?? null, projectId) as { project_id: string; path: string }[];
  if (!rows.length) return false;
  const keys = pathKeys(file ?? ctx.paths.project(projectId)), roots = [...keys];
  return rows.some(({ project_id, path }) => {
    if (ignoredProjects?.has(project_id) || !path || !isAbsolute(path)) return false;
    const linked = samePathKey(path);
    return file ? keys.has(linked) : roots.some(root => isInsideDir(root, linked));
  });
}

/** A library path as Scarlet writes it, and as the disk has it. */
function pathKeys(target: string): Set<string> {
  const keys = new Set([samePathKey(target)]);
  try { keys.add(samePathKey(realpathSync.native(target))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return keys;
}

/**
 * `hasDependentMediaLinks` for many files. Finding the links takes a read of the whole media table, so it is done once,
 * when the first file is asked about.
 */
export function dependentMediaFiles(ctx: Ctx): (file: string) => boolean {
  let links: Set<string> | undefined;
  return file => {
    links ??= new Set((ctx.db.prepare("SELECT json_extract(json, '$.path') AS path FROM media WHERE json_extract(json, '$.storage') = 'linked'")
      .all() as { path: string | null }[]).flatMap(({ path }) => path && isAbsolute(path) ? [samePathKey(path)] : []));
    return links.size > 0 && [...pathKeys(file)].some(key => links!.has(key));
  };
}

/**
 * Annotate a media asset with `missing: true` when it is a linked external file that can no longer be found on disk.
 * Library-owned assets are left untouched so synthetic test fixtures and normal library rows incur zero disk checks.
 */
export async function annotateMissingAsset<T extends MediaPathRef & { missing?: boolean }>(
  ctx: Ctx,
  projectId: string,
  asset: T,
  options?: { retryMissing?: boolean },
): Promise<T> {
  if (!isLinkedMedia(asset)) return asset;
  const found = await resolveMediaFileAsync(ctx.paths.media(projectId), asset, undefined, options);
  if (found) return asset.missing ? { ...asset, missing: undefined } : asset;
  return { ...asset, missing: true };
}

interface PosterCandidateRow {
  id: string;
  path: unknown;
  storage: unknown;
  kind: unknown;
}

async function resolveAvailablePoster(ctx: Ctx, summary: ProjectSummary, first: MediaPathRef | null): Promise<ProjectSummary> {
  if (!summary.poster) return summary;
  const root = ctx.paths.media(summary.id);
  if (first && await resolveMediaFileAsync(root, first)) return summary;
  for (const media of ctx.repos.projects.listMedia(summary.id)) {
    if (media.id !== summary.poster.mediaId && media.kind === "video" && await resolveMediaFileAsync(root, media)) {
      return { ...summary, poster: { mediaId: media.id, time: Math.min(2, (media.duration ?? 4) / 2) } };
    }
  }
  return { ...summary, poster: null };
}

/** Most projects only need the first poster candidate checked. Search the rest only if that file is gone. */
export async function withAvailablePoster(ctx: Ctx, summary: ProjectSummary): Promise<ProjectSummary> {
  if (!summary.poster) return summary;
  return resolveAvailablePoster(ctx, summary, ctx.repos.projects.getMedia(summary.poster.mediaId));
}

/**
 * Batch-resolve poster availability for `GET /projects` using one SQL query for video candidates, avoiding
 * per-project `getMedia()` queries and full `MediaAsset` parsing. Non-video rows fall back to `getMedia()`
 * so `resolveMediaFileAsync` gets the full asset (for example packed graphic restoration).
 */
export async function withAvailablePosters(ctx: Ctx, summaries: ProjectSummary[]): Promise<ProjectSummary[]> {
  const ids = [...new Set(summaries.flatMap(summary => summary.poster ? [summary.poster.mediaId] : []))];
  if (!ids.length) return summaries;
  const rows = ctx.db.prepare(
    `SELECT id, json_extract(json, '$.path') AS path, json_extract(json, '$.storage') AS storage, json_extract(json, '$.kind') AS kind
     FROM media WHERE id IN (SELECT value FROM json_each(?)) AND removed_at IS NULL`,
  ).all(JSON.stringify(ids)) as PosterCandidateRow[];
  const candidates = new Map(rows.map(row => [row.id, row]));
  return Promise.all(summaries.map(summary => {
    if (!summary.poster) return summary;
    const row = candidates.get(summary.poster.mediaId);
    const first: MediaPathRef | null = !row ? null
      : row.kind === "video" && typeof row.path === "string" && (row.storage === null || row.storage === "library" || row.storage === "linked")
        ? (row.storage ? { path: row.path, storage: row.storage } : { path: row.path })
        : ctx.repos.projects.getMedia(row.id);
    return resolveAvailablePoster(ctx, summary, first);
  }));
}

/** Annotate a list of media assets for a project, avoiding any disk stat when no asset is linked. */
export async function annotateMissingMedia<T extends MediaPathRef & { missing?: boolean }>(
  ctx: Ctx,
  projectId: string,
  assets: T[],
  options?: { retryMissing?: boolean },
): Promise<T[]> {
  if (!assets.some(isLinkedMedia)) return assets;
  return Promise.all(assets.map(asset => annotateMissingAsset(ctx, projectId, asset, options)));
}

/**
 * Persist an engine-owned, owner-only allow-list of all currently linked external media paths in SQLite
 * so the desktop app's NLE hand-off export can safely copy linked media without opening arbitrary paths.
 */
export function syncLinkedMediaAllowlist(ctx: Ctx): void {
  const rows = ctx.db
    .prepare("SELECT DISTINCT json_extract(json, '$.path') AS path FROM media WHERE removed_at IS NULL AND json_extract(json, '$.storage') = 'linked'")
    .all() as Array<{ path: string | null }>;
  const paths = rows
    .map(row => row.path)
    .filter((value): value is string => typeof value === "string" && isAbsolute(value))
    .sort();
  const target = ctx.paths.linkedMediaAllowlist;
  if (!paths.length) {
    rmSync(target, { force: true });
    return;
  }
  atomicWriteFileSync(
    target,
    JSON.stringify(paths),
    `${target}.${process.pid}.${randomUUID()}.tmp`,
    { mode: 0o600 },
  );
}
