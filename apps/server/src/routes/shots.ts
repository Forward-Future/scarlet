import { Hono } from "hono";
import { SaveShotRequest } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { saveShot } from "../services/shots.js";
import { requestAttempt, requireProjectEditAttempt } from "../services/taskAttempt.js";
import { jsonBody, requireProject } from "./util.js";

/** Shots kept from a video, saved when the editor asks. */
export function shotRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const signalOf = (request: Request, projectId: string) => AbortSignal.any([request.signal, ctx.projectSignal(projectId)]);

  r.post("/projects/:id/shots", async c => {
    const body = await jsonBody(c, SaveShotRequest), project = requireProject(ctx, c.req.param("id")), attempt = requestAttempt(c.req.raw);
    const task = requireProjectEditAttempt(ctx, attempt, project.id);
    return c.json(await saveShot(ctx, c.var.user, project, body, { taskId: task?.id, signal: signalOf(c.req.raw, project.id),
      ...(task && { author: { type: "agent" as const, id: task.agent, name: task.agent, model: task.model } }),
      check: () => { requireProjectEditAttempt(ctx, attempt, project.id); } }), 201);
  });

  return r;
}
