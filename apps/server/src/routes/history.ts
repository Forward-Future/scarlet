import { resumeImportsInBackground } from "../services/ingest.js";
import { recoverSourcePreviews } from "../services/sourcePreviews.js";
import { resumeProjectTranscriptions } from "../services/taskRecovery.js";
import { Hono } from "hono";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { linkedDevices } from "../devices/links.js";
import { notFound } from "../errors.js";
import { actorFor, logActivity } from "../services/activity.js";
import { measureTrashedProjectSize, projectBusy } from "../services/storage.js";
import { purgeDate } from "../services/trash.js";
import { requireProjectHeader } from "./util.js";

/** The permanent activity log and the project trash. */
export function historyRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const page = (c: { req: { query(k: string): string | undefined } }) => ({
    before: c.req.query("before") ?? null,
    beforeId: c.req.query("beforeId") ?? null,
    limit: Math.min(500, Math.max(1, Math.floor(Number(c.req.query("limit") ?? 200) || 200))),
    type: c.req.query("type") ?? null,
  });

  r.get("/projects/:id/activity", (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const q = page(c);
    const where = ["project_id = ?"];
    // The permanent upload record includes the link to the video, even when it is unlisted.
    if (!c.var.editor) where.push("type <> 'youtube.published'");
    const params: unknown[] = [project.id];
    if (q.before) {
      where.push(q.beforeId ? "(created_at, id) < (?, ?)" : "created_at < ?");
      params.push(q.before);
      if (q.beforeId) params.push(q.beforeId);
    }
    if (q.type) {
      where.push("type LIKE ?");
      params.push(`${q.type}%`);
    }
    const activity = ctx.repos.activity.select(where.join(" AND "), [...params, q.limit], "created_at DESC, id DESC LIMIT ?");
    return c.json({ activity });
  });

  r.get("/trash", async (c) => {
    const withSizes = c.req.query("sizes") === "1" || c.req.query("sizes") === "true";
    const rows = ctx.repos.projects.listDeleted();
    const projects = await Promise.all(rows.map(async (p) => {
      const measured = withSizes ? await measureTrashedProjectSize(ctx, p.id) : undefined;
      return {
        id: p.id,
        name: p.name,
        updatedAt: p.updatedAt,
        deletedAt: p.deletedAt,
        purgeAt: purgeDate(p.deletedAt),
        busy: projectBusy(ctx, p.id),
        ...(measured && { bytes: measured.bytes, estimated: measured.estimated }),
      };
    }));
    return c.json({ projects });
  });

  r.post("/projects/:id/restore", (c) => {
    const id = c.req.param("id");
    if (!ctx.db.prepare("SELECT 1 FROM projects WHERE id = ? AND deleted_at IS NOT NULL").get(id)) throw notFound(`project ${id} in the trash`);
    const user = c.var.user;
    ctx.db.transaction(() => {
      ctx.repos.projects.restore(id);
      // A move put it in the Trash and still waits for the other computer, which would take it in later as it was.
      linkedDevices(ctx)?.moves.callOff(id);
    }, "immediate")();
    resumeImportsInBackground(ctx, id);
    recoverSourcePreviews(ctx, id);
    resumeProjectTranscriptions(ctx, id);
    ctx.renders.recover();
    const project = ctx.repos.projects.get(id)!;
    logActivity(ctx, { projectId: id, actor: actorFor(user), type: "project.restored", summary: `${user.name} restored the project from the trash` });
    return c.json({ project });
  });

  return r;
}
