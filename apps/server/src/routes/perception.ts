import { stat } from "node:fs/promises";
import { parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { heardAudio, resolveMediaFileAsync } from "@scarlet/render";
import { Hono, type Context } from "hono";
import { z } from "zod/v3";
import type { MediaAsset } from "@scarlet/timeline";
import { ImageAspectRatio, SOURCE_AUDIO_MOST } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { serveOriginal } from "../files.js";
import { branchForAttempt, resolveBranchProject } from "../services/branches.js";
import { exportReports } from "../services/exportReport.js";
import { mixReader } from "../services/mixLoudness.js";
import { resolveTimeline } from "../services/timeline.js";
import { measuredLoudness, measuredSoundLevels } from "../render/loudness.js";
import { faces } from "../services/faces.js";
import { generateImageFor, MAX_REFERENCE_IMAGES, readGeneratedImage, readGeneratedImageReference, submitGeneratedImage } from "../services/imageGeneration.js";
import { lipSync } from "../services/lipSync.js";
import { MOUTH_MAX_STRETCHES, MOUTH_MAX_STRETCH_SECONDS, MOUTH_MAX_TOTAL_SECONDS, mouthActivity } from "../services/mouthActivity.js";
import { musicBeats } from "../services/musicBeats.js";
import { pictureCuts } from "../services/pictureCuts.js";
import { clickSync } from "../services/clickSync.js";
import { readPreviewSync } from "../services/readPreviewSync.js";
import { screenMotion } from "../services/screenMotion.js";
import { screenText } from "../services/screenText.js";
import { stillText } from "../services/stillText.js";
import { listenFor, watchFor } from "../services/listening.js";
import { independentReview } from "../services/watchReviewCheck.js";
import { handOff } from "../services/taskModels.js";
import { askAreas, editShowAreas, showArea, type ShowAreaEdit } from "../services/showArea.js";
import { requestAttempt, requireActiveAttempt } from "../services/taskAttempt.js";
import { jsonBody, multipartError, optionalNumberParam, requireMedia, requireProjectHeader } from "./util.js";

/** A picture sent to be read. A long page captured sharp is tens of megabytes. */
const MOST_PICTURE_BYTES = 128 * 1024 * 1024;

function requireSourceRange(from: number | undefined, to: number | undefined) {
  if ((from !== undefined && from < 0) || (from !== undefined && to !== undefined && to <= from)) {
    throw badRequest("bad_range", "Choose a positive source range in seconds.");
  }
}

/** What a request sent, up to the engine's size limit, or null where it isn't JSON: each route says what it takes. */
const sentJson = (c: Context<AppEnv>): Promise<unknown> => jsonBody(c, z.unknown()).catch((error: unknown) => {
  if (error instanceof HttpError && error.code === "bad_json") return null;
  throw error;
});

/** Read-only measurements the agent tools need beyond waveforms and transcripts. */
export function perceptionRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();
  const mix = mixReader(ctx);
  r.post("/projects/:projectId/mix-loudness", async c => {
    const id = c.req.param("projectId");
    const body = await jsonBody(c, z.object({
      version: z.string().min(1).optional(), from: z.number().finite().nonnegative().optional(), to: z.number().finite().positive().optional(),
    }).strict());
    const project = resolveBranchProject(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    const timeline = resolveTimeline(ctx, project, body.version);
    const wait = Math.min(60, Math.max(0, optionalNumberParam(c.req.query("wait"), "wait") ?? 20));
    return c.json(await mix(project, timeline, body, wait * 1000));
  });

  // Finished video exports as files: what each holds, beside what its mix asks for. Starts no export.
  r.get("/projects/:projectId/export-reports", async c => {
    const wait = Math.min(60, Math.max(0, optionalNumberParam(c.req.query("wait"), "wait") ?? 20));
    const project = requireProjectHeader(ctx, c.req.param("projectId"));
    return c.json({ exports: await exportReports(ctx, project.id, { renderId: c.req.query("renderId"), waitMs: wait * 1000 }) });
  });

  // Integrated loudness (EBU R128) of a source's chosen audio track, or its first, optionally for a range.
  r.get("/projects/:projectId/media/:mediaId/loudness", async c => {
    const media = requireMedia(ctx, c.req.param("mediaId"), c.req.param("projectId"));
    if (media.kind !== "audio" && !media.hasAudio) throw badRequest("no_audio", "This media has no audio to measure.");
    const from = optionalNumberParam(c.req.query("from"), "from"), to = optionalNumberParam(c.req.query("to"), "to");
    requireSourceRange(from, to);
    // Past the end there is no sound, and FFmpeg's summary of nothing reads as -70 LUFS peaking at full scale.
    if (!(Math.min(to ?? Infinity, media.duration || Infinity) > (from ?? 0))) {
      throw badRequest("bad_range", media.duration ? `Choose a range inside 0–${media.duration.toFixed(2)} s.` : "Choose a positive source range in seconds.");
    }
    const file = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
    if (!file) throw notFound("source file");
    const info = await stat(file);
    // A measurement someone asked for, such as a running edit's, isn't stopped by a pause of the project's media work.
    const identity = [media.hash, info.size, info.ctimeMs, info.mtimeMs];
    const opts = { from, to, projectId: media.projectId, audio: heardAudio(media), stop: ctx.projectSignal(media.projectId) };
    const [result, soundLevels] = await Promise.all([
      measuredLoudness(ctx, file, identity, opts),
      c.req.query("soundLevels") === "true" ? measuredSoundLevels(ctx, file, identity, opts) : undefined,
    ]);
    return c.json({ mediaId: media.id, ...(from !== undefined && { from }), ...(to !== undefined && { to }), ...result, soundLevels });
  });

  /**
   * A reading of a video's picture over a range. What the caller asked wrong is a 400 and a recording not ready to read
   * is a 409; a caller that went away gets 499. Anything else is the engine's fault and goes to the error handler as a 500.
   */
  const readPicture = <T>(name: string, read: (media: MediaAsset & { projectId: string }, range: { from?: number; to?: number },
    opts: { waitMs: number; signal: AbortSignal }, c: Context<AppEnv>) => Promise<T>) => async (c: Context<AppEnv>) => {
    const media = requireMedia(ctx, c.req.param("mediaId") ?? "", c.req.param("projectId") ?? "");
    if (media.kind !== "video") throw badRequest("no_picture", "Only a video has a picture to read.");
    const number = (key: string) => optionalNumberParam(c.req.query(key), key);
    const from = number("from"), to = number("to"), wait = number("wait");
    requireSourceRange(from, to);
    // The reading checks these too: asked here first, they are answered for what they are rather than as a fault.
    const duration = media.duration;
    if (!duration) throw conflict("not_ready", "The recording is still being prepared. Ask again in a moment.");
    if (!await resolveMediaFileAsync(ctx.paths.media(media.projectId), media)) throw notFound("source file");
    if (!(Math.min(duration, to ?? duration) > Math.max(0, from ?? 0))) {
      throw badRequest("bad_range", `Choose a range inside the recording's ${duration.toFixed(2)} s.`);
    }
    const signal = c.req.raw.signal;
    try {
      const result = await read(media, { from, to }, { waitMs: Math.max(0, Math.min(60, wait ?? 30)) * 1000, signal }, c);
      return signal.aborted ? new Response(null, { status: 499 }) : c.json(result as object);
    } catch (error) {
      if (signal.aborted) return new Response(null, { status: 499 });
      if (error instanceof HttpError) throw error;
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };

  // The text on screen in a range of a video, read once and kept. A range not read yet is read now: the answer waits up
  // to `wait` seconds (default 30) and says how much it has read, and the reading carries on for the next ask.
  // Beats, bars, tempo and level sections of music, read from its sound.
  r.get("/projects/:projectId/media/:mediaId/music-beats", async c => {
    const media = requireMedia(ctx, c.req.param("mediaId"), c.req.param("projectId"));
    const from = optionalNumberParam(c.req.query("from"), "from"), to = optionalNumberParam(c.req.query("to"), "to");
    requireSourceRange(from, to);
    return c.json({ mediaId: media.id, ...(await ctx.track(musicBeats(ctx, media, { from, to }, c.req.raw.signal), media.projectId)) });
  });

  r.get("/projects/:projectId/media/:mediaId/screen-text", readPicture("screen text", (media, range, opts, c) =>
    screenText(ctx, media, range, { ...opts, query: c.req.query("q") || undefined })));

  // The text in one picture the agent holds, such as a page it captured or a crop it will show: each line, its box and
  // where its letters sit.
  r.post("/projects/:projectId/picture-text", async c => {
    const project = requireProjectHeader(ctx, c.req.param("projectId"));
    let picture: Uint8Array | undefined;
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MOST_PICTURE_BYTES, maxParts: 4 })) {
        if (part.isFile) picture = await part.bytes();
      }
    } catch (error) {
      multipartError(error, { tooLarge: () => new HttpError(413, "picture_too_large", "This picture is too large to read."),
        invalid: () => badRequest("bad_upload", "Incomplete or invalid upload.") });
    }
    if (!picture?.length) throw badRequest("missing_file", "Send the picture to read.");
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    return c.json(await ctx.track(stillText(ctx, picture, signal), project.id));
  });

  r.get("/projects/:projectId/media/:mediaId/preview-sync/:screenId", async c => {
    const projectId = c.req.param("projectId");
    const camera = requireMedia(ctx, c.req.param("mediaId"), projectId);
    const screen = requireMedia(ctx, c.req.param("screenId"), projectId);
    if (camera.kind !== "video" || screen.kind !== "video" || camera.id === screen.id)
      throw badRequest("bad_pair", "Choose two different video recordings.");
    return c.json({ match: await ctx.track(readPreviewSync(ctx, camera, screen, c.req.raw.signal), projectId) });
  });

  // Where a screen recording starts against the one that heard the keys and clicks made on it. Waits up to `wait` seconds
  // (default 60) for the screen to be read; it is read on meanwhile, and kept.
  r.get("/projects/:projectId/media/:mediaId/click-sync/:screenId", async c => {
    const projectId = c.req.param("projectId"), wait = optionalNumberParam(c.req.query("wait"), "wait");
    const heard = requireMedia(ctx, c.req.param("mediaId"), projectId), screen = requireMedia(ctx, c.req.param("screenId"), projectId);
    if (screen.kind !== "video" || (heard.kind !== "video" && heard.kind !== "audio") || heard.hasAudio === false || heard.id === screen.id)
      throw badRequest("bad_pair", "Choose a recording with sound, then another that is a video.");
    return c.json(await ctx.track(clickSync(ctx, heard, screen, { waitMs: Math.max(0, Math.min(240, wait ?? 60)) * 1000, signal: c.req.raw.signal }), projectId));
  });

  // Where a video's picture changes in a range, second by second, read once and kept as screen text is.
  r.get("/projects/:projectId/media/:mediaId/screen-motion", readPicture("screen motion", (media, range, opts) => screenMotion(ctx, media, range, opts)));

  // Where a video's picture cuts in a range: much of it changing at once and holding either side. Read once and kept.
  r.get("/projects/:projectId/media/:mediaId/picture-cuts", readPicture("picture cuts", (media, range, opts) => pictureCuts(ctx, media, range, opts)));

  // Where the faces are in a range of a video, found once and kept. A range not read yet is read now, as screen text is.
  r.get("/projects/:projectId/media/:mediaId/faces", readPicture("faces", (media, range, opts) => faces(ctx, media, range, opts)));

  // Whether a video's sound keeps time with its own picture, from a face talking in it: a few stretches across the range,
  // each measured once and kept. Waits up to `wait` seconds (default 60); stretches not done yet carry on.
  r.get("/projects/:projectId/media/:mediaId/lip-sync", readPicture("lip sync", (media, range, opts, c) => {
    const count = optionalNumberParam(c.req.query("count"), "count"), seconds = optionalNumberParam(c.req.query("seconds"), "seconds");
    if (count !== undefined && !(Number.isInteger(count) && count >= 1 && count <= 20)) throw badRequest("bad_count", "count is 1 to 20 stretches.");
    if (seconds !== undefined && !(seconds >= 5 && seconds <= 120)) throw badRequest("bad_seconds", "seconds is 5 to 120 a stretch.");
    if (media.hasAudio === false) throw badRequest("no_audio", "This video has no sound of its own to measure against its picture.");
    const wait = optionalNumberParam(c.req.query("wait"), "wait");
    return lipSync(ctx, media, { ...range, count, seconds }, { waitMs: Math.max(0, Math.min(240, wait ?? 60)) * 1000, signal: opts.signal });
  }));

  // Per-face mouth movement over requested source stretches, for matching speakers to camera angles.
  r.post("/projects/:projectId/media/:mediaId/mouth-activity", async c => {
    const media = requireMedia(ctx, c.req.param("mediaId") ?? "", c.req.param("projectId") ?? "");
    if (media.kind !== "video") throw badRequest("no_picture", "Only a video has a picture to read.");
    if (!media.duration) throw conflict("not_ready", "The recording is still being prepared. Ask again in a moment.");
    if (!await resolveMediaFileAsync(ctx.paths.media(media.projectId), media)) throw notFound("source file");
    const body = await sentJson(c) as { stretches?: unknown } | null;
    if (!body || !Array.isArray(body.stretches) || !body.stretches.length || body.stretches.length > MOUTH_MAX_STRETCHES) {
      throw badRequest("bad_request", `Send stretches: 1 to ${MOUTH_MAX_STRETCHES} { from, to } source ranges.`);
    }
    const stretches: Array<{ from: number; to: number }> = [];
    let total = 0;
    for (const item of body.stretches) {
      if (!item || typeof item !== "object" || typeof (item as { from?: unknown }).from !== "number" || typeof (item as { to?: unknown }).to !== "number") {
        throw badRequest("bad_request", "Each stretch needs numeric from and to in source seconds.");
      }
      const { from, to } = item as { from: number; to: number };
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) {
        throw badRequest("bad_range", "Choose a positive source range with to > from.");
      }
      if (to - from > MOUTH_MAX_STRETCH_SECONDS + 0.05) {
        throw badRequest("bad_range", `Each stretch can be at most ${MOUTH_MAX_STRETCH_SECONDS} s.`);
      }
      total += to - from;
      stretches.push({ from, to });
    }
    if (total > MOUTH_MAX_TOTAL_SECONDS + 0.1) {
      throw badRequest("bad_range", `Total stretches can be at most ${MOUTH_MAX_TOTAL_SECONDS} s.`);
    }
    const wait = optionalNumberParam(c.req.query("wait"), "wait");
    const signal = c.req.raw.signal;
    try {
      const result = await mouthActivity(ctx, media, stretches, { waitMs: Math.max(0, Math.min(120, wait ?? 30)) * 1000, signal });
      return signal.aborted ? new Response(null, { status: 499 }) : c.json(result);
    } catch (error) {
      if (signal.aborted) return new Response(null, { status: 499 });
      if (error instanceof HttpError) throw error;
      throw new Error(`mouth activity: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  });

  // What of a video's picture viewers may see: the areas given for it and where each holds. When matching needs the
  // recording's edges, wait up to `wait` seconds (default 30).
  const areaWait = (c: Context<AppEnv>) => Math.max(0, Math.min(240, optionalNumberParam(c.req.query("wait"), "wait") ?? 30)) * 1000;
  const videoFor = (c: Context<AppEnv>) => {
    const media = requireMedia(ctx, c.req.param("mediaId") ?? "", c.req.param("projectId") ?? "");
    if (media.kind !== "video") throw badRequest("no_picture", "Only a video has a picture to show.");
    if (!media.duration) throw conflict("not_ready", "The recording is still being prepared. Ask again in a moment.");
    return media;
  };
  r.get("/projects/:projectId/media/:mediaId/show-area", async c => c.json(await showArea(ctx, videoFor(c), { waitMs: areaWait(c) })));
  r.post("/projects/:projectId/media/:mediaId/show-area", async c => {
    const media = videoFor(c);
    const body = await sentJson(c) as ShowAreaEdit | null;
    const listOf = (value: unknown, fits: (item: any) => boolean) => value === undefined || (Array.isArray(value) && value.every(fits));
    if (!body || !listOf(body.set, item => typeof item?.at === "number" && Array.isArray(item.area)) || !listOf(body.remove, at => typeof at === "number")) {
      throw badRequest("bad_request", "Send set: [{ at, area }] and/or remove: [at].");
    }
    // A run sets areas only while it is the run at work: a look stopped with the request that asked for it says nothing.
    const attempt = requestAttempt(c.req.raw);
    requireActiveAttempt(ctx, attempt, media.projectId);
    await editShowAreas(ctx, media, body, attempt);
    return c.json(await showArea(ctx, media, { waitMs: areaWait(c) }));
  });

  // Have the frames at these source seconds looked at for what viewers may see, each by a short run of its own, and
  // wait for the answers. Only a running request asks: its agent and model do the looking.
  r.post("/projects/:projectId/media/:mediaId/show-area/ask", async c => {
    const media = videoFor(c);
    const body = await sentJson(c) as { seconds?: unknown; taskId?: unknown; again?: unknown } | null;
    if (!body || !Array.isArray(body.seconds) || body.seconds.some(n => typeof n !== "number") || typeof body.taskId !== "string") {
      throw badRequest("bad_request", "Send seconds: [source second] and taskId.");
    }
    // A run asks for looks for itself, while it is at work: one stopped or put back in line starts none.
    const attempt = requestAttempt(c.req.raw);
    if (attempt) requireActiveAttempt(ctx, attempt, media.projectId, body.taskId);
    const asked = await askAreas(ctx, media, { seconds: body.seconds as number[], taskId: body.taskId, waitMs: areaWait(c), again: body.again === true });
    return c.json({ ...asked, ...await showArea(ctx, media, { waitMs: 5000 }) });
  });

  // Have a model that hears listen to a passage for a request whose own model can't, and wait up to `wait` seconds
  // (default 60) for what it heard. Only a running request asks, for itself.
  r.post("/projects/:projectId/listen", async c => {
    const body = await sentJson(c) as { taskId?: unknown; mediaId?: unknown; version?: unknown; from?: unknown; to?: unknown; voice?: unknown; question?: unknown; again?: unknown } | null;
    const { taskId, mediaId, version, from, to, voice, question, again } = body ?? {};
    if (typeof taskId !== "string" || typeof from !== "number" || typeof to !== "number" || typeof question !== "string" || !question.trim()
      || (mediaId !== undefined && typeof mediaId !== "string") || (version !== undefined && typeof version !== "string") || (!mediaId && !version && version !== undefined)) {
      throw badRequest("bad_request", "Send taskId, from, to and question, with mediaId for a recording or version for the edit.");
    }
    requireSourceRange(from, to);
    if (to - from > SOURCE_AUDIO_MOST + 0.05) throw badRequest("bad_range", `Choose a passage of up to ${SOURCE_AUDIO_MOST} s.`);
    if (question.length > 2000) throw badRequest("bad_request", "Ask in up to 2,000 characters.");
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), c.req.param("projectId"), taskId);
    const wait = Math.max(0, Math.min(240, optionalNumberParam(c.req.query("wait"), "wait") ?? 60)) * 1000;
    // No recording named is the edit, as watch takes it.
    const heardVoice: "me" | "other voices" | undefined = voice === "me" || voice === "other voices" ? voice : undefined;
    const ask = { ...(mediaId ? { mediaId } : { version: version || "head" }), from, to, voice: heardVoice, question };
    const signal = AbortSignal.any([c.req.raw.signal, ctx.shutdown]);
    return c.json(await listenFor(ctx, taskId, ask, wait, again === true, signal));
  });

  // Have a model that watches video watch a stretch of a recording or of the edit for a request whose own model can't,
  // and wait up to `wait` seconds (default 60) for what it saw. Only a running request asks, for itself.
  r.post("/projects/:projectId/watch", async c => {
    const body = await sentJson(c) as { taskId?: unknown; mediaId?: unknown; version?: unknown; from?: unknown; to?: unknown; slow?: unknown; question?: unknown; again?: unknown } | null;
    const { taskId, mediaId, version, from, to, slow, question, again } = body ?? {};
    if (typeof taskId !== "string" || typeof from !== "number" || typeof to !== "number" || typeof question !== "string" || !question.trim()
      || (mediaId !== undefined && typeof mediaId !== "string") || (version !== undefined && typeof version !== "string") || (slow !== undefined && typeof slow !== "number")) {
      throw badRequest("bad_request", "Send taskId, from, to and question, with mediaId for a recording or version for the edit.");
    }
    requireSourceRange(from, to);
    if (question.length > 2000) throw badRequest("bad_request", "Ask in up to 2,000 characters.");
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), c.req.param("projectId"), taskId);
    const wait = Math.max(0, Math.min(240, optionalNumberParam(c.req.query("wait"), "wait") ?? 60)) * 1000;
    const signal = AbortSignal.any([c.req.raw.signal, ctx.shutdown]);
    return c.json(await watchFor(ctx, taskId, { ...(mediaId && { mediaId }), ...(version && { version }), from, to, ...(slow !== undefined && { slow }), question }, wait, again === true, signal));
  });

  const ReviewRequest = z.union([
    z.object({ taskId: z.string().min(1), version: z.string().min(1), question: z.string().trim().min(1).max(8000) }).strict(),
    z.object({ taskId: z.string().min(1), reviewId: z.string().min(1) }).strict(),
  ]);
  r.post("/projects/:projectId/independent-review", async c => {
    const ask = await jsonBody(c, ReviewRequest);
    const task = requireActiveAttempt(ctx, requestAttempt(c.req.raw), c.req.param("projectId"), ask.taskId);
    if (!task) throw badRequest("invalid_review_request", "Choose an active edit.");
    const wait = Math.max(0, Math.min(120, optionalNumberParam(c.req.query("wait"), "wait") ?? 60)) * 1000;
    return c.json(await independentReview(ctx, task, ask, wait, AbortSignal.any([c.req.raw.signal, ctx.shutdown])));
  });

  // Hand one kind of work to the model the editor chose for it in Task models, and wait up to `wait` seconds (default
  // 120) for what it saved and said. Only a running request hands off, for itself.
  r.post("/projects/:projectId/hand-off", async c => {
    const body = await sentJson(c) as { taskId?: unknown; type?: unknown; brief?: unknown; handoffId?: unknown } | null;
    const { taskId, type, brief, handoffId } = body ?? {};
    if (typeof taskId !== "string" || (typeof handoffId !== "string" && (typeof type !== "string" || typeof brief !== "string"))) {
      throw badRequest("bad_request", "Send taskId with type and brief, or with handoffId.");
    }
    if (typeof brief === "string" && brief.length > 8000) throw badRequest("bad_request", "Brief in up to 8,000 characters.");
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), c.req.param("projectId"), taskId);
    const wait = Math.max(0, Math.min(240, optionalNumberParam(c.req.query("wait"), "wait") ?? 120)) * 1000;
    const signal = AbortSignal.any([c.req.raw.signal, ctx.shutdown]);
    return c.json(await handOff(ctx, taskId, { type: typeof type === "string" ? type : undefined, brief: typeof brief === "string" ? brief : undefined,
      handoffId: typeof handoffId === "string" ? handoffId : undefined }, wait, signal));
  });

  const ReferenceSchema = z.union([
    z.object({
      data: z.string().min(1),
      filename: z.string().max(255).optional(),
      mimeType: z.string().max(100).optional(),
      note: z.string().max(400).optional(),
    }),
    z.object({
      mediaId: z.string().min(1),
      t: z.number().min(0).optional(),
      area: z.tuple([z.number().min(0).max(100), z.number().min(0).max(100), z.number().min(0).max(100), z.number().min(0).max(100)])
        .refine(a => a[2] - a[0] >= 1 && a[3] - a[1] >= 1, "area must cover at least 1% in each direction")
        .optional(),
      note: z.string().max(400).optional(),
    }),
    z.object({
      attachmentId: z.string().min(1),
      note: z.string().max(400).optional(),
    }),
  ]);
  const GenerateImageBody = z.object({
    taskId: z.string().min(1),
    jobId: z.string().min(1).optional(),
    prompt: z.string().max(4000).optional(),
    aspectRatio: ImageAspectRatio.optional(),
    transparent: z.boolean().optional(),
    references: z.array(ReferenceSchema).max(MAX_REFERENCE_IMAGES).optional(),
    again: z.boolean().optional(),
  });
  const SubmitImageBody = z.object({
    taskId: z.string().min(1),
    data: z.string().min(1),
    note: z.string().max(600).optional(),
  });

  // Generate or edit an image via the configured image-generation helper, waiting up to `wait` seconds (default 90).
  r.post("/projects/:projectId/generate-image", async c => {
    const project = requireProjectHeader(ctx, c.req.param("projectId"));
    const body = await jsonBody(c, GenerateImageBody, 112 * 1024 * 1024);
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), project.id, body.taskId);
    const wait = Math.max(0, Math.min(240, optionalNumberParam(c.req.query("wait"), "wait") ?? 90)) * 1000;
    const signal = AbortSignal.any([c.req.raw.signal, ctx.shutdown]);
    return c.json(await generateImageFor(ctx, body.taskId, body, wait, body.again === true, signal));
  });

  r.get("/projects/:projectId/generated-images/:jobId", async c => {
    const project = requireProjectHeader(ctx, c.req.param("projectId"));
    const found = await readGeneratedImage(ctx, project.id, c.req.param("jobId"));
    return serveOriginal(c.req.raw, found.path, {
      contentType: found.mimeType,
      cacheControl: "private, no-cache",
    });
  });

  r.get("/projects/:projectId/generated-images/:jobId/references/:refId", async c => {
    const project = requireProjectHeader(ctx, c.req.param("projectId"));
    const found = await readGeneratedImageReference(ctx, project.id, c.req.param("jobId"), c.req.param("refId"));
    return serveOriginal(c.req.raw, found.path, {
      contentType: found.mimeType,
      cacheControl: "private, no-cache",
    });
  });

  r.post("/projects/:projectId/generated-images/:jobId/result", async c => {
    const project = requireProjectHeader(ctx, c.req.param("projectId"));
    const body = await jsonBody(c, SubmitImageBody, 48 * 1024 * 1024);
    requireActiveAttempt(ctx, requestAttempt(c.req.raw), project.id, body.taskId);
    const bytes = Buffer.from(body.data, "base64");
    const meta = await submitGeneratedImage(ctx, project.id, c.req.param("jobId"), body.taskId, bytes, body.note);
    return c.json(meta, 201);
  });

  return r;
}
