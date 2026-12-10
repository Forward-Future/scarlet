import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isLinkedMedia, resolveMediaFileAsync, type MediaPathRef } from "@scarlet/render";
import type { ProjectSummary } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { atomicWriteFileSync } from "../util.js";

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

/** Most projects only need the first poster candidate checked. Search the rest only if that file is gone. */
export async function withAvailablePoster(ctx: Ctx, summary: ProjectSummary): Promise<ProjectSummary> {
  if (!summary.poster) return summary;
  const root = ctx.paths.media(summary.id);
  const first = ctx.repos.projects.getMedia(summary.poster.mediaId);
  if (first && await resolveMediaFileAsync(root, first)) return summary;
  for (const media of ctx.repos.projects.listMedia(summary.id)) {
    if (media.id !== summary.poster.mediaId && media.kind === "video" && await resolveMediaFileAsync(root, media)) {
      return { ...summary, poster: { mediaId: media.id, time: Math.min(2, (media.duration ?? 4) / 2) } };
    }
  }
  return { ...summary, poster: null };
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
    .prepare("SELECT DISTINCT json_extract(json, '$.path') AS path FROM media WHERE json_extract(json, '$.storage') = 'linked'")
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
