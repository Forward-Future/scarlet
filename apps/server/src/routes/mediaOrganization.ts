import { Hono } from "hono";
import { z } from "zod/v3";
import { MediaFolderPath } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import { engineIsAlive, type Ctx } from "../context.js";
import { now } from "../db.js";
import { conflict, forbidden, notFound } from "../errors.js";
import { isEditorMedia } from "../services/libraryMedia.js";
import { syncLinkedMediaAllowlist } from "../services/mediaPath.js";
import { jsonBody, requireMedia, requireProjectHeader } from "./util.js";

const change = z.discriminatedUnion("action", [
  z.object({ action: z.literal("move"), folder: MediaFolderPath.nullable() }),
  z.object({ action: z.literal("remove"), name: z.string() }),
  z.object({ action: z.literal("restore") }),
]);

/** Only the local editor can manage the drawer. No operation here changes a file on disk. */
export function mediaOrganizationRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  r.get("/projects/:id/removed-media", c => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can see removed files.");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const files = ctx.db.prepare(`SELECT id, json_extract(json, '$.name') AS name FROM media
      WHERE project_id = ? AND removed_at IS NOT NULL ORDER BY removed_at DESC`).all(project.id);
    return c.json({ files });
  });
  r.post("/projects/:id/media/:mediaId/organize", async c => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can organize files.");
    const body = await jsonBody(c, change);
    const id = c.req.param("mediaId");
    return c.json(ctx.db.transaction(() => {
      const { id: projectId } = requireProjectHeader(ctx, c.req.param("id"));
      if (body.action === "restore") {
        const restored = ctx.db.prepare("UPDATE media SET removed_at = NULL WHERE id = ? AND project_id = ? AND removed_at IS NOT NULL").run(id, projectId);
        if (!restored.changes) throw notFound("removed file");
      }
      const item = requireMedia(ctx, id);
      if (item.projectId !== projectId || !isEditorMedia(item)) throw notFound("media");
      if (body.action === "remove") {
        setAside(ctx, projectId, id, body.name);
        return {};
      }
      if (body.action === "move") {
        if (body.folder) ctx.db.prepare("UPDATE media SET json = json_set(json, '$.folder', ?) WHERE id = ?").run(body.folder, id);
        else ctx.db.prepare("UPDATE media SET json = json_remove(json, '$.folder') WHERE id = ?").run(id);
      } else if (item.storage === "linked") ctx.db.afterCommit(() => syncLinkedMediaAllowlist(ctx));
      const { projectId: _projectId, ...media } = requireMedia(ctx, id);
      ctx.bus.publish({ type: "media.updated", projectId, media });
      return { media };
    }, "immediate")());
  });
  return r;
}

/** Run inside the same immediate transaction as the lookup. */
export function setAside(ctx: Ctx, projectId: string, id: string, name: string) {
  const item = requireMedia(ctx, id, projectId);
  if (!isEditorMedia(item)) throw notFound("media");
  if (item.name !== name) throw conflict("media_changed", "This file changed. Check it again in Media.");
  const version = ctx.repos.versions.versionUsingMedia(projectId, id);
  if (version) throw conflict("media_in_use", `${item.name} is in the video or its history, so it can’t be removed.`);
  if (ctx.repos.notes.count("project_id = ? AND state = 'open' AND json_extract(json, '$.mediaId') = ?", [projectId, id])) {
    throw conflict("media_notes", `Remove the notes on ${item.name} first.`);
  }
  const cache = ctx.db.prepare("SELECT worker_pid FROM source_cache_requests WHERE media_id = ?").get(id) as { worker_pid: number | null } | undefined;
  if (item.status !== "ready" || (cache?.worker_pid && engineIsAlive(ctx, cache.worker_pid)) ||
      ctx.repos.tasks.hasActiveTranscription(projectId, id) ||
      ctx.repos.tasks.count("project_id = ? AND kind <> 'transcribe' AND (state IN ('claimed', 'running', 'waiting_for_user') OR (state = 'queued' AND instr(json, ?)))", [projectId, JSON.stringify(id)])) {
    throw conflict("media_busy", `Scarlet is still working with ${item.name}. Try again when it finishes.`);
  }
  ctx.db.prepare("UPDATE media SET removed_at = ? WHERE id = ?").run(now(), id);
  if (item.storage === "linked") ctx.db.afterCommit(() => syncLinkedMediaAllowlist(ctx));
  ctx.bus.publish({ type: "media.removed", projectId, mediaId: id });
}
