import { Hono } from "hono";
import { AnswerShotOfferRequest, SaveShotRequest } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { forbidden, notFound } from "../errors.js";
import { serveOriginal } from "../files.js";
import { answerShotOffer, offerShot, saveShot, shotOfferPicture } from "../services/shots.js";
import { requestAttempt, requireProjectEditAttempt } from "../services/taskAttempt.js";
import { jsonBody, requireProject } from "./util.js";

/** Shots kept from a video: saved when the editor asks, or offered to them by the request that finished one. */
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

  r.post("/projects/:id/tasks/:taskId/shot-offers", async c => {
    const body = await jsonBody(c, SaveShotRequest), project = requireProject(ctx, c.req.param("id")), attempt = requestAttempt(c.req.raw);
    const active = () => {
      const task = requireProjectEditAttempt(ctx, attempt, project.id, c.req.param("taskId"));
      if (!task) throw notFound("task in this project");
      return task;
    };
    return c.json(await offerShot(ctx, project, active(), body, { signal: signalOf(c.req.raw, project.id), check: active }), 201);
  });

  r.post("/projects/:id/tasks/:taskId/shot-offers/:offerId", async c => {
    const body = await jsonBody(c, AnswerShotOfferRequest), project = requireProject(ctx, c.req.param("id"));
    // The run that offers a shot doesn't answer for the editor.
    if (requestAttempt(c.req.raw)) throw forbidden("Only the editor says whether a shot is kept.");
    return c.json({ task: await answerShotOffer(ctx, c.var.user, project, c.req.param("taskId"), c.req.param("offerId"), body.save) });
  });

  r.get("/projects/:id/shot-offers/:offerId/picture", c => {
    const project = requireProject(ctx, c.req.param("id"));
    return serveOriginal(c.req.raw, shotOfferPicture(ctx, project.id, c.req.param("offerId")), { contentType: "image/jpeg", cacheControl: "private, max-age=31536000, immutable" });
  });

  return r;
}
