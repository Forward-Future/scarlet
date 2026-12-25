import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { z } from "zod/v3";
import type { GooglePhotosItem } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { googlePhotosToken } from "./googlePhotosAuth.js";

const api = "https://photospicker.googleapis.com/v1/";
const unavailable = () => new HttpError(502, "photos_unavailable", "Google Photos didn’t return the selected files. Try again.");
export const expired = () => new HttpError(410, "photos_expired", "This selection has expired. Choose the files again in Google Photos.");
const polling = z.object({ pollInterval: z.string().optional(), timeoutIn: z.string().optional() });
const session = z.object({
  id: z.string().min(1), pickerUri: z.string().url(), expireTime: z.string().datetime(),
  pollingConfig: polling.optional(),
});
const item = z.object({
  id: z.string().min(1), createTime: z.string().datetime(), type: z.enum(["PHOTO", "VIDEO"]),
  mediaFile: z.object({
    baseUrl: z.string().url(), filename: z.string().min(1).max(2048),
    mediaFileMetadata: z.object({
      width: z.number().int().positive().optional(), height: z.number().int().positive().optional(),
      videoMetadata: z.object({ processingStatus: z.string() }).optional(),
    }).optional(),
  }),
});
const page = z.object({ mediaItems: z.array(item).default([]), nextPageToken: z.string().optional() });
export type PickedPhoto = Omit<GooglePhotosItem, "alreadyImported"> & { baseUrl: string };

function duration(s: string | undefined, fallback: number) {
  return s && /^\d+(?:\.\d+)?s$/.test(s) ? Math.ceil(Number(s.slice(0, -1)) * 1000) : fallback;
}

async function request(ctx: Ctx, url: string, signal: AbortSignal, method = "GET") {
  for (const refresh of [false, true]) {
    const token = await googlePhotosToken(ctx, signal, refresh);
    const response = await fetch(url, {
      method, signal, redirect: "error", headers: { Authorization: "Bearer " + token,
        ...(method === "POST" && { "Content-Type": "application/json" }) },
      body: method === "POST" ? "{}" : undefined,
    }).catch(() => { throw unavailable(); });
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 410) throw expired();
    if (response.status === 403) {
      throw new HttpError(403, "photos_access", "Google Photos couldn’t open this selection. Check the Google account and make sure the Photos Picker API is enabled.");
    }
    if (response.status !== 401) break;
  }
  throw unavailable();
}

async function metadata<T extends z.ZodTypeAny>(ctx: Ctx, url: string, schema: T, method = "GET"): Promise<z.output<T>> {
  const response = await request(ctx, url, AbortSignal.any([ctx.shutdown, AbortSignal.timeout(30_000)]), method);
  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) throw unavailable();
  return result.data;
}

const sessionUrl = (id: string) => api + "sessions/" + encodeURIComponent(id);

export async function startPicker(ctx: Ctx) {
  const result = await metadata(ctx, api + "sessions", session, "POST");
  const url = new URL(result.pickerUri);
  if (url.origin !== "https://photos.google.com" || url.username || url.password || !url.pathname.startsWith("/picker/")) {
    await deletePicker(ctx, result.id);
    throw unavailable();
  }
  return {
    id: result.id, pickerUri: url.href, expires: Date.parse(result.expireTime),
    pollAfterMs: Math.max(1000, duration(result.pollingConfig?.pollInterval, 3000)),
    timeout: duration(result.pollingConfig?.timeoutIn, 600_000),
  };
}

export async function pollPicker(ctx: Ctx, id: string) {
  const result = await metadata(ctx, sessionUrl(id), z.object({ mediaItemsSet: z.boolean().default(false), pollingConfig: polling.optional() }));
  return {
    selected: result.mediaItemsSet,
    pollAfterMs: Math.max(1000, duration(result.pollingConfig?.pollInterval, 3000)),
    timeout: duration(result.pollingConfig?.timeoutIn, 600_000),
  };
}

export async function deletePicker(ctx: Ctx, id: string) {
  const response = await request(ctx, sessionUrl(id), AbortSignal.timeout(10_000), "DELETE");
  await response.body?.cancel();
}

export async function selectedPhotos(ctx: Ctx, id: string) {
  const files = new Map<string, PickedPhoto>();
  const pages = new Set<string>();
  let next: string | undefined;
  do {
    const url = new URL(api + "mediaItems");
    url.searchParams.set("sessionId", id);
    if (next) {
      if (pages.has(next)) throw unavailable();
      pages.add(next);
      url.searchParams.set("pageToken", next);
    }
    const result = await metadata(ctx, url.href, page);
    for (const { id, type, createTime, mediaFile } of result.mediaItems) {
      const { baseUrl, filename, mediaFileMetadata: info } = mediaFile;
      const address = new URL(baseUrl);
      if (address.protocol !== "https:" || !address.hostname.endsWith(".googleusercontent.com") ||
          address.port || address.username || address.password || address.hash || address.search) throw unavailable();
      const video = type === "VIDEO";
      files.set(id, {
        id, name: filename.replace(/[\\/\0]/g, "_"), createdAt: createTime, kind: video ? "video" : "image",
        width: info?.width, height: info?.height, ready: !video || info?.videoMetadata?.processingStatus === "READY",
        baseUrl: address.href,
      });
    }
    next = result.nextPageToken;
  } while (next);
  return files;
}

export async function downloadPhoto(ctx: Ctx, file: PickedPhoto, signal: AbortSignal) {
  const response = await request(ctx, file.baseUrl + (file.kind === "video" ? "=dv" : "=d"), signal);
  const headers = Object.fromEntries(response.headers);
  if (response.status !== 200 || !response.body || /^(text\/|application\/json)/i.test(headers["content-type"] ?? "")) {
    await response.body?.cancel();
    throw unavailable();
  }
  const size = Number(headers["content-length"] ?? 0);
  if (!Number.isSafeInteger(size) || size < 0) {
    await response.body.cancel();
    throw unavailable();
  }
  return Object.assign(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), { headers, size });
}
