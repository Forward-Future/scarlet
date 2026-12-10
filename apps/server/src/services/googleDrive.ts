import type { IncomingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import type { ConnectorFile } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, HttpError } from "../errors.js";
import { googleDriveToken } from "./googleDriveAuth.js";

const FILES = "https://www.googleapis.com/drive/v3/files";
const FIELDS = "id,name,size,mimeType,resourceKey,trashed,capabilities(canDownload)";
const validKey = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,256}$/.test(value);

export type GoogleDriveFileRef = Pick<ConnectorFile, "id" | "resourceKey">;
export interface ResolvedGoogleDriveFile extends ConnectorFile { sha256Checksum?: string; md5Checksum?: string }

interface FileMetadata {
  id?: string;
  name?: string;
  size?: string;
  resourceKey?: string;
  mimeType?: string;
  trashed?: boolean;
  capabilities?: { canDownload?: boolean };
  sha256Checksum?: string;
  md5Checksum?: string;
}

const invalidLink = () => badRequest("drive_invalid_link", "Paste a Google Drive link to an individual video, audio file or image.");
const unavailable = () => new HttpError(403, "drive_file_unavailable", "Check that the connected Google account can open and download this file.");
const invalidResponse = () => new HttpError(502, "drive_invalid_response", "Google Drive returned an unexpected response. Try again.");

function validateRef(file: GoogleDriveFileRef) {
  if (!validKey(file.id) || (file.resourceKey !== undefined && !validKey(file.resourceKey))) throw invalidLink();
}

/** A pasted link provides identifiers only. Never fetch it or send a token to its host. */
export function pastedFile(query: string): GoogleDriveFileRef | undefined {
  if (!/^https?:\/\//i.test(query)) return;
  let link: URL;
  try { link = new URL(query); } catch { throw invalidLink(); }
  if (link.protocol !== "https:" || link.username || link.password || link.port || link.hostname !== "drive.google.com") throw invalidLink();
  const match = /^\/file\/(?:u\/\d+\/)?d\/([^/]+)(?:\/|$)/.exec(link.pathname);
  const id = match?.[1] ?? (/^\/(?:open|uc|download)\/?$/.test(link.pathname) ? link.searchParams.get("id") : null);
  if (!id) throw invalidLink();
  const resourceKey = link.searchParams.get("resourcekey") ?? link.searchParams.get("resourceKey");
  const file = { id, ...(resourceKey !== null && { resourceKey }) };
  validateRef(file);
  return file;
}

function fileDetails(raw: FileMetadata): ConnectorFile | undefined {
  const size = Number(raw.size);
  if (raw.trashed || raw.capabilities?.canDownload !== true || !/^(video|audio|image)\//.test(raw.mimeType ?? "") ||
      typeof raw.name !== "string" || !raw.name.trim() || !validKey(raw.id) || !Number.isSafeInteger(size) || size <= 0 ||
      (raw.resourceKey !== undefined && !validKey(raw.resourceKey))) return;
  return { id: raw.id, name: raw.name, size, ...(raw.resourceKey && { resourceKey: raw.resourceKey }) };
}

async function driveRequest(ctx: Ctx, params: Record<string, string>, file?: GoogleDriveFileRef, signal?: AbortSignal, offset = 0) {
  if (file) validateRef(file);
  const url = new URL(file ? `${FILES}/${file.id}` : FILES);
  url.search = new URLSearchParams({ ...params, supportsAllDrives: "true" }).toString();
  const stop = AbortSignal.any([ctx.shutdown, ...(signal ? [signal] : [])]);
  for (const refresh of [false, true]) {
    stop.throwIfAborted();
    const token = await googleDriveToken(ctx, refresh);
    stop.throwIfAborted();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "Accept-Encoding": "identity" };
    if (file?.resourceKey) headers["X-Goog-Drive-Resource-Keys"] = `${file.id}/${file.resourceKey}`;
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    let response: Response;
    try {
      response = await fetch(url, { headers, signal: stop, redirect: "manual" });
    } catch {
      stop.throwIfAborted();
      throw new HttpError(502, "drive_unreachable", "Couldn’t connect to Google Drive. Check your connection and try again.");
    }
    if (response.ok) return response;
    // A Google error body can contain private names, links or account details. Never relay it.
    if (response.status === 403) {
      const body = await response.json().catch(() => null) as { error?: { errors?: { reason?: string }[] } } | null;
      const reason = body?.error?.errors?.[0]?.reason;
      if (reason === "downloadQuotaExceeded") throw new HttpError(403, "drive_quota", "Google Drive has reached its download limit for this file. Try again later.");
      if (reason === "userRateLimitExceeded" || reason === "rateLimitExceeded") {
        throw new HttpError(429, "drive_rate_limited", "Google Drive is busy. Try again in a little while.");
      }
      if (reason === "accessNotConfigured") throw badRequest("drive_api_disabled", "Enable the Google Drive API for this connection’s Google Cloud project.");
      throw unavailable();
    }
    await response.body?.cancel();
    if (response.status === 401) {
      if (!refresh) continue;
      throw badRequest("drive_reconnect", "Reconnect Google Drive in Settings and try again.");
    }
    if (response.status === 404) throw unavailable();
    if (response.status === 429 || response.status >= 500) throw new HttpError(response.status, "drive_busy", "Google Drive is busy. Try again in a little while.");
    if (response.status === 416) throw badRequest("drive_file_changed", "This file changed in Google Drive. Select it again.");
    throw badRequest("drive_request_failed", "Google Drive couldn’t complete this request. Try again.");
  }
  throw invalidResponse();
}

async function metadata<T>(ctx: Ctx, params: Record<string, string>, file?: GoogleDriveFileRef, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(30_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await driveRequest(ctx, params, file, stop);
    return await response.json() as T;
  } catch (error) {
    signal?.throwIfAborted();
    ctx.shutdown.throwIfAborted();
    if (timeout.aborted) throw new HttpError(408, "drive_timeout", "Google Drive took too long to respond. Try again.");
    throw error instanceof HttpError ? error : invalidResponse();
  }
}

export async function resolveGoogleDriveFile(ctx: Ctx, ref: GoogleDriveFileRef, signal?: AbortSignal): Promise<ResolvedGoogleDriveFile> {
  const raw = await metadata<FileMetadata>(ctx, { fields: FIELDS + ",sha256Checksum,md5Checksum" }, ref, signal);
  if (!raw || raw.id !== ref.id) throw invalidResponse();
  if (raw.trashed || raw.capabilities?.canDownload !== true) throw unavailable();
  const file = fileDetails(raw);
  if (!file) throw badRequest("drive_unsupported_file", "Choose a video, audio file or image in Google Drive.");
  if ((raw.sha256Checksum !== undefined && !/^[a-f0-9]{64}$/i.test(raw.sha256Checksum)) ||
      (raw.md5Checksum !== undefined && !/^[a-f0-9]{32}$/i.test(raw.md5Checksum))) throw invalidResponse();
  return {
    ...file,
    ...(!file.resourceKey && ref.resourceKey && { resourceKey: ref.resourceKey }),
    ...(raw.sha256Checksum && { sha256Checksum: raw.sha256Checksum.toLowerCase() }),
    ...(raw.md5Checksum && { md5Checksum: raw.md5Checksum.toLowerCase() }),
  };
}

async function selectedFile(ctx: Ctx, ref: GoogleDriveFileRef, signal?: AbortSignal): Promise<ConnectorFile> {
  const { id, name, size, resourceKey } = await resolveGoogleDriveFile(ctx, ref, signal);
  return { id, name, size, ...(resourceKey && { resourceKey }) };
}

export async function searchGoogleDrive(ctx: Ctx, { query, pageToken, pickedIds }: {
  query?: string; pageToken?: string; pickedIds?: string[];
}, signal?: AbortSignal):
  Promise<{ files: ConnectorFile[]; nextPageToken?: string }> {
  if (pickedIds) {
    // A selection can contain older files outside the first page. Recheck permission,
    // media type and downloadability with Google before showing any as selected.
    const files: ConnectorFile[] = [];
    for (let index = 0; index < pickedIds.length; index += 4) {
      files.push(...await Promise.all(pickedIds.slice(index, index + 4).map(id => selectedFile(ctx, { id }, signal))));
    }
    return { files };
  }
  const text = query?.trim() ?? "";
  const ref = pastedFile(text);
  if (ref) {
    return { files: [await selectedFile(ctx, ref, signal)] };
  }
  const escaped = text.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
  const filter = "trashed = false and (mimeType contains 'video/' or mimeType contains 'audio/' or mimeType contains 'image/')";
  const result = await metadata<{ files: FileMetadata[]; nextPageToken?: string }>(ctx, {
    q: text ? `${filter} and name contains '${escaped}'` : filter,
    fields: `nextPageToken,files(${FIELDS})`, orderBy: "recency desc", pageSize: "50",
    spaces: "drive", corpora: "allDrives", includeItemsFromAllDrives: "true", ...(pageToken && { pageToken }),
  }, undefined, signal);
  if (!Array.isArray(result?.files)) throw invalidResponse();
  return { files: result.files.flatMap(item => fileDetails(item) ?? []), ...(result.nextPageToken && { nextPageToken: result.nextPageToken }) };
}

/** Only an exact suffix of the selected file is safe to append. A full 200 response starts over. */
export async function downloadGoogleDrive(ctx: Ctx, file: ResolvedGoogleDriveFile, signal: AbortSignal, offset: number) {
  const response = await driveRequest(ctx, { alt: "media" }, file, signal, offset);
  const headers: IncomingHttpHeaders = Object.fromEntries(response.headers);
  const remaining = file.size - (response.status === 206 ? offset : 0);
  if (!response.body || (response.status !== 200 && response.status !== 206) ||
      (response.status === 206 && (!offset || headers["content-range"] !== `bytes ${offset}-${file.size - 1}/${file.size}`)) ||
      (headers["content-length"] !== undefined && Number(headers["content-length"]) !== remaining) ||
      /^(text\/html|application\/json)/i.test(headers["content-type"] ?? "")) {
    await response.body?.cancel();
    throw badRequest("drive_file_changed", "Google Drive didn’t return the selected file. Select it again.");
  }
  // Even a chunked response must pass the disk-space and size checks before its first byte is written.
  headers["content-length"] = String(remaining);
  return Object.assign(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), { statusCode: response.status, headers });
}
