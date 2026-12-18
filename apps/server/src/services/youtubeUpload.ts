/** YouTube's resumable upload protocol. The caller owns the job, its saved session and the render. */
import type { BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import type { YouTubePublishRequest } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { getYouTubeUploadToken, markYouTubeNeedsReconnect } from "./youtubeAuth.js";
import { isTemporaryStatus, mapYouTubeApiError, parseGoogleError } from "./youtubeErrors.js";

const DEFAULT_UPLOAD_BASE = "https://www.googleapis.com";
// Google resumable uploads require chunk sizes to be a multiple of 256 KiB (except the final chunk).
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 3;
// How long an upload waits for YouTube to say whether its last chunk made the video.
const FINAL_CHECK_MS = 5000;

interface UploadOptions {
  channelId?: string;
  filePath?: string;
  fileStamp?: string;
  fileSize: number;
  title: string;
  description: string;
  visibility: YouTubePublishRequest["visibility"];
  sessionUri?: string;
  finalSent?: boolean;
  signal: AbortSignal;
  /** YouTube answered the channel check, which spends a little of the daily quota all uploads share. */
  onChannelChecked: () => void;
  onSessionUri: (sessionUri: string | undefined) => void;
  onFinalSent: () => void;
  onProgress: (uploaded: number, total: number) => void;
  /** YouTube has made the video. Called before the file closes, so nothing in between can stop the upload. */
  onVideo: (videoId: string) => void;
  /** A chunk that is sent again after a dropped connection or a server error. */
  onRetry: () => void;
}

function fetchImpl(ctx: Ctx): typeof fetch {
  return ctx.options.youtube?.fetch ?? globalThis.fetch;
}

async function uploadError(ctx: Ctx, res: Response, accessToken: string): Promise<HttpError> {
  const parsed = await parseGoogleError(res);
  if (res.status === 401) markYouTubeNeedsReconnect(ctx, accessToken);
  const { code, message } = mapYouTubeApiError(res.status, parsed);
  return new HttpError(res.status >= 400 && res.status < 600 ? res.status : 502, code, message);
}

async function startSession(ctx: Ctx, opts: UploadOptions, accessToken: string) {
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

  const initiate = async (token: string) => {
    try {
      return await fetchImpl(ctx)(initUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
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
  };

  let response = await initiate(accessToken);
  if (response.status === 401) {
    ctx.log("[youtube] upload session refused the access token: refreshing it once");
    accessToken = await getYouTubeUploadToken(ctx, opts.channelId, true);
    response = await initiate(accessToken);
  }
  if (!response.ok) throw await uploadError(ctx, response, accessToken);

  const sessionUri = response.headers.get("location");
  if (!sessionUri) {
    throw new HttpError(502, "youtube_missing_session", "YouTube didn’t return an upload session address. Try again.");
  }
  return { sessionUri, accessToken };
}

/** Parse Google's `Range: bytes=0-1048575` header returned on 308 Resume Incomplete responses. */
function parseCommittedOffset(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!match) return null;
  const lastByte = Number(match[1]);
  return Number.isSafeInteger(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

type SessionProbe =
  | { kind: "offset"; bytes: number }
  | { kind: "done"; videoId: string }
  | { kind: "expired" }
  | { kind: "refused"; res: Response }
  | { kind: "unreachable" }
  | { kind: "aborted" };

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
    } else {
      return res.status === 404 || res.status === 410 ? { kind: "expired" } : { kind: "refused", res };
    }
  } catch {
    if (signal.aborted) return { kind: "aborted" };
  }
  return { kind: "unreachable" };
}

// At startup a probe must settle whether the saved session can be reused. During an upload
// probes are best effort: a failed probe leaves the current retry or the original error intact.
async function checkSavedSession(ctx: Ctx, sessionUri: string, opts: UploadOptions, accessToken: string) {
  for (let retry = 0; ; retry++) {
    opts.signal.throwIfAborted();
    const result = await probeUploadSession(ctx, sessionUri, opts.fileSize, opts.signal);
    if (result.kind === "aborted") throw new DOMException("Aborted", "AbortError");
    if (result.kind !== "unreachable" && result.kind !== "refused") return result;
    if (retry === MAX_CHUNK_RETRIES) {
      if (result.kind === "refused") throw await uploadError(ctx, result.res, accessToken);
      throw new HttpError(503, "youtube_offline", "Couldn’t reach YouTube to resume the upload. Check your internet connection and try again.");
    }
    opts.onRetry();
    await sleepWithSignal(400 * (retry + 1), opts.signal);
  }
}

// It is saved with the upload and checked again after a restart. The drive's number isn't part of it: the system gives
// that out anew when the computer starts or the drive is connected again.
export function uploadFileStamp(info: BigIntStats): string {
  return [info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export async function uploadVideoResumable(ctx: Ctx, opts: UploadOptions): Promise<void> {
  const made = (videoId: string) => {
    opts.onProgress(opts.fileSize, opts.fileSize);
    opts.onVideo(videoId);
  };
  const expired = () => new HttpError(
    410,
    "youtube_session_expired",
    "Your previous YouTube upload session expired before Scarlet could confirm whether the video finished. Check YouTube Studio before uploading again.",
  );

  // The last chunk may have made the video. Ask before anything else: a used-up quota or a revoked sign-in ends the
  // upload at the channel check, and the editor would upload the video a second time. Asking takes no sign-in, and a
  // cancel doesn't cut it short, so a video that exists keeps its link.
  if (opts.sessionUri && opts.finalSent) {
    const found = await probeUploadSession(ctx, opts.sessionUri, opts.fileSize, AbortSignal.any([AbortSignal.timeout(FINAL_CHECK_MS), ctx.shutdown]));
    if (found.kind === "done") return made(found.videoId);
    if (found.kind === "expired") throw expired();
    opts.signal.throwIfAborted();
  }

  // Always verify the connected account and channel before sending or resuming bytes.
  let accessToken = await getYouTubeUploadToken(ctx, opts.channelId);
  if (opts.channelId) opts.onChannelChecked();
  let sessionUri = opts.sessionUri;
  let offset = 0;

  if (sessionUri) {
    const probed = await checkSavedSession(ctx, sessionUri, opts, accessToken);
    if (probed.kind === "done") return made(probed.videoId);
    if (probed.kind === "offset") {
      offset = Math.min(probed.bytes, opts.fileSize);
      opts.onProgress(offset, opts.fileSize);
    } else {
      if (opts.finalSent) throw expired();
      sessionUri = undefined;
    }
  }

  // Older uploads recorded only a length. Even a replacement of exactly that size could be
  // a different video. Recover a finished link above, but never send unverified bytes.
  if (!opts.fileStamp) throw new HttpError(409, "render_changed",
    "Scarlet can’t verify the video for this older upload. Start a new YouTube upload.");
  if (opts.sessionUri && !sessionUri) {
    ctx.log("[youtube] saved upload session expired: starting a fresh upload session");
    opts.onSessionUri(undefined);
  }
  const changed = () => new HttpError(409, "render_changed",
    "The exported video changed or is missing. Start a new YouTube upload.");
  if (!opts.filePath) throw changed();
  // An upload saved by an earlier version has the drive's number first.
  const savedStamp = opts.fileStamp.split(":").slice(-4).join(":");
  if (!sessionUri) {
    ({ sessionUri, accessToken } = await startSession(ctx, opts, accessToken));
    opts.onSessionUri(sessionUri);
  }

  const chunkBytes = Math.max(256 * 1024, ctx.options.youtube?.uploadChunkBytes ?? DEFAULT_CHUNK_BYTES);
  const fh = await open(opts.filePath, "r").catch(error => {
    if (error.code === "ENOENT") throw changed();
    throw error;
  });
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
      // Check the opened file after each read, including the first and any retries at a new offset.
      const info = await fh.stat({ bigint: true });
      if (uploadFileStamp(info) !== savedStamp || Number(info.size) !== opts.fileSize) throw changed();
      if (bytesRead <= 0) throw new HttpError(500, "render_truncated", "The exported video file ended unexpectedly.");
      const chunk = buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      let putRes: Response | undefined;
      for (let retry = 0; retry <= MAX_CHUNK_RETRIES; retry++) {
        opts.signal.throwIfAborted();
        if (endByte === opts.fileSize - 1) {
          opts.onFinalSent();
          // Saving that can find the upload cancelled in another copy of Scarlet, before the last chunk goes out.
          opts.signal.throwIfAborted();
          finalSent = true;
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
        if (putRes && (!isTemporaryStatus(putRes.status) || retry === MAX_CHUNK_RETRIES)) break;

        opts.onRetry();
        await sleepWithSignal(400 * (retry + 1), opts.signal);
        const resumed = await probeUploadSession(ctx, sessionUri, opts.fileSize, opts.signal);
        if (resumed.kind === "done") return made(resumed.videoId);
        if (resumed.kind === "offset" && resumed.bytes !== offset) {
          resumeAt(resumed.bytes);
          putRes = undefined;
          break;
        }
      }

      // The session picked a different byte: read the next chunk from there.
      if (!putRes) continue;

      if (putRes.status === 308) {
        // No Range means YouTube holds none of the file yet.
        const committed = parseCommittedOffset(putRes.headers.get("range")) ?? 0;
        if (committed <= offset) opts.onRetry();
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

      throw await uploadError(ctx, putRes, accessToken);
    }
    throw new HttpError(502, "youtube_upload_incomplete", "The upload ended before YouTube confirmed the video.");
  } catch (err) {
    // A lost final reply can leave a video on the channel even after the last retry or a cancellation.
    // On Scarlet shutdown, leave the session intact for startup recovery to probe and finish.
    const uncertain = err instanceof HttpError && ["youtube_offline", "youtube_server_error", "youtube_missing_video_id", "youtube_upload_incomplete"].includes(err.code);
    if ((finalSent || offset === opts.fileSize) && ((opts.signal.aborted && !ctx.shutdown.aborted) || uncertain)) {
      const found = await probeUploadSession(ctx, sessionUri, opts.fileSize, AbortSignal.timeout(FINAL_CHECK_MS));
      if (found.kind === "done") return made(found.videoId);
    }
    throw err;
  } finally {
    await fh.close();
  }
}

/**
 * Waits before an interrupted upload goes on in its saved session. If it is stopped meanwhile, YouTube is asked once
 * whether the last chunk made the video, as when a running upload is stopped. Gives that video's id if it did.
 */
export async function waitToResume(
  ctx: Ctx, upload: { sessionUri: string; fileSize: number; finalSent?: boolean }, ms: number, signal: AbortSignal,
): Promise<string | undefined> {
  try {
    await sleepWithSignal(ms, signal);
  } catch (stopped) {
    if (upload.finalSent && !ctx.shutdown.aborted) {
      const found = await probeUploadSession(ctx, upload.sessionUri, upload.fileSize, AbortSignal.timeout(FINAL_CHECK_MS));
      if (found.kind === "done") return found.videoId;
    }
    throw stopped;
  }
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
