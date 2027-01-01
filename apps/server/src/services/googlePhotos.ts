import { z } from "zod/v3";
import { isGooglePhotosPickerUrl, type GooglePhotosItem } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { googlePhotosToken } from "./googlePhotosAuth.js";

const api = "https://photospicker.googleapis.com/v1/";
export const unavailable = () => new HttpError(502, "photos_unavailable", "Google Photos didn’t return the selected files. Try again.");
export const expired = () => new HttpError(410, "photos_expired", "This selection has expired. Choose the files again in Google Photos.");

// Google leaves out empty and zero values, and none of an item's details is promised. Only what a request can't
// work without is required.
const optional = <T extends z.ZodTypeAny>(schema: T) => schema.optional().catch(undefined);
const text = optional(z.string().min(1));
const pixels = optional(z.number().int().positive());
const polling = optional(z.object({ pollInterval: text, timeoutIn: text }));
const session = z.object({ id: z.string().min(1), pickerUri: z.string().url(), expireTime: text, pollingConfig: polling });
const polled = z.object({ mediaItemsSet: optional(z.boolean()), expireTime: text, pollingConfig: polling });
const item = z.object({
  id: z.string().min(1), createTime: text, type: text,
  mediaFile: z.object({
    baseUrl: z.string().url(), filename: text, mimeType: text,
    mediaFileMetadata: optional(z.object({
      width: pixels, height: pixels, photoMetadata: optional(z.object({})),
      videoMetadata: optional(z.object({ processingStatus: text })),
    })),
  }),
});
const page = z.object({ mediaItems: z.array(z.unknown()).default([]), nextPageToken: z.string().optional() });
export type PickedPhoto = Omit<GooglePhotosItem, "alreadyImported"> & { baseUrl: string };

function duration(s: string | undefined, fallback: number) {
  return s && /^\d+(?:\.\d+)?s$/.test(s) ? Math.ceil(Number(s.slice(0, -1)) * 1000) : fallback;
}

/** An RFC 3339 time in the one form the project stores, or nothing. */
function timestamp(s: string | undefined) {
  if (!s || !/^\d{4}-\d{2}-\d{2}T/i.test(s)) return;
  if (z.string().datetime().safeParse(s).success) return s;
  const time = Date.parse(s);
  const iso = Number.isFinite(time) ? new Date(time).toISOString() : undefined;
  return iso && z.string().datetime().safeParse(iso).success ? iso : undefined;
}

const expiry = (s: string | undefined) => {
  const iso = timestamp(s);
  return iso ? Date.parse(iso) : undefined;
};

/** Why Google refused, read only to choose a message. Its text can hold private details and is never passed on. */
async function refusal(ctx: Ctx, response: Response, method: string) {
  const body = await response.json().catch(() => null) as {
    error?: { status?: unknown; message?: unknown; details?: { reason?: unknown }[] };
  } | null;
  const status = typeof body?.error?.status === "string" && /^[A-Z_]{1,40}$/.test(body.error.status) ? body.error.status : "";
  const details = Array.isArray(body?.error?.details) ? body.error.details : [];
  const reasons = details.map(detail => detail?.reason).filter((reason): reason is string => typeof reason === "string" && /^[A-Z_]{1,60}$/.test(reason));
  const creating = method === "POST";
  ctx.log(`[connectors] Google Photos answered ${response.status} ${[status, ...reasons].join(" ")}`.trimEnd());
  if (response.status === 404 || response.status === 410) return expired();
  if (response.status === 429) return new HttpError(429, "photos_rate_limited", "Google Photos is busy. Try again in a little while.");
  if (creating && status === "FAILED_PRECONDITION") {
    return new HttpError(400, "photos_no_account", "This Google account doesn’t use Google Photos. Disconnect and connect another account.");
  }
  if (response.status !== 403) return unavailable();
  // Google answers 403 for a session whose access has run out.
  const setup = reasons.some(reason => reason === "SERVICE_DISABLED" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
  if (!creating && !setup && /expir/i.test(String(body?.error?.message ?? ""))) return expired();
  return new HttpError(403, "photos_access", "Google Photos couldn’t open this selection. Check the Google account and make sure the Photos Picker API is enabled.");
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
    if (response.status !== 401) throw await refusal(ctx, response, method);
    await response.body?.cancel().catch(() => {});
  }
  throw unavailable();
}

async function metadata<T extends z.ZodTypeAny>(ctx: Ctx, url: string, schema: T, method = "GET"): Promise<z.output<T>> {
  const response = await request(ctx, url, AbortSignal.any([ctx.shutdown, AbortSignal.timeout(30_000)]), method);
  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) {
    ctx.log("[connectors] Google Photos sent an answer Scarlet couldn’t read.");
    throw unavailable();
  }
  return result.data;
}

const sessionUrl = (id: string) => api + "sessions/" + encodeURIComponent(id);

export async function startPicker(ctx: Ctx) {
  const result = await metadata(ctx, api + "sessions", session, "POST");
  const url = new URL(result.pickerUri);
  if (!isGooglePhotosPickerUrl(url)) {
    ctx.log(`[connectors] Google Photos sent a picker link on ${url.origin}.`);
    await deletePicker(ctx, result.id).catch(() => {});
    throw unavailable();
  }
  return {
    id: result.id, pickerUri: url.href, expires: expiry(result.expireTime),
    pollAfterMs: Math.max(1000, duration(result.pollingConfig?.pollInterval, 3000)),
    timeout: duration(result.pollingConfig?.timeoutIn, 600_000),
  };
}

export async function pollPicker(ctx: Ctx, id: string) {
  const result = await metadata(ctx, sessionUrl(id), polled);
  return {
    selected: result.mediaItemsSet === true, expires: expiry(result.expireTime),
    pollAfterMs: Math.max(1000, duration(result.pollingConfig?.pollInterval, 3000)),
    timeout: duration(result.pollingConfig?.timeoutIn, 600_000),
  };
}

export async function deletePicker(ctx: Ctx, id: string) {
  const response = await request(ctx, sessionUrl(id), AbortSignal.timeout(10_000), "DELETE");
  await response.body?.cancel();
}

type Item = z.output<typeof item>;

function kindOf({ type, mediaFile }: Item): GooglePhotosItem["kind"] | undefined {
  if (type === "PHOTO") return "image";
  if (type === "VIDEO") return "video";
  const mime = mediaFile.mimeType?.toLowerCase() ?? "";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  // A motion photo can carry video details too.
  const info = mediaFile.mediaFileMetadata;
  if (info?.photoMetadata) return "image";
  return info?.videoMetadata ? "video" : undefined;
}

function picked(raw: unknown): PickedPhoto | undefined {
  const parsed = item.safeParse(raw);
  if (!parsed.success) return;
  const { id, createTime, mediaFile } = parsed.data;
  const { baseUrl, filename, mediaFileMetadata: info } = mediaFile;
  const address = new URL(baseUrl);
  if (address.protocol !== "https:" || !address.hostname.endsWith(".googleusercontent.com") ||
      address.port || address.username || address.password || address.hash || address.search) return;
  const kind = kindOf(parsed.data);
  if (!kind) return;
  const video = kind === "video";
  const name = filename?.trim().slice(0, 2048).replace(/[\\/\0]/g, "_") || (video ? "Google Photos video" : "Google Photos photo");
  const createdAt = timestamp(createTime);
  return {
    id, name, ...(createdAt && { createdAt }), kind,
    width: info?.width, height: info?.height, ready: !video || info?.videoMetadata?.processingStatus === "READY",
    baseUrl: address.href,
  };
}

export async function selectedPhotos(ctx: Ctx, id: string) {
  const files = new Map<string, PickedPhoto>();
  const pages = new Set<string>();
  let next: string | undefined;
  let skipped = 0;
  do {
    const url = new URL(api + "mediaItems");
    url.searchParams.set("sessionId", id);
    url.searchParams.set("pageSize", "100");
    if (next) {
      if (pages.has(next)) throw unavailable();
      pages.add(next);
      url.searchParams.set("pageToken", next);
    }
    const result = await metadata(ctx, url.href, page);
    for (const raw of result.mediaItems) {
      const file = picked(raw);
      if (file) files.set(file.id, file);
      else skipped++;
    }
    next = result.nextPageToken;
  } while (next);
  if (skipped) {
    ctx.log(`[connectors] Google Photos listed ${skipped} item(s) Scarlet couldn’t use.`);
    if (!files.size) throw unavailable();
  }
  return files;
}
