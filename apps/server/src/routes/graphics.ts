import { parseMultipartRequest } from "@remix-run/multipart-parser/future";
import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { capturePage, findChrome, MAX_PAGE_CAPTURE_HEIGHT, MAX_PAGE_CAPTURE_PIXELS } from "@scarlet/render";
import { isProjectReference, MediaFolderPath } from "@scarlet/timeline";
import { requireLibraryPathAccess } from "./libraryAccess.js";
import { Hono } from "hono";
import { z } from "zod/v3";
import { CapturePhrases, GraphicRenderRequest, SaveStyleGuideRequest } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, forbidden, HttpError, notFound } from "../errors.js";
import { fileBytes, serveOriginal } from "../files.js";
import { requestAttempt, requireProjectEditAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { assetPath, findAttachment, mimeFor, graphicSource, MAX_ATTACHMENT_BYTES, MAX_DOCUMENT_PAGES, parseGraphicWaitMs, readDocument, removeStyleGuide, renderProjectGraphic,
  saveAttachment, saveStyleGuide, startGraphicRenderJob, waitGraphicRenderJob } from "../services/graphics.js";
import { publicWebAddress } from "../services/publicWeb.js";
import { downloadWebImage, MAX_IMAGE_RESULTS, searchWebImages } from "../services/webImage.js";
import { MAX_WEB_RESULTS, searchWeb } from "../services/webSearch.js";
import { fetchWebSound } from "../services/webSound.js";
import { aboutWebVideo, MAX_VIDEO_SEARCH_RESULTS, readWebVideoPart, saveWebVideoPart, searchWebVideos, webVideoCaptions } from "../services/webVideo.js";
import { branchForAttempt, resolveBranchProject } from "../services/branches.js";
import { jsonBody, multipartError, requireProjectHeader } from "./util.js";

const WebCaptureRequest = z.object({
  url: z.string().trim().max(4096),
  locate: CapturePhrases.optional(),
  width: z.number().int().min(320).max(3840).optional(),
  height: z.number().int().min(240).max(4000).optional(),
  fullPage: z.boolean().optional(),
  colorScheme: z.enum(["light", "dark"]).optional(),
  // Pixels per CSS pixel: 4 over a 1920 × 1080 window is an 8K picture.
  scale: z.number().min(1).max(4).optional(),
});

/** A page's picture unless the caller asks otherwise: 8K, a 1920 × 1080 window drawn at 4× (7680 × 4320). */
const DEFAULT_CAPTURE = { width: 1920, height: 1080, scale: 4 } as const;

const WebVideoRequest = z.object({
  url: z.string().trim().max(4096),
  from: z.number().min(0).optional(),
  to: z.number().min(0).optional(),
  height: z.number().int().min(144).max(4320).optional(),
  captionsFrom: z.number().min(0).optional(),
});

const WebSearchRequest = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(MAX_WEB_RESULTS).optional(),
});

const WebVideoSearchRequest = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(MAX_VIDEO_SEARCH_RESULTS).optional(),
  thumbnails: z.boolean().optional(),
});

const WebImageSearchRequest = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(MAX_IMAGE_RESULTS).optional(),
  source: z.enum(["all", "wikipedia", "commons", "openverse"]).optional(),
  thumbnails: z.boolean().optional(),
});

const WebImageDownloadRequest = z.object({
  url: z.string().trim().min(1).max(4096),
});
const WebSoundRequest = WebImageDownloadRequest;

export function graphicRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  // -- attachments ----------------------------------------------------------

  r.on("POST", ["/projects/:id/attachments", "/projects/:id/references"], async (c) => {
    const isReference = c.req.path.endsWith("/references");
    if (isReference) requireLibraryPathAccess(c);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), project.id);
    ctx.paths.ensureProject(project.id);
    const tooLarge = () => new HttpError(413, "attachment_too_large", `An attachment can be up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
    // The desktop app's own drops arrive as paths, as /media/import's do: the engine copies the file in.
    if (isReference || c.req.header("content-type")?.startsWith("application/json")) {
      if (c.var.standalone || requestAttempt(c.req.raw)) throw forbidden("Use media_import to request local files in Scarlet.");
      const { path, folder } = await jsonBody(c, z.object({
        path: z.string().min(1).max(32767), folder: MediaFolderPath.optional(),
      }));
      if (isReference && !isProjectReference(path)) throw badRequest("unsupported_reference", "Choose a PDF, Word, Markdown, text or SVG file.");
      const info = isAbsolute(path) ? await stat(path).catch(() => null) : null;
      if (info?.isDirectory()) throw badRequest("directory_attachment", "Drop individual files rather than a folder.");
      if (!info?.isFile()) throw notFound("file");
      if (info.size > MAX_ATTACHMENT_BYTES) throw tooLarge();
      const attachment = await saveAttachment(ctx, project.id, basename(path), fileBytes(path), mimeFor(path), c.req.raw.signal);
      if (isReference) {
        // Read the latest list after the copy. A second import may have finished in the meantime.
        const saved = ctx.db.transaction(() => {
          const current = requireProjectHeader(ctx, project.id);
          const reference = { ...attachment, ...(folder && { folder }) };
          const updated = ctx.repos.projects.update(project.id, { referenceFiles: [...current.referenceFiles ?? [], reference] });
          ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
          return updated;
        }, "immediate")();
        return c.json({ attachment, project: saved }, 201);
      }
      return c.json({ attachment }, 201);
    }
    if (Number(c.req.header("content-length")) > MAX_ATTACHMENT_BYTES + 64 * 1024) throw tooLarge();
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: MAX_ATTACHMENT_BYTES, maxParts: 8 })) {
        if (part.name !== "file" || !part.isFile) continue;
        const attachment = await saveAttachment(ctx, project.id, part.filename || "attachment", part, part.mediaType, c.req.raw.signal);
        return c.json({ attachment }, 201);
      }
    } catch (error) {
      multipartError(error, { tooLarge, invalid: () => badRequest("bad_upload", "Incomplete or invalid upload. Please try again.") });
    }
    throw badRequest("missing_file", "multipart field `file` is required");
  });

  r.delete("/projects/:id/references/:attachmentId", c => {
    requireLibraryPathAccess(c);
    // Remove only the Media entry. An earlier message or a saved draft may still hold this attachment.
    const project = ctx.db.transaction(() => {
      const current = requireProjectHeader(ctx, c.req.param("id"));
      const referenceFiles = (current.referenceFiles ?? []).filter(file => file.id !== c.req.param("attachmentId"));
      if (referenceFiles.length === (current.referenceFiles?.length ?? 0)) throw notFound("reference");
      const updated = ctx.repos.projects.update(current.id, { referenceFiles });
      ctx.bus.publish({ type: "project.updated", projectId: current.id, project: updated });
      return updated;
    }, "immediate")();
    return c.json({ project });
  });

  r.get("/projects/:id/attachments/:attachmentId", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const found = await findAttachment(ctx, project.id, c.req.param("attachmentId"));
    if (!found) throw notFound("attachment");
    return serveOriginal(c.req.raw, found.path, {
      contentType: found.attachment.mime ?? "application/octet-stream",
      cacheControl: "private, no-cache",
    });
  });

  r.post("/projects/:id/documents/read", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, z.object({ attachmentId: z.string().optional(), styleGuide: z.boolean().optional(),
      pages: z.array(z.number().int().positive()).max(MAX_DOCUMENT_PAGES).optional() }).refine(b => !!b.attachmentId !== !!b.styleGuide, "Name an attachment or the style guide."));
    return c.json(await readDocument(ctx, project.id, body, AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal])));
  });

  // -- style guide ----------------------------------------------------------

  r.put("/projects/:id/style-guide", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), project.id);
    const body = await jsonBody(c, SaveStyleGuideRequest, 1024 * 1024);
    return c.json({ styleGuide: await saveStyleGuide(ctx, project.id, body, c.var.user) });
  });

  r.delete("/projects/:id/style-guide", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    requireProjectEditAttempt(ctx, requestAttempt(c.req.raw), project.id);
    await removeStyleGuide(ctx, project.id, c.var.user);
    return c.json({});
  });

  // -- graphics -------------------------------------------------------------

  r.on("POST", ["/projects/:id/graphics", "/projects/:id/graphics/preview"], async (c) => {
    const id = c.req.param("id");
    const attempt = requestAttempt(c.req.raw);
    const project = resolveBranchProject(ctx, id, branchForAttempt(ctx, id, attempt));
    const check = () => requireProjectLocalPauseTarget(ctx, attempt, project.id);
    check();
    let options: GraphicRenderRequest | undefined;
    let html: string | undefined;
    const assets = new Map<string, Buffer>();
    // What is wrong with a part is said once every part is in: an answer sent while pictures are still arriving closes
    // the connection, and all the sender hears is that it closed.
    let refused: unknown;
    try {
      for await (const part of parseMultipartRequest(c.req.raw, { maxFileSize: 256 * 1024 * 1024, maxTotalSize: 320 * 1024 * 1024, maxParts: 80 })) {
        if (part.name === "options" && !part.isFile) {
          try { options = GraphicRenderRequest.parse(JSON.parse(await part.text())); }
          catch (error) { refused ??= badRequest("bad_options", `Invalid graphic options: ${(error as Error).message.slice(0, 400)}`); }
        } else if (part.name === "html") {
          html = await part.text();
        } else if (part.name === "asset" && part.isFile) {
          const bytes = Buffer.from(await part.bytes());
          try { assets.set(assetPath(part.filename || ""), bytes); } catch (error) { refused ??= error; }
        }
      }
    } catch (error) {
      multipartError(error, { tooLarge: () => new HttpError(413, "assets_too_large", "The graphic's files are too large together."),
        invalid: () => badRequest("bad_upload", "Incomplete or invalid upload.") });
    }
    if (refused) throw refused;
    if (!options) throw badRequest("missing_options", "multipart field `options` is required");
    const waitMs = parseGraphicWaitMs(c.req.query("wait"));
    const input = { options, html, assets, previewOnly: c.req.path.endsWith("/preview"), taskId: attempt?.taskId || undefined };
    if (waitMs !== undefined) {
      const outcome = await startGraphicRenderJob(ctx, project, input, c.var.user, check, waitMs, c.req.raw.signal, attempt);
      if (!outcome.done) return c.json(outcome.pending, 202);
      return c.json(outcome.result, outcome.result.media ? 201 : 200);
    }
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    const result = await ctx.track(renderProjectGraphic(ctx, project, input, c.var.user, check, signal), project.id);
    return c.json(result, result.media ? 201 : 200);
  });

  r.get("/projects/:id/graphics/jobs/:jobId", async (c) => {
    const id = c.req.param("id");
    const attempt = requestAttempt(c.req.raw);
    const project = resolveBranchProject(ctx, id, branchForAttempt(ctx, id, attempt));
    const waitMs = parseGraphicWaitMs(c.req.query("wait")) ?? 0;
    const outcome = await waitGraphicRenderJob(ctx, project.id, c.req.param("jobId"), waitMs, c.req.raw.signal);
    if (!outcome.done) return c.json(outcome.pending, 202);
    return c.json(outcome.result, outcome.result.media ? 201 : 200);
  });

  // -- pages from the web ----------------------------------------------------

  r.post("/projects/:id/web-search", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebSearchRequest);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    return c.json(await ctx.track(searchWeb(ctx, body, signal), project.id));
  });

  // A page on the web drawn in Scarlet's own Chrome, outside the agent's sandbox, where Chrome can't start or reach the
  // web. Only public web addresses: the browser is the engine's, so the engine's own address and the machine's network
  // stay out of reach, and so does every file.
  r.post("/projects/:id/web-captures", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebCaptureRequest);
    // 8K by default (the editor's choice, 2026-12-03): a 1080p desktop's layout drawn at 4×, so B-roll of a page stays
    // sharp however far the edit zooms into it. A whole page too long for that is drawn a little less sharp to fit.
    const width = body.width ?? DEFAULT_CAPTURE.width, height = body.height ?? DEFAULT_CAPTURE.height;
    // A larger window asked without a scale is drawn as sharp as one picture of it allows.
    const scale = body.scale ?? Math.max(1, Math.floor(4 * Math.min(DEFAULT_CAPTURE.scale,
      Math.sqrt(MAX_PAGE_CAPTURE_PIXELS / (width * height)), MAX_PAGE_CAPTURE_HEIGHT / height)) / 4);
    if (width * height * scale * scale > MAX_PAGE_CAPTURE_PIXELS || height * scale > MAX_PAGE_CAPTURE_HEIGHT) {
      throw badRequest("capture_too_large", `A ${width} × ${height} window at scale ${scale} is too large for one picture: use a smaller window or scale.`);
    }
    const url = await publicWebAddress(body.url);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    const shot = await ctx.track(capturePage({ url, width, height, scale, locate: body.locate, fitScale: body.scale === undefined, fullPage: body.fullPage,
      ...(body.colorScheme && { colorScheme: body.colorScheme }),
      publicOnly: true, chromePath: findChrome(undefined, ctx.options.env ?? process.env), signal }), project.id).catch((error: Error) => {
      if (error.name === "AbortError") throw error;
      throw new HttpError(502, "capture_failed", error.message);
    });
    // A redirect to the machine's own network leaves nothing behind.
    await publicWebAddress(shot.url);
    return c.json({ ...shot, png: shot.png.toString("base64") });
  });

  // -- images from the web ----------------------------------------------------

  // Search Wikipedia and Wikimedia Commons for public photos, portraits, logos, and diagrams, or download a verified
  // public image file through Scarlet's public-web fetcher outside the agent's sandbox.
  r.post("/projects/:id/web-images/search", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebImageSearchRequest);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    return c.json(await ctx.track(searchWebImages(ctx, body, signal), project.id));
  });

  r.post("/projects/:id/web-images/download", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebImageDownloadRequest);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    return c.json(await ctx.track(downloadWebImage(ctx, body.url, signal), project.id));
  });

  // -- sounds from the web ----------------------------------------------------

  // A public sound file, or the sound files and licenses a public page links to.
  r.post("/projects/:id/web-sounds", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebSoundRequest);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    return c.json(await ctx.track(fetchWebSound(ctx, body.url, signal), project.id));
  });

  // -- videos from the web ----------------------------------------------------

  r.post("/projects/:id/web-videos/search", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebVideoSearchRequest);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    return c.json(await ctx.track(searchWebVideos(ctx, body, signal), project.id));
  });

  // A video on the web, read and downloaded by the engine as a page is captured: what it is and what is said in it,
  // or, with `from` and `to`, that part as a file the caller then fetches once.
  r.post("/projects/:id/web-videos", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, WebVideoRequest);
    const signal = AbortSignal.any([ctx.projectSignal(project.id), c.req.raw.signal]);
    if (body.from === undefined && body.to === undefined) {
      const video = await ctx.track(aboutWebVideo(ctx, body.url, signal), project.id);
      const captions = await ctx.track(webVideoCaptions(ctx, body.url, body.captionsFrom ?? 0, signal), project.id);
      return c.json({ video, ...(captions && { captions }) });
    }
    if (body.from === undefined || body.to === undefined) throw badRequest("bad_range", "Give both `from` and `to`, in seconds of the video.");
    const saved = await ctx.track(saveWebVideoPart(ctx, project.id, body.url, { from: body.from, to: body.to, height: body.height ?? 1080 }, signal), project.id);
    return c.json({ video: saved.about, part: saved.part }, 201);
  });

  r.get("/projects/:id/web-videos/:partId", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const data = await readWebVideoPart(project.id, c.req.param("partId"));
    return new Response(new Uint8Array(data), { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
  });

  r.get("/projects/:id/graphics/:mediaId", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(await graphicSource(ctx, project.id, c.req.param("mediaId")));
  });

  return r;
}
