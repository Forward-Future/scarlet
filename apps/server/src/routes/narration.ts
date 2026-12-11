import { Hono, type Context } from "hono";
import { z } from "zod/v3";
import { isProjectEditTask, NarrationOptions, NarrationRequest } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { conflict, forbidden } from "../errors.js";
import {
  changeNarration, connectNarration, generateNarration, narrationAccount, NarrationKey,
  narrationPage, NarrationPreferences, narrationStatus,
} from "../services/narration.js";
import { requestAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { jsonBody, requireProjectHeader } from "./util.js";

export function narrationRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  r.use("/narration/*", async (c, next) => {
    if (!c.var.editor) throw forbidden("Only the editor on this computer can manage ElevenLabs narration.");
    c.header("Cache-Control", "no-store");
    await next();
  });
  r.get("/narration/status", c => c.json(narrationStatus(ctx)));
  r.post("/narration/connect", async c => {
    const { apiKey } = await jsonBody(c, z.object({ apiKey: NarrationKey }).strict(), 2048);
    return c.json(await connectNarration(ctx, apiKey, AbortSignal.any([ctx.shutdown, c.req.raw.signal])));
  });
  r.post("/narration/preferences", async c => {
    const prefs = await jsonBody(c, NarrationPreferences);
    return c.json(changeNarration(ctx, prefs.revision, prefs));
  });
  r.post("/narration/disconnect", async c => {
    const { revision } = await jsonBody(c, NarrationPreferences.pick({ revision: true }));
    return c.json(changeNarration(ctx, revision));
  });
  r.post("/narration/options", async c => {
    const { revision, ...query } = await jsonBody(c, NarrationOptions.extend({ revision: z.string().uuid() }));
    const account = narrationAccount(ctx);
    if (account.revision !== revision) throw conflict("narration_changed", "Reopen Connectors to see the current account.");
    return c.json(await narrationPage(account, query, AbortSignal.any([ctx.shutdown, c.req.raw.signal])));
  });

  function access(c: Context<AppEnv>, projectId: string) {
    if (fromLinkedComputer()) throw forbidden("Use ElevenLabs narration on the project computer.");
    const attempt = requestAttempt(c.req.raw);
    const external = c.var.standalone;
    if (external ? !!attempt : !attempt) throw forbidden("Use a local editing request or a connected external tool for narration.");
    requireProjectHeader(ctx, projectId);
    const signal = AbortSignal.any([ctx.shutdown, ctx.projectSignal(projectId), c.req.raw.signal]);
    const account = narrationAccount(ctx, external);
    function check() {
      signal.throwIfAborted();
      const task = requireProjectLocalPauseTarget(ctx, attempt, projectId);
      if (task && !isProjectEditTask(task) && task.kind !== "hand_off") throw forbidden("Only editing tasks can generate narration.");
      if (narrationAccount(ctx, external).revision !== account.revision) {
        throw conflict("narration_changed", "Your ElevenLabs connection changed. Check your usage before trying again.");
      }
    }
    check();
    return { account, check, signal, taskId: attempt?.taskId };
  }

  r.post("/projects/:id/narration/options", async c => {
    const query = await jsonBody(c, NarrationOptions);
    const { account, check, signal } = access(c, c.req.param("id"));
    const page = await narrationPage(account, query, signal);
    check();
    return c.json({ ...page, defaults: { voiceId: account.voiceId, modelId: account.modelId } });
  });
  r.post("/projects/:id/narration/generate", async c => {
    const body = await jsonBody(c, NarrationRequest);
    const projectId = c.req.param("id");
    const { account, check, signal, taskId } = access(c, projectId);
    return c.json(await ctx.track(generateNarration(ctx, account, projectId, body, signal, check, taskId), projectId), 201);
  });
  return r;
}
