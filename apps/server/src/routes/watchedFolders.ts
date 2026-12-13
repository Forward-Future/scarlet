import { MediaFolderPath } from "@scarlet/timeline";
import { Hono } from "hono";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { forbidden } from "../errors.js";
import { requestAttempt } from "../services/taskAttempt.js";
import { watchedFolders } from "../services/watchedFolders.js";
import { jsonBody, requireProjectHeader } from "./util.js";

const add = z.object({ folder: z.string().min(1).max(32767), recursive: z.boolean().optional(), mediaFolder: MediaFolderPath.optional() }).strict();

export function watchedFolderRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  // A library can have saved desktop watches outside the operator's import folder. Leave them dormant.
  if (ctx.options.headless) {
    r.use("/projects/:id/watched-folders/*", () => { throw forbidden("Watching folders requires the desktop editor."); });
    return r;
  }
  const watches = watchedFolders(ctx);
  r.get("/projects/:id/watched-folders", c => {
    if ((!c.var.editor && !c.var.standalone) || fromLinkedComputer() || requestAttempt(c.req.raw)) {
      throw forbidden("Only the editor and local external tools can read watched folders.");
    }
    const project = requireProjectHeader(ctx, c.req.param("id"));
    return c.json({ folders: watches.list(project.id, c.var.editor) });
  });
  r.post("/projects/:id/watched-folders", async c => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can watch a folder.");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const { folder, recursive, mediaFolder } = await jsonBody(c, add, 128 * 1024);
    return c.json({ watch: await watches.add(project.id, folder, c.req.raw.signal, recursive, mediaFolder) });
  });
  r.delete("/projects/:id/watched-folders/:watchId", c => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can stop watching a folder.");
    const project = requireProjectHeader(ctx, c.req.param("id"));
    watches.remove(project.id, c.req.param("watchId"));
    return c.json({ ok: true });
  });
  return r;
}
