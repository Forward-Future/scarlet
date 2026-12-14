import { resolveMediaFileAsync } from "@scarlet/render";
import type { Ctx } from "../context.js";

/** Read the original only when a 360° operation needs metadata an older import did not save. */
export async function refreshMediaProjection(ctx: Ctx, projectId: string, mediaId: string, signal: AbortSignal) {
  const media = ctx.repos.projects.getMedia(mediaId);
  if (media?.projectId !== projectId || media.kind !== "video") return;
  if (media.projection) return media.projection;
  const original = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
  if (!original) return;
  const probe = await ctx.render.probeMedia(original, signal).catch(() => {
    signal.throwIfAborted();
    return undefined;
  });
  signal.throwIfAborted();
  if (!probe?.projection) return;
  const current = ctx.repos.projects.getMedia(mediaId);
  if (current?.projectId !== projectId || current.kind !== "video" ||
      current.path !== media.path || current.storage !== media.storage || current.hash !== media.hash) return;
  if (current.projection) return current.projection;
  const saved = ctx.repos.projects.putMedia(projectId, { ...current, projection: probe.projection }, current.status, current.error);
  ctx.bus.publish({ type: "media.updated", projectId, media: saved });
  return saved.projection;
}
