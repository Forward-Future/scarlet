import { parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Hono } from "hono";
import { z } from "zod/v3";
import {
  AddLearnVideoUrlRequest,
  CreateLearnSessionRequest,
  LearnPreviewRenderRequest,
  LIBRARY_PROJECT_ID,
  RunLearnRequest,
  SaveLearnToLibraryRequest,
  TaskLearnDraft,
  UpdateLearnSessionRequest,
  learnSessionTarget,
  type LearnSession,
} from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { actorFor, agentName, logActivity, quote } from "../services/activity.js";
import { assertSelectedModelsAvailable } from "../services/modelValidation.js";
import {
  MAX_LEARN_VIDEO_BYTES,
  addLearnVideoFromPath,
  addLearnVideoFromStream,
  addLearnVideoFromUrl,
  applyLearnTaskDraft,
  createLearnSession,
  deleteLearnSession,
  deleteLearnVideo,
  extractLearnVideoAudio,
  extractLearnVideoClip,
  extractLearnVideoFrame,
  latestLearnEdit,
  learnEdits,
  learnGraphicThumbnail,
  learnPreviewImagePath,
  learnTranscriptPath,
  learnVideoKeyFramePath,
  learnVideoPosterPath,
  listLearnSessions,
  publicLearnSession,
  renderLearnPreview,
  saveLearnSessionToLibrary,
  updateLearnSession,
} from "../services/learn.js";
import { listenFor, watchFor } from "../services/listening.js";
import { requestAttempt, requireActiveAttempt } from "../services/taskAttempt.js";
import { createTask, FINISHED_TASK, saveTask } from "../services/tasks.js";
import { STYLE_GUIDE_JSON_BYTES } from "./styleGuides.js";
import { jsonBody, multipartError, requireScoped } from "./util.js";

export function learnRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireLearn = (learnId: string): LearnSession =>
    requireScoped(ctx.repos.learnSessions, "learn session", learnId);

  r.get("/learn", (c) => {
    return c.json({ learnSessions: listLearnSessions(ctx).map(publicLearnSession) });
  });

  r.post("/learn", async (c) => {
    const body = c.req.header("content-type")?.includes("application/json")
      ? await jsonBody(c, CreateLearnSessionRequest)
      : {};
    const learnSession = ctx.db.transaction(() => createLearnSession(ctx, c.var.user, body), "immediate")();
    return c.json({ learnSession: publicLearnSession(learnSession) }, 201);
  });

  r.get("/learn/:learnId", (c) => {
    const learnSession = requireLearn(c.req.param("learnId"));
    return c.json({ learnSession: publicLearnSession(learnSession), edits: learnEdits(ctx, learnSession.id) });
  });

  r.put("/learn/:learnId", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const body = await jsonBody(c, UpdateLearnSessionRequest, STYLE_GUIDE_JSON_BYTES);
    const learnSession = ctx.db.transaction(
      () => updateLearnSession(ctx, c.var.user, requireLearn(learnId), body),
      "immediate",
    )();
    return c.json({ learnSession: publicLearnSession(learnSession) });
  });

  r.delete("/learn/:learnId", (c) => {
    const learnId = c.req.param("learnId");
    ctx.db.transaction(() => {
      const session = requireLearn(learnId);
      const running = latestLearnEdit(ctx, session.id);
      if (running && !FINISHED_TASK.has(running.state)) {
        throw conflict("learn_running", "Wait for Scarlet to finish studying before deleting.");
      }
      deleteLearnSession(ctx, session, c.var.user);
    }, "immediate")();
    return c.json({});
  });

  // Upload or attach a local reference video file.
  r.post("/learn/:learnId/videos", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const signal = AbortSignal.any([ctx.shutdown, c.req.raw.signal]);

    if (c.req.header("content-type")?.startsWith("application/json")) {
      requireLibraryPathAccess(c);
      const body = await jsonBody(c, z.object({ path: z.string().min(1).max(4096), originalFor: z.string().min(1).optional() }).strict());
      if (!isAbsolute(body.path)) throw badRequest("bad_path", "Video path must be absolute.");
      const res = await addLearnVideoFromPath(ctx, learnId, body.path, signal, body.originalFor);
      return c.json({ ...res, learnSession: publicLearnSession(res.learnSession) }, 201);
    }

    const tooLarge = () => new HttpError(413, "video_too_large", "Reference videos can be up to 1.5 GB.");
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_LEARN_VIDEO_BYTES, maxParts: 8 })) {
        if (part.name !== "file" || !part.isFile) continue;
        const res = await addLearnVideoFromStream(ctx, learnId, part.filename || "reference.mp4", part.body, signal);
        return c.json({ ...res, learnSession: publicLearnSession(res.learnSession) }, 201);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
    }
    throw badRequest("missing_file", "Attach a video file.");
  });

  // Add a reference video from a public web URL (e.g. YouTube).
  r.post("/learn/:learnId/videos/url", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const body = await jsonBody(c, AddLearnVideoUrlRequest);
    const signal = AbortSignal.any([ctx.shutdown, c.req.raw.signal]);
    const res = await addLearnVideoFromUrl(ctx, learnId, body.url, signal);
    return c.json({ ...res, learnSession: publicLearnSession(res.learnSession) }, 201);
  });

  r.delete("/learn/:learnId/videos/:videoId", (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const learnSession = deleteLearnVideo(ctx, learnId, c.req.param("videoId"));
    return c.json({ learnSession: publicLearnSession(learnSession) });
  });

  // Poster thumbnail for a reference video.
  r.get("/learn/:learnId/videos/:videoId/poster", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const bytes = await readFile(learnVideoPosterPath(ctx, learnId, c.req.param("videoId"))).catch(() => {
      throw notFound("video poster");
    });
    return new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
    });
  });

  r.get("/learn/:learnId/videos/:videoId/transcript", async (c) => {
    const session = requireLearn(c.req.param("learnId"));
    const video = session.videos.find(v => v.id === c.req.param("videoId"));
    if (!video?.measurements?.speechGaps?.hasTranscript) throw notFound("reference transcript");
    const transcript = await readFile(learnTranscriptPath(ctx, session.id, video.id), "utf8").catch(() => {
      throw notFound("reference transcript");
    });
    c.header("Cache-Control", "no-store");
    return c.json({ videoId: video.id, source: video.measurements.speechGaps.source, transcript });
  });

  // Pre-extracted smart key frame for Compare view & agent inspection.
  r.get("/learn/:learnId/videos/:videoId/frames/:frameId", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const bytes = await readFile(learnVideoKeyFramePath(ctx, learnId, c.req.param("videoId"), c.req.param("frameId"))).catch(() => {
      throw notFound("key frame");
    });
    return new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" },
    });
  });

  // On-demand frame extraction at any timestamp for agent inspection.
  r.get("/learn/:learnId/videos/:videoId/frame", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const t = Number(c.req.query("t") ?? 0);
    const w = c.req.query("w") ? Number(c.req.query("w")) : 1280;
    if (!Number.isFinite(t) || t < 0) throw badRequest("bad_time", "t must be a non-negative number of seconds.");
    const buf = await extractLearnVideoFrame(ctx, learnId, c.req.param("videoId"), t, Number.isFinite(w) ? w : 1280, c.req.raw.signal);
    return new Response(new Uint8Array(buf), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" },
    });
  });

  // On-demand compact MP4 clip extraction for watching reference video moments.
  r.get("/learn/:learnId/videos/:videoId/clip", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const from = Number(c.req.query("from") ?? 0);
    const to = Number(c.req.query("to") ?? from + 15);
    const slow = c.req.query("slow") ? Number(c.req.query("slow")) : 1;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      throw badRequest("bad_range", "Provide valid from and to seconds.");
    }
    const buf = await extractLearnVideoClip(
      ctx,
      learnId,
      c.req.param("videoId"),
      from,
      to,
      { slow: Number.isFinite(slow) ? slow : 1 },
      c.req.raw.signal,
    );
    return new Response(new Uint8Array(buf), {
      headers: { "Content-Type": "video/mp4", "Cache-Control": "no-store" },
    });
  });

  // On-demand WAV extraction for listening to reference video audio.
  r.get("/learn/:learnId/videos/:videoId/audio", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const from = Number(c.req.query("from") ?? 0);
    const to = Number(c.req.query("to") ?? from + 15);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      throw badRequest("bad_range", "Provide valid from and to seconds.");
    }
    const buf = await extractLearnVideoAudio(ctx, learnId, c.req.param("videoId"), from, to, c.req.raw.signal);
    return new Response(new Uint8Array(buf), {
      headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
    });
  });

  // Live 16:9 Style preview image and renderer for Learn draft.
  r.get("/learn/:learnId/preview", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const bytes = await readFile(learnPreviewImagePath(ctx, learnId)).catch(() => {
      throw notFound("learn style preview");
    });
    return new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" },
    });
  });

  r.post("/learn/:learnId/preview", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const body = await jsonBody(c, LearnPreviewRenderRequest);
    const res = await renderLearnPreview(ctx, learnId, body, AbortSignal.any([ctx.shutdown, c.req.raw.signal]));
    return c.json(res.learnSession ? { ...res, learnSession: publicLearnSession(res.learnSession) } : res);
  });

  r.get("/learn/:learnId/graphics/:graphicId/thumbnail", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const bytes = await learnGraphicThumbnail(ctx, learnId, c.req.param("graphicId"), c.req.raw.signal);
    return new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": "image/png", "Cache-Control": "private, max-age=3600" },
    });
  });

  // Start a Learn study or refinement turn in chat.
  r.post("/learn/:learnId/run", async (c) => {
    const learnId = c.req.param("learnId");
    const body = await jsonBody(c, RunLearnRequest);
    const user = c.var.user;
    const task = ctx.db.transaction(() => {
      const session = requireLearn(learnId);
      const running = latestLearnEdit(ctx, session.id);
      if (running && !FINISHED_TASK.has(running.state)) {
        throw conflict("learn_running", "Scarlet is already studying these videos.");
      }
      const prompt = body.prompt.trim();
      const videoIds = body.videoIds?.length ? body.videoIds : session.videos.map(v => v.id);
      if (!prompt && !videoIds.length) {
        throw badRequest("empty_learn_request", "Drop a reference video or type a message first.");
      }
      const hasOriginal = session.videos.some(v => v.originalFor && videoIds.includes(v.id));
      if (session.videos.some(v => v.originalFor && videoIds.includes(v.id) && !videoIds.includes(v.originalFor))) {
        throw badRequest("missing_finished_video", "Include the finished video with its original recording.");
      }
      const instruction = prompt || (hasOriginal
        ? "Study the finished videos and compare each with its available original to build a matching Style and Skill."
        : `Study the reference ${videoIds.length === 1 ? "video" : "videos"} and build a matching Style and Skill.`);
      const agent = body.agent ?? ctx.settings().defaultAgent;
      assertSelectedModelsAvailable(ctx, {
        agent,
        model: body.model,
        kind: "learn_from_video",
      });
      const task = createTask(ctx, {
        projectId: LIBRARY_PROJECT_ID,
        kind: "learn_from_video",
        agent,
        model: body.model,
        effort: body.effort,
        fast: body.fast,
        serviceTier: body.serviceTier,
        instruction,
        context: {
          learnSessionId: session.id,
          ...(videoIds.length && { learnVideoIds: videoIds }),
        },
        createdBy: actorFor(user),
      });
      logActivity(ctx, {
        projectId: null,
        actor: actorFor(user),
        type: "learn.run_requested",
        summary: `${user.name} asked ${agentName(task.agent)} to study ${session.name ? quote(session.name) : "reference videos"}: ${quote(instruction, 120)}`,
        data: { learnSessionId: session.id, taskId: task.id },
      });
      return task;
    }, "immediate")();
    return c.json({ task }, 201);
  });

  // Save Style + Skill drafts from an authorized learn_from_video task.
  r.post("/projects/:id/tasks/:taskId/learn-draft", async (c) => {
    const body = await jsonBody(c, TaskLearnDraft.extend({ learnSessionId: z.string(), hostId: z.string() }).strict());
    const projectId = c.req.param("id");
    const learnSession = ctx.db.transaction(() => {
      const task = ctx.repos.tasks.get(c.req.param("taskId"));
      if (!task || task.projectId !== projectId) throw notFound("learn task");
      const target = learnSessionTarget(task, projectId);
      if (!target || task.createdBy.id !== c.var.user.id || target.learnSessionId !== body.learnSessionId || target.hostId !== body.hostId) {
        throw forbidden("This task is not authorized to update this Learn study.");
      }
      requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
      const { learnSessionId, hostId: _hostId, ...draft } = body;
      const saved = applyLearnTaskDraft(ctx, learnSessionId, draft, task.context.learnVideoIds);
      saveTask(ctx, { ...task, resultLearnSessionId: saved.id });
      return saved;
    }, "immediate")();
    return c.json({ learnSession: publicLearnSession(learnSession) });
  });

  // Delegate watching a Learn reference video stretch to a vision-capable helper model.
  r.post("/projects/:id/tasks/:taskId/learn-watch", async (c) => {
    const projectId = c.req.param("id");
    const taskId = c.req.param("taskId");
    const body = await jsonBody(c, z.object({
      learnSessionId: z.string().min(1),
      learnVideoId: z.string().min(1),
      from: z.number().nonnegative(),
      to: z.number().positive(),
      slow: z.number().int().min(1).max(4).optional(),
      question: z.string().min(1).max(2000),
      waitMs: z.number().int().min(1000).max(180_000).optional(),
      again: z.boolean().optional(),
    }).strict());
    const task = ctx.repos.tasks.get(taskId);
    if (!task || task.projectId !== projectId) throw notFound("learn task");
    const target = learnSessionTarget(task, projectId);
    if (!target || target.learnSessionId !== body.learnSessionId) {
      throw forbidden("This task is not authorized to watch videos in this Learn study.");
    }
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
    const result = await watchFor(
      ctx,
      task.id,
      {
        learnSessionId: body.learnSessionId,
        learnVideoId: body.learnVideoId,
        from: body.from,
        to: body.to,
        slow: body.slow,
        question: body.question,
      },
      body.waitMs ?? 90_000,
      body.again,
    );
    return c.json(result);
  });

  // Delegate listening to a Learn reference video passage to an audio-capable helper model.
  r.post("/projects/:id/tasks/:taskId/learn-listen", async (c) => {
    const projectId = c.req.param("id");
    const taskId = c.req.param("taskId");
    const body = await jsonBody(c, z.object({
      learnSessionId: z.string().min(1),
      learnVideoId: z.string().min(1),
      from: z.number().nonnegative(),
      to: z.number().positive(),
      question: z.string().min(1).max(2000),
      waitMs: z.number().int().min(1000).max(180_000).optional(),
      again: z.boolean().optional(),
    }).strict());
    const task = ctx.repos.tasks.get(taskId);
    if (!task || task.projectId !== projectId) throw notFound("learn task");
    const target = learnSessionTarget(task, projectId);
    if (!target || target.learnSessionId !== body.learnSessionId) {
      throw forbidden("This task is not authorized to listen to videos in this Learn study.");
    }
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), projectId, task.id);
    const result = await listenFor(
      ctx,
      task.id,
      {
        learnSessionId: body.learnSessionId,
        learnVideoId: body.learnVideoId,
        from: body.from,
        to: body.to,
        question: body.question,
      },
      body.waitMs ?? 90_000,
      body.again,
    );
    return c.json(result);
  });

  // Publish (save or update) the Learn session into a linked @style and /skill in the library.
  r.post("/learn/:learnId/save", async (c) => {
    const learnId = c.req.param("learnId");
    requireLearn(learnId);
    const body = c.req.header("content-type")?.includes("application/json")
      ? await jsonBody(c, SaveLearnToLibraryRequest)
      : {};
    const saved = await saveLearnSessionToLibrary(ctx, c.var.user, learnId, body);
    return c.json({ ...saved, learnSession: publicLearnSession(saved.learnSession) });
  });

  return r;
}
