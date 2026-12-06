/**
 * Direct publish to YouTube Data API v3:
 * 1. Renders the final delivery MP4 via Scarlet's RenderQueue (automatically reusing any
 *    existing completed delivery render for the exact same timeline head and settings!).
 * 2. Uploads via YouTube Data API v3 Resumable Upload (`uploadType=resumable`) in chunks
 *    streamed directly from disk, reporting live progress and supporting cancellation & retry.
 * 3. Maps quota, expired/revoked auth, missing channel, and offline errors into plain English.
 */
import { open, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  fullRenderContext,
  type Render,
  type User,
  type WsEvent,
  type YouTubePublishRequest,
  type YouTubeUploadJob,
} from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import { engineIsAlive, type Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { clip, humanDuration, logId } from "../logText.js";
import { recordYouTubeUploadFinished } from "../telemetry/events.js";
import { actorFor, logActivity } from "./activity.js";
import { getYouTubeStatus, getYouTubeUploadToken, markYouTubeNeedsReconnect } from "./youtubeAuth.js";

const DEFAULT_UPLOAD_BASE = "https://www.googleapis.com";
// Google resumable uploads require chunk sizes to be a multiple of 256 KiB (except the final chunk).
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const PROGRESS_THROTTLE_MS = 200;
const MAX_CHUNK_RETRIES = 3;
const MAX_UPLOAD_RECORDS = 40;
// How long a stopped upload waits for YouTube to say whether its last chunk made the video.
const FINAL_CHECK_MS = 5000;

interface StoredYouTubeUpload {
  job: YouTubeUploadJob;
  req: YouTubePublishRequest;
  user: User;
  channelId?: string;
  renderOwner: string;
  sessionUri?: string;
  finalSent?: boolean;
}

interface ActiveUpload extends StoredYouTubeUpload {
  controller: AbortController;
  explicitCancel?: boolean;
  pausedForShutdown?: boolean;
}

interface UploadStore {
  byId: Map<string, ActiveUpload>;
  shutdownBound?: boolean;
}

const stores = new WeakMap<Ctx, UploadStore>();

function uploadStore(ctx: Ctx): UploadStore {
  let store = stores.get(ctx);
  if (!store) {
    store = { byId: new Map() };
    stores.set(ctx, store);
  }
  if (!store.shutdownBound) {
    store.shutdownBound = true;
    ctx.shutdown.addEventListener("abort", () => {
      for (const entry of store!.byId.values()) {
        if (isUploadActive(entry.job.phase)) entry.controller.abort();
      }
    }, { once: true });
  }
  return store;
}

function toStored(entry: StoredYouTubeUpload): StoredYouTubeUpload {
  return {
    job: entry.job,
    req: entry.req,
    user: entry.user,
    ...(entry.channelId !== undefined ? { channelId: entry.channelId } : {}),
    renderOwner: entry.renderOwner,
    ...(entry.sessionUri ? { sessionUri: entry.sessionUri } : {}),
    ...(entry.finalSent ? { finalSent: true } : {}),
  };
}

function parseStored(raw: string): StoredYouTubeUpload | null {
  try {
    return JSON.parse(raw) as StoredYouTubeUpload;
  } catch {
    return null;
  }
}

function persistUpload(ctx: Ctx, entry: StoredYouTubeUpload, workerPid: number | null): void {
  const payload = JSON.stringify(toStored(entry));
  ctx.db.prepare(
    `INSERT OR REPLACE INTO youtube_uploads (id, project_id, state, worker_pid, json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(entry.job.id, entry.job.projectId, entry.job.phase, workerPid, payload, entry.job.createdAt);
  pruneUploadRecords(ctx);
}

function pruneUploadRecords(ctx: Ctx): void {
  const { total } = ctx.db.prepare("SELECT count(*) AS total FROM youtube_uploads").get() as { total: number };
  const excess = total - MAX_UPLOAD_RECORDS;
  if (excess <= 0) return;
  const old = ctx.db.prepare(
    `SELECT id FROM youtube_uploads
     WHERE state NOT IN ('queued', 'rendering', 'uploading')
     ORDER BY created_at ASC, rowid ASC
     LIMIT ?`,
  ).all(excess) as Array<{ id: string }>;
  if (!old.length) return;
  const del = ctx.db.prepare("DELETE FROM youtube_uploads WHERE id = ?");
  const store = stores.get(ctx);
  for (const { id } of old) {
    del.run(id);
    store?.byId.delete(id);
  }
}

function readStoredUpload(ctx: Ctx, uploadId: string): StoredYouTubeUpload | null {
  const row = ctx.db.prepare("SELECT json FROM youtube_uploads WHERE id = ?").get(uploadId) as { json: string } | undefined;
  return row ? parseStored(row.json) : null;
}

export function isUploadActive(phase: YouTubeUploadJob["phase"]): boolean {
  return phase === "queued" || phase === "rendering" || phase === "uploading";
}

export function activeProjectUpload(ctx: Ctx, projectId: string): Readonly<YouTubeUploadJob> | undefined {
  for (const { job } of stores.get(ctx)?.byId.values() ?? []) {
    if (job.projectId === projectId && isUploadActive(job.phase)) return job;
  }
  const row = ctx.db.prepare(
    `SELECT json FROM youtube_uploads
     WHERE project_id = ? AND state IN ('queued', 'rendering', 'uploading')
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(projectId) as { json: string } | undefined;
  return row ? parseStored(row.json)?.job : undefined;
}

function fetchImpl(ctx: Ctx): typeof fetch {
  return ctx.options.youtube?.fetch ?? globalThis.fetch;
}

function emitUpload(ctx: Ctx, job: YouTubeUploadJob): void {
  ctx.bus.publish({ type: "youtube.upload.updated", projectId: job.projectId, upload: { ...job } });
}

interface ParsedGoogleError {
  reason?: string;
  message?: string;
}

async function parseGoogleError(res: Response): Promise<ParsedGoogleError> {
  try {
    const json = (await res.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string; message?: string }> };
    };
    const first = json?.error?.errors?.[0];
    return {
      reason: first?.reason,
      message: first?.message ?? json?.error?.message,
    };
  } catch {
    return {};
  }
}

export function mapYouTubeApiError(status: number, parsed: ParsedGoogleError): { code: string; message: string } {
  const reason = (parsed.reason ?? "").toLowerCase();
  const msg = (parsed.message ?? "").toLowerCase();

  if (status === 401 || reason === "autherror" || reason === "unauthorized" || reason === "invalidcredentials") {
    return {
      code: "youtube_reconnect_required",
      message: "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.",
    };
  }
  if (
    reason === "quotaexceeded"
    || reason === "dailylimitexceeded"
    || reason === "uploadlimitexceeded"
    || msg.includes("quota")
    || msg.includes("upload limit")
  ) {
    return {
      code: "youtube_quota_exceeded",
      message: "YouTube’s daily upload limit was reached. Try again tomorrow or upload directly in YouTube Studio.",
    };
  }
  if (reason === "youtubesignuprequired" || reason === "channelnotfound" || msg.includes("youtube account")) {
    return {
      code: "youtube_no_channel",
      message: "This Google account doesn’t have a YouTube channel yet. Create a channel on YouTube, then try again.",
    };
  }
  if (status === 403) {
    return {
      code: "youtube_forbidden",
      message: "YouTube didn’t allow this upload. Check your channel permissions or reconnect in Settings.",
    };
  }
  if (status === 400 && (msg.includes("title") || reason.includes("title"))) {
    return {
      code: "youtube_invalid_metadata",
      message: "YouTube rejected the video title. Check for unsupported characters or length limits and try again.",
    };
  }
  if (status === 413) {
    return {
      code: "youtube_file_too_large",
      message: "This video exceeds YouTube’s upload size limit for this account.",
    };
  }
  if (status >= 500) {
    return {
      code: "youtube_server_error",
      message: "YouTube had a temporary error while receiving the video. Try again in a moment.",
    };
  }
  return {
    code: "youtube_upload_failed",
    message: "YouTube couldn’t complete the upload. Try again.",
  };
}

function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException & { cause?: { code?: string } }).code
    ?? (err as { cause?: { code?: string } }).cause?.code
    ?? "";
  if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH"].includes(code)) {
    return true;
  }
  return /fetch failed|network|socket|getaddrinfo|offline/i.test(err.message);
}

/** Parse Google's `Range: bytes=0-1048575` header returned on 308 Resume Incomplete responses. */
function parseCommittedOffset(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!match) return null;
  const lastByte = Number(match[1]);
  return Number.isSafeInteger(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

export function getYouTubeUpload(ctx: Ctx, uploadId: string): YouTubeUploadJob | null {
  const entry = uploadStore(ctx).byId.get(uploadId);
  if (entry) return { ...entry.job };
  const stored = readStoredUpload(ctx, uploadId);
  return stored ? { ...stored.job } : null;
}

export function listProjectYouTubeUploads(ctx: Ctx, projectId: string): YouTubeUploadJob[] {
  const byId = new Map<string, YouTubeUploadJob>();
  const rows = ctx.db.prepare(
    `SELECT json FROM youtube_uploads WHERE project_id = ? ORDER BY created_at DESC, rowid DESC`,
  ).all(projectId) as Array<{ json: string }>;
  for (const row of rows) {
    const stored = parseStored(row.json);
    if (stored) byId.set(stored.job.id, { ...stored.job });
  }
  for (const entry of uploadStore(ctx).byId.values()) {
    if (entry.job.projectId === projectId) byId.set(entry.job.id, { ...entry.job });
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function cancelYouTubeUpload(ctx: Ctx, uploadId: string): YouTubeUploadJob {
  const store = uploadStore(ctx);
  const entry = store.byId.get(uploadId);
  if (!entry) {
    const stored = readStoredUpload(ctx, uploadId);
    if (!stored) throw notFound(`YouTube upload ${uploadId}`);
    if (!isUploadActive(stored.job.phase)) return { ...stored.job };
    const wasRendering = stored.job.phase === "rendering";
    if (stored.job.renderId && stored.renderOwner) {
      ctx.renders.release(stored.job.renderId, stored.renderOwner);
    }
    stored.job = { ...stored.job, phase: "cancelled", finishedAt: now() };
    persistUpload(ctx, stored, null);
    if (wasRendering && ctx.repos.projects.header(stored.job.projectId)?.mediaPaused) {
      ctx.renders.stopProject(stored.job.projectId, true);
    }
    emitUpload(ctx, stored.job);
    ctx.log(`[youtube] upload cancelled id=${uploadId}`);
    return { ...stored.job };
  }
  if (!isUploadActive(entry.job.phase)) return { ...entry.job };

  const wasRendering = entry.job.phase === "rendering";
  entry.explicitCancel = true;
  entry.controller.abort();
  if (entry.job.renderId && entry.renderOwner) {
    ctx.renders.release(entry.job.renderId, entry.renderOwner);
  }
  entry.job = {
    ...entry.job,
    phase: "cancelled",
    finishedAt: now(),
  };
  persistUpload(ctx, entry, null);
  if (wasRendering && ctx.repos.projects.header(entry.job.projectId)?.mediaPaused) {
    ctx.renders.stopProject(entry.job.projectId, true);
  }
  emitUpload(ctx, entry.job);
  ctx.log(`[youtube] upload cancelled id=${uploadId}`);
  return { ...entry.job };
}

function requestUploadRender(
  ctx: Ctx,
  projectId: string,
  version: string,
  req: YouTubePublishRequest,
  uploadId: string,
): Render {
  const customExport = !!req.height || !!req.bestQuality;
  const exportOptions = customExport
    ? { ...(req.height ? { height: req.height } : {}), ...(req.bestQuality ? { bestQuality: true } : {}) }
    : undefined;
  return ctx.renders.request(
    {
      projectId,
      version,
      kind: customExport ? "export" : "full",
      range: null,
      quality: req.bestQuality ? "delivery" : req.quality,
      exportOptions,
    },
    uploadId,
    { youtubeUploadId: uploadId },
  );
}

function launchUploadPipeline(ctx: Ctx, entry: ActiveUpload, render: Render): void {
  const signal = AbortSignal.any([entry.controller.signal, ctx.projectSignal(entry.job.projectId), ctx.shutdown]);
  const pipeline = runPublishPipeline(ctx, entry.user, entry, render, entry.req, signal).finally(() => {
    if (!entry.pausedForShutdown && entry.job.renderId) {
      ctx.renders.release(entry.job.renderId, entry.renderOwner);
    }
  });
  void ctx.track(pipeline, entry.job.projectId);
}

export function startYouTubePublish(
  ctx: Ctx,
  user: User,
  projectId: string,
  req: YouTubePublishRequest,
  authStatus = getYouTubeStatus(ctx),
): YouTubeUploadJob {
  const project = ctx.repos.projects.get(projectId);
  if (!project) throw notFound(`project ${projectId}`);
  const version = req.version && req.version !== "head" ? req.version : project.head;
  if (!version || !ctx.repos.versions.exists(projectId, version)) {
    throw badRequest("no_timeline", "There’s no edited video to publish yet.");
  }

  if (authStatus.state !== "connected" || authStatus.needsReconnect) {
    throw new HttpError(
      401,
      authStatus.needsReconnect ? "youtube_reconnect_required" : "youtube_not_connected",
      authStatus.needsReconnect
        ? "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings."
        : "Connect your YouTube account in Settings before uploading.",
    );
  }

  if (req.expectedChannelId !== undefined && req.expectedChannelId !== authStatus.channel?.id) {
    throw new HttpError(409, "youtube_channel_changed", "Your YouTube sign-in changed. Check the channel and start the upload again.");
  }

  // Prevent overlapping active uploads on the same project.
  const store = uploadStore(ctx);
  if (activeProjectUpload(ctx, projectId)) {
    throw new HttpError(409, "youtube_upload_in_progress", "A YouTube upload is already running for this project.");
  }

  const uploadId = newId("ytup");
  const render = requestUploadRender(ctx, projectId, version, req, uploadId);
  const reusedRender = render.state === "done";
  const context = fullRenderContext({ ...project, head: version });
  const job: YouTubeUploadJob = {
    id: uploadId,
    projectId,
    version,
    context,
    renderId: render.id,
    reusedRender,
    phase: reusedRender ? "uploading" : "rendering",
    progress: reusedRender ? 0 : render.progress,
    ...(reusedRender ? {} : render.remainingSeconds !== undefined ? { remainingSeconds: render.remainingSeconds } : {}),
    title: req.title,
    visibility: req.visibility,
    createdAt: now(),
  };

  const entry: ActiveUpload = {
    job,
    req,
    user,
    channelId: authStatus.channel?.id,
    controller: new AbortController(),
    renderOwner: uploadId,
  };
  store.byId.set(job.id, entry);
  persistUpload(ctx, entry, process.pid);

  emitUpload(ctx, entry.job);
  ctx.log(`[youtube] upload started id=${job.id} project=${logId(projectId)} render=${logId(render.id)} visibility=${req.visibility}${reusedRender ? " reusedRender=true" : ""}`);
  launchUploadPipeline(ctx, entry, render);
  return { ...entry.job };
}

/**
 * Resume persisted YouTube uploads interrupted by a quit, restart, or crash.
 * Runs after `ctx.renders.recover(inherited)` so durable YouTube renders are already back in the queue.
 */
export function recoverYouTubeUploads(ctx: Ctx, inherited = false): void {
  if (ctx.shutdown.aborted) return;
  const store = uploadStore(ctx);
  const rows = ctx.db.prepare(
    `SELECT id, project_id, worker_pid, json FROM youtube_uploads
     WHERE state IN ('queued', 'rendering', 'uploading')
     ORDER BY created_at ASC, rowid ASC`,
  ).all() as Array<{ id: string; project_id: string; worker_pid: number | null; json: string }>;

  for (const row of rows) {
    const existing = store.byId.get(row.id);
    if (existing && isUploadActive(existing.job.phase)) continue;
    const workerAlive = row.worker_pid !== null
      && !(inherited && row.worker_pid === process.pid)
      && engineIsAlive(ctx, row.worker_pid);
    if (workerAlive) continue;

    const claimed = ctx.db.transaction(() => {
      const current = ctx.db.prepare(
        `SELECT state, worker_pid, json FROM youtube_uploads WHERE id = ?`,
      ).get(row.id) as { state: string; worker_pid: number | null; json: string } | undefined;
      if (!current || !isUploadActive(current.state as YouTubeUploadJob["phase"])) return null;
      const alive = current.worker_pid !== null
        && !(inherited && current.worker_pid === process.pid)
        && engineIsAlive(ctx, current.worker_pid);
      if (alive) return null;
      const parsed = parseStored(current.json);
      if (!parsed) {
        ctx.db.prepare("DELETE FROM youtube_uploads WHERE id = ?").run(row.id);
        return null;
      }
      const project = ctx.repos.projects.header(parsed.job.projectId);
      if (!project) {
        parsed.job = { ...parsed.job, phase: "cancelled", finishedAt: now() };
        persistUpload(ctx, parsed, null);
        return { parsed, deleted: true as const };
      }
      ctx.db.prepare("UPDATE youtube_uploads SET worker_pid = ? WHERE id = ?").run(process.pid, row.id);
      return { parsed, deleted: false as const };
    }, "immediate")();

    if (!claimed) continue;
    if (claimed.deleted) {
      if (claimed.parsed.job.renderId && claimed.parsed.renderOwner) {
        ctx.renders.release(claimed.parsed.job.renderId, claimed.parsed.renderOwner);
      }
      emitUpload(ctx, claimed.parsed.job);
      ctx.log(`[youtube] upload cancelled on recovery id=${row.id} reason=project_unavailable`);
      continue;
    }

    const stored = claimed.parsed;
    let render: Render | null = stored.job.renderId ? ctx.repos.renders.get(stored.job.renderId) : null;
    if (render?.state === "done") {
      const file = render.path ? join(ctx.paths.renders(stored.job.projectId), render.path) : "";
      if (!file || !existsSync(file)) render = null;
    } else if (render && (render.state === "cancelled" || render.state === "failed")) {
      render = null;
    }

    if (!render) {
      try {
        render = requestUploadRender(ctx, stored.job.projectId, stored.job.version, stored.req, stored.job.id);
        stored.job = {
          ...stored.job,
          renderId: render.id,
          reusedRender: render.state === "done" ? true : stored.job.reusedRender,
          phase: render.state === "done" ? "uploading" : "rendering",
          progress: render.state === "done" ? (stored.sessionUri ? stored.job.progress : 0) : render.progress,
        };
      } catch (err) {
        const message = err instanceof HttpError ? err.message : "Couldn’t resume rendering for YouTube.";
        const code = err instanceof HttpError ? err.code : "render_failed";
        stored.job = { ...stored.job, phase: "failed", error: message, errorCode: code, finishedAt: now() };
        persistUpload(ctx, stored, null);
        emitUpload(ctx, stored.job);
        ctx.log(`[youtube] upload recovery failed id=${stored.job.id} code=${code}`);
        continue;
      }
    }

    const entry: ActiveUpload = {
      ...stored,
      renderOwner: stored.renderOwner || stored.job.id,
      controller: new AbortController(),
    };
    store.byId.set(entry.job.id, entry);
    persistUpload(ctx, entry, process.pid);
    emitUpload(ctx, entry.job);
    ctx.log(`[youtube] resuming interrupted upload id=${entry.job.id} project=${logId(entry.job.projectId)} phase=${entry.job.phase}${entry.sessionUri ? " resumableSession=true" : ""}`);
    launchUploadPipeline(ctx, entry, render);
  }
}

async function waitForRenderReady(
  ctx: Ctx,
  render: Render,
  onProgress: (progress: number, remainingSeconds?: number) => void,
  signal: AbortSignal,
): Promise<Render> {
  if (render.state === "done") return render;
  if (render.state === "failed" || render.state === "cancelled") {
    throw new HttpError(500, "render_failed", render.error || "Rendering the video stopped before uploading.");
  }

  return new Promise<Render>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      ctx.bus.off("ws", onWs);
      ctx.bus.off("render.finished", onFinished);
      signal.removeEventListener("abort", onAbort);
      clearInterval(poll);
      fn();
    };
    const check = (current: Render | null | undefined) => {
      if (!current) return;
      if (current.state === "running") onProgress(current.progress, current.remainingSeconds);
      if (current.state === "done") finish(() => resolve(current));
      else if (current.state === "failed" || current.state === "cancelled") {
        finish(() => reject(new HttpError(500, "render_failed", current.error || "Rendering the video stopped before uploading.")));
      }
    };
    const onWs = (ev: WsEvent) => {
      if (ev.type === "render.updated" && ev.render.id === render.id) check(ev.render);
    };
    const onFinished = (ev: { renderId: string }) => {
      if (ev.renderId === render.id) check(ctx.repos.renders.get(render.id));
    };
    const onAbort = () => finish(() => reject(new DOMException("Upload cancelled", "AbortError")));

    ctx.bus.on("ws", onWs);
    ctx.bus.on("render.finished", onFinished);
    signal.addEventListener("abort", onAbort, { once: true });
    // Safety check in case render finished between request() and listener registration.
    const poll = setInterval(() => check(ctx.repos.renders.get(render.id)), 500);
    poll.unref();
    check(ctx.repos.renders.get(render.id));
  });
}

async function runPublishPipeline(
  ctx: Ctx,
  user: User,
  entry: ActiveUpload,
  initialRender: Render,
  req: YouTubePublishRequest,
  signal: AbortSignal,
): Promise<void> {
  const update = (patch: Partial<YouTubeUploadJob>) => {
    // A video YouTube has made is on the channel, however the upload was stopped: it ends done, with its link.
    if (entry.job.phase === "done" || (entry.job.phase === "cancelled" && patch.phase !== "done")) return;
    entry.job = { ...entry.job, ...patch };
    persistUpload(ctx, entry, isUploadActive(entry.job.phase) ? process.pid : null);
    emitUpload(ctx, entry.job);
  };

  const started = Date.now();
  let retries = 0;
  try {
    let lastProgressAt = 0;
    const render = await waitForRenderReady(ctx, initialRender, (progress, remainingSeconds) => {
      if (progress === entry.job.progress && remainingSeconds === entry.job.remainingSeconds) return;
      const t = Date.now();
      const cleared = entry.job.remainingSeconds !== undefined && remainingSeconds === undefined;
      if (!cleared && t - lastProgressAt < PROGRESS_THROTTLE_MS && progress < 1) return;
      lastProgressAt = t;
      update({ phase: "rendering", progress, remainingSeconds });
    }, signal);
    signal.throwIfAborted();

    if (!render.path) throw new HttpError(500, "render_missing", "The exported video file could not be found.");
    const videoFile = join(ctx.paths.renders(entry.job.projectId), render.path);
    const info = await stat(videoFile);
    if (!info.isFile() || info.size <= 0) {
      throw new HttpError(500, "render_empty", "The rendered video file was empty.");
    }

    if (!entry.job.reusedRender) ctx.log(`[youtube] upload id=${entry.job.id} render ready after ${humanDuration(Date.now() - started)}`);
    const uploadStarted = Date.now();
    const resumedBytes = entry.sessionUri ? Math.min(entry.job.bytesUploaded ?? 0, info.size) : 0;
    update({
      phase: "uploading",
      progress: info.size > 0 ? Math.min(1, resumedBytes / info.size) : 0,
      remainingSeconds: undefined,
      bytesUploaded: resumedBytes,
      bytesTotal: info.size,
    });

    // Marked done the moment YouTube names the video, before anything else can stop the upload.
    const finish = (videoId: string) => {
      const studioUrl = `https://studio.youtube.com/video/${encodeURIComponent(videoId)}/edit`;
      const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      update({
        phase: "done",
        progress: 1,
        bytesUploaded: info.size,
        bytesTotal: info.size,
        videoId,
        studioUrl,
        watchUrl,
        finishedAt: now(),
      });
      ctx.log(`[youtube] upload complete id=${entry.job.id} visibility=${req.visibility}${entry.job.reusedRender ? " reusedRender=true" : ""} size_mb=${Math.round(info.size / 1024 / 1024)} upload=${humanDuration(Date.now() - uploadStarted)} total=${humanDuration(Date.now() - started)}${retries ? ` retries=${retries}` : ""}`);
      recordYouTubeUploadFinished(ctx, { state: "done", visibility: req.visibility, reusedRender: !!entry.job.reusedRender });
      logActivity(ctx, {
        projectId: entry.job.projectId,
        actor: actorFor(user),
        type: "youtube.published",
        summary: `Uploaded to YouTube (${req.visibility})`,
        data: {
          version: entry.job.version,
          videoId,
          visibility: req.visibility,
          studioUrl,
          ...(entry.job.reusedRender && { reusedRender: true }),
        },
      });
    };

    await uploadVideoResumable(ctx, {
      channelId: entry.channelId,
      filePath: videoFile,
      fileSize: info.size,
      title: req.title,
      description: req.description,
      visibility: req.visibility,
      sessionUri: entry.sessionUri,
      finalSent: entry.finalSent,
      signal,
      onSessionUri: uri => {
        entry.sessionUri = uri;
        if (!uri) entry.finalSent = false;
        persistUpload(ctx, entry, process.pid);
      },
      onFinalSent: () => {
        if (entry.finalSent) return;
        entry.finalSent = true;
        persistUpload(ctx, entry, process.pid);
      },
      onVideo: finish,
      onRetry: () => { retries++; },
      onProgress: (uploaded, total) => {
        const t = Date.now();
        if (t - lastProgressAt < PROGRESS_THROTTLE_MS && uploaded < total) return;
        lastProgressAt = t;
        update({
          phase: "uploading",
          bytesUploaded: uploaded,
          bytesTotal: total,
          progress: total > 0 ? Math.min(1, uploaded / total) : 1,
        });
      },
    });
  } catch (err) {
    if (entry.job.phase === "done") return;
    const projectExists = (() => {
      try { return Boolean(ctx.repos.projects.header(entry.job.projectId)); } catch { return true; }
    })();
    const pausedForShutdown = ctx.shutdown.aborted
      && !entry.explicitCancel
      && entry.job.phase !== "cancelled"
      && projectExists;
    if (pausedForShutdown) {
      entry.pausedForShutdown = true;
      persistUpload(ctx, entry, null);
      ctx.log(`[youtube] upload paused for restart id=${entry.job.id} phase=${entry.job.phase} after ${humanDuration(Date.now() - started)}`);
      return;
    }
    if (signal.aborted || entry.job.phase === "cancelled" || (err instanceof Error && err.name === "AbortError")) {
      if (entry.job.phase !== "cancelled") {
        // The editor's own cancel logs itself; this is the project closing or an abort.
        ctx.log(`[youtube] upload stopped id=${entry.job.id} reason=${ctx.projectSignal(entry.job.projectId).aborted ? "project_closed" : "aborted"} after ${humanDuration(Date.now() - started)}`);
        entry.job = { ...entry.job, phase: "cancelled", finishedAt: now() };
        persistUpload(ctx, entry, null);
        emitUpload(ctx, entry.job);
      }
      recordYouTubeUploadFinished(ctx, { state: "cancelled", visibility: req.visibility, reusedRender: !!entry.job.reusedRender });
      return;
    }
    let code = "youtube_upload_failed";
    let message = "Couldn’t upload to YouTube. Try again.";
    let detail = "";
    if (err instanceof HttpError) {
      code = err.code;
      message = err.message;
      detail = ` status=${err.status}`;
    } else if (isNetworkFailure(err)) {
      code = "youtube_offline";
      message = "Couldn’t reach YouTube. Check your internet connection and try again.";
    } else {
      detail = `: ${clip((err as Error)?.message ?? String(err))}`;
    }
    ctx.log(`[youtube] upload failed id=${entry.job.id} code=${code} phase=${entry.job.phase} after=${humanDuration(Date.now() - started)}${retries ? ` retries=${retries}` : ""}${detail}`);
    recordYouTubeUploadFinished(ctx, { state: "failed", visibility: req.visibility, reusedRender: !!entry.job.reusedRender, failureCode: code });
    update({
      phase: "failed",
      error: message,
      errorCode: code,
      finishedAt: now(),
    });
  }
}

async function uploadVideoResumable(
  ctx: Ctx,
  opts: {
    channelId?: string;
    filePath: string;
    fileSize: number;
    title: string;
    description: string;
    visibility: YouTubePublishRequest["visibility"];
    sessionUri?: string;
    finalSent?: boolean;
    signal: AbortSignal;
    onSessionUri?: (sessionUri: string | undefined) => void;
    onFinalSent?: () => void;
    onProgress: (uploaded: number, total: number) => void;
    /** YouTube has made the video. Called before the file closes, so nothing in between can stop the upload. */
    onVideo: (videoId: string) => void;
    /** A chunk that is sent again after a dropped connection or a server error. */
    onRetry?: () => void;
  },
): Promise<{ videoId: string }> {
  const made = (videoId: string) => {
    opts.onProgress(opts.fileSize, opts.fileSize);
    opts.onVideo(videoId);
    return { videoId };
  };
  const uploadBase = (ctx.options.youtube?.uploadBaseUrl ?? DEFAULT_UPLOAD_BASE).replace(/\/+$/, "");
  const initUrl = `${uploadBase}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`;
  const metadata = JSON.stringify({
    snippet: {
      title: opts.title,
      description: opts.description,
      categoryId: "22",
    },
    status: {
      privacyStatus: opts.visibility,
      selfDeclaredMadeForKids: false,
    },
  });

  // Always verify the connected account and channel before sending or resuming bytes.
  let accessToken = await getYouTubeUploadToken(ctx, opts.channelId);
  let sessionUri = opts.sessionUri;
  let offset = 0;

  if (sessionUri) {
    let probed: SessionProbe | null = null;
    for (let retry = 0; retry <= MAX_CHUNK_RETRIES; retry++) {
      opts.signal.throwIfAborted();
      probed = await probeUploadSession(ctx, sessionUri, opts.fileSize, opts.signal);
      if (probed.kind !== "unreachable" || retry === MAX_CHUNK_RETRIES) break;
      opts.onRetry?.();
      await sleepWithSignal(400 * (retry + 1), opts.signal);
    }
    if (probed?.kind === "done") return made(probed.videoId);
    if (probed?.kind === "offset") {
      offset = Math.min(probed.bytes, opts.fileSize);
      opts.onProgress(offset, opts.fileSize);
    } else if (probed?.kind === "expired") {
      if (opts.finalSent) {
        throw new HttpError(
          410,
          "youtube_session_expired",
          "Your previous YouTube upload session expired before Scarlet could confirm whether the video finished. Check YouTube Studio before uploading again.",
        );
      }
      ctx.log("[youtube] saved upload session expired: starting a fresh upload session");
      sessionUri = undefined;
      opts.onSessionUri?.(undefined);
    } else {
      throw new HttpError(503, "youtube_offline", "Couldn’t reach YouTube to resume the upload. Check your internet connection and try again.");
    }
  }

  // 1. Initiate resumable session when starting fresh or after an unfinalized session expired.
  if (!sessionUri) {
    let initRes: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        initRes = await fetchImpl(ctx)(initUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Length": String(opts.fileSize),
            "X-Upload-Content-Type": "video/mp4",
          },
          body: metadata,
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal.aborted) throw err;
        throw new HttpError(503, "youtube_offline", "Couldn’t reach YouTube. Check your internet connection and try again.");
      }
      if (initRes.status === 401 && attempt === 0) {
        ctx.log("[youtube] upload session refused the access token: refreshing it once");
        accessToken = await getYouTubeUploadToken(ctx, opts.channelId, true);
        continue;
      }
      break;
    }

    if (!initRes || !initRes.ok) {
      const status = initRes?.status ?? 502;
      const parsed = initRes ? await parseGoogleError(initRes) : {};
      if (status === 401) markYouTubeNeedsReconnect(ctx, accessToken);
      const mapped = mapYouTubeApiError(status, parsed);
      throw new HttpError(status >= 400 && status < 600 ? status : 502, mapped.code, mapped.message);
    }

    const location = initRes.headers.get("location");
    if (!location) {
      throw new HttpError(502, "youtube_missing_session", "YouTube didn’t return an upload session address. Try again.");
    }
    sessionUri = location;
    opts.onSessionUri?.(sessionUri);
  }

  // 2. Stream file in resumable chunks.
  const chunkBytes = Math.max(256 * 1024, ctx.options.youtube?.uploadChunkBytes ?? DEFAULT_CHUNK_BYTES);
  const fh = await open(opts.filePath, "r");
  const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, opts.fileSize));
  // A server that repeatedly drops the same bytes must not keep an upload running forever.
  let furthest = offset;
  let stalls = 0;
  const resumeAt = (reported: number) => {
    const committed = Math.min(reported, opts.fileSize);
    if (committed > furthest) {
      furthest = committed;
      stalls = 0;
    } else if (committed <= offset && ++stalls > MAX_CHUNK_RETRIES) {
      throw new HttpError(502, "youtube_upload_failed", "YouTube couldn’t complete the upload. Try again.");
    }
    offset = committed;
    opts.onProgress(offset, opts.fileSize);
  };
  // The last chunk has gone out, whole or in part: YouTube may make the video however the upload is stopped now.
  let finalSent = Boolean(opts.finalSent);

  try {
    while (offset < opts.fileSize) {
      opts.signal.throwIfAborted();
      const remaining = opts.fileSize - offset;
      const toRead = Math.min(buffer.length, remaining);
      const { bytesRead } = await fh.read(buffer, 0, toRead, offset);
      if (bytesRead <= 0) throw new HttpError(500, "render_truncated", "The exported video file ended unexpectedly.");
      const chunk = buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      let putRes: Response | undefined;
      for (let retry = 0; retry <= MAX_CHUNK_RETRIES; retry++) {
        opts.signal.throwIfAborted();
        if (endByte === opts.fileSize - 1) {
          finalSent = true;
          opts.onFinalSent?.();
        }
        try {
          putRes = await fetchImpl(ctx)(sessionUri, {
            method: "PUT",
            headers: {
              "Content-Length": String(bytesRead),
              "Content-Range": `bytes ${offset}-${endByte}/${opts.fileSize}`,
              "Content-Type": "video/mp4",
            },
            body: new Uint8Array(chunk),
            signal: opts.signal,
          });
        } catch (err) {
          if (opts.signal.aborted) throw err;
          putRes = undefined;
          if (retry === MAX_CHUNK_RETRIES) {
            throw new HttpError(503, "youtube_offline", "Connection to YouTube dropped during upload. Check your internet connection and try again.");
          }
        }
        if (putRes && (putRes.status < 500 || retry === MAX_CHUNK_RETRIES)) break;

        opts.onRetry?.();
        await sleepWithSignal(400 * (retry + 1), opts.signal);
        const resumed = await queryUploadOffset(ctx, sessionUri, opts.fileSize, opts.signal);
        if (resumed !== null && typeof resumed === "object") return made(resumed.videoId);
        if (resumed !== null && resumed !== offset) {
          resumeAt(resumed);
          putRes = undefined;
          break;
        }
      }

      // The session picked a different byte: read the next chunk from there.
      if (!putRes) continue;

      if (putRes.status === 308) {
        // No Range means YouTube holds none of the file yet.
        const committed = parseCommittedOffset(putRes.headers.get("range")) ?? 0;
        if (committed <= offset) opts.onRetry?.();
        resumeAt(committed);
        continue;
      }

      if (putRes.status === 200 || putRes.status === 201) {
        const json = (await putRes.json().catch(() => ({}))) as { id?: string };
        if (!json.id) {
          throw new HttpError(502, "youtube_missing_video_id", "YouTube finished the upload, but didn’t return a video ID.");
        }
        return made(json.id);
      }

      const parsed = await parseGoogleError(putRes);
      if (putRes.status === 401) markYouTubeNeedsReconnect(ctx, accessToken);
      const mapped = mapYouTubeApiError(putRes.status, parsed);
      throw new HttpError(putRes.status >= 400 && putRes.status < 600 ? putRes.status : 502, mapped.code, mapped.message);
    }
    throw new HttpError(502, "youtube_upload_incomplete", "The upload ended before YouTube confirmed the video.");
  } catch (err) {
    // A lost final reply can leave a video on the channel even after the last retry or a cancellation.
    // On Scarlet shutdown, leave the session intact for startup recovery to probe and finish.
    const uncertain = err instanceof HttpError && ["youtube_offline", "youtube_server_error", "youtube_missing_video_id", "youtube_upload_incomplete"].includes(err.code);
    if ((finalSent || offset === opts.fileSize) && ((opts.signal.aborted && !ctx.shutdown.aborted) || uncertain)) {
      const found = await queryUploadOffset(ctx, sessionUri, opts.fileSize, AbortSignal.timeout(FINAL_CHECK_MS));
      if (found && typeof found === "object") return made(found.videoId);
    }
    throw err;
  } finally {
    await fh.close();
  }
}

type SessionProbe =
  | { kind: "offset"; bytes: number }
  | { kind: "done"; videoId: string }
  | { kind: "expired" }
  | { kind: "unreachable" };

async function probeUploadSession(ctx: Ctx, sessionUri: string, totalSize: number, signal: AbortSignal): Promise<SessionProbe> {
  try {
    const res = await fetchImpl(ctx)(sessionUri, {
      method: "PUT",
      headers: {
        "Content-Length": "0",
        "Content-Range": `bytes */${totalSize}`,
      },
      signal,
    });
    if (res.status === 308) return { kind: "offset", bytes: parseCommittedOffset(res.headers.get("range")) ?? 0 };
    if (res.status === 200 || res.status === 201) {
      const json = (await res.json().catch(() => ({}))) as { id?: string } | null;
      if (json?.id) return { kind: "done", videoId: json.id };
    }
    if (res.status === 404 || res.status === 410) return { kind: "expired" };
  } catch {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  }
  return { kind: "unreachable" };
}

/**
 * Ask the session how far it got: the byte it holds up to, or the video itself when the upload already finished and
 * only the reply to its last chunk was lost. Sending that chunk again would fail an upload that is on the channel.
 */
async function queryUploadOffset(ctx: Ctx, sessionUri: string, totalSize: number, signal: AbortSignal): Promise<number | { videoId: string } | null> {
  try {
    const res = await fetchImpl(ctx)(sessionUri, {
      method: "PUT",
      headers: {
        "Content-Length": "0",
        "Content-Range": `bytes */${totalSize}`,
      },
      signal,
    });
    if (res.status === 308) return parseCommittedOffset(res.headers.get("range")) ?? 0;
    if (res.status === 200 || res.status === 201) {
      const json = (await res.json().catch(() => ({}))) as { id?: string } | null;
      if (json?.id) return { videoId: json.id };
    }
  } catch {
    // Ignore probe errors; main loop will retry or fail cleanly.
  }
  return null;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
