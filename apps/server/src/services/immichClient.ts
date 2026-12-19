import { createHash } from "node:crypto";
import { clock } from "@scarlet/timeline";
import { z } from "zod/v3";
import { readBoundedJson } from "../devices/transport.js";
import { badRequest, HttpError } from "../errors.js";
import { inspectImageBytes } from "./webImage.js";

/** Only the local resolver sees originalPath and checksum. Neither goes into an album preview. */
export interface ImmichVideo {
  id: string;
  name: string;
  capturedAt: string;
  duration: string;
  durationMs?: number;
  size?: number;
  width?: number;
  height?: number;
  fps?: number; // The public Immich 3.x metadata response omits frame rate.
  favorite?: boolean;
  originalPath?: string;
  checksum?: string;
}

const STILL_LIMIT = 2 * 1024 * 1024;
const VIDEO_LIMIT = 8 * 1024 * 1024;
const STILL_TYPES = ["image/jpeg", "image/png", "image/webp"];
const PAGE_SIZE = 250;
const MAX_PAGES = 400;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const albums = z.array(z.object({ id, albumName: z.string().max(1024), albumThumbnailAssetId: id.nullish() }));
const measurement = z.number().int().nonnegative().safe().nullish();
const asset = z.object({
  id, type: z.string(), hasMetadata: z.boolean().optional(), isTrashed: z.boolean().optional(),
  fileCreatedAt: z.string().max(64).nullish(), localDateTime: z.string().max(64).nullish(),
  duration: measurement, width: measurement, height: measurement, isFavorite: z.boolean().nullish(),
  exifInfo: z.object({ fileSizeInByte: measurement, exifImageWidth: measurement, exifImageHeight: measurement }).nullish(),
  originalFileName: z.string().max(1024).nullish(),
  originalPath: z.string().max(4096).nullish(), checksum: z.string().nullish(),
});
const page = z.object({ assets: z.object({
  items: z.array(asset).max(PAGE_SIZE), nextPage: z.null().optional(), nextCursor: z.string().min(1).max(4096).nullable(),
}) });
const invalid = () => new HttpError(502, "immich_response", "Couldn’t read Immich data. Check album access and use Immich 3.2 or later.");

function serverOrigin(value: string) {
  const url = URL.parse(value.trim());
  if (!url || !/^https?:\/\/[^\s?@#/\\]+(?:\/api)?\/?$/i.test(value.trim()) ||
      (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw badRequest("immich_server", "Enter the HTTPS address of your Immich server, without a share link.");
  }
  return url.origin;
}

function video(item: z.infer<typeof asset>): ImmichVideo {
  const visible = item.hasMetadata !== false;
  const name = visible && item.originalFileName?.split(/[\\/]/).pop();
  const exif = visible ? item.exifInfo : undefined;
  const originalPath = visible ? item.originalPath ?? undefined : undefined;
  // Immich 3.4 stores SHA-1("path:" + originalPath) for external library scans.
  // That cannot verify file contents. Reject it before reading a large mounted file.
  const checksum = item.checksum;
  const fileHash = originalPath && checksum && /^[A-Za-z0-9+/]{27}=$/.test(checksum) &&
    checksum !== createHash("sha1").update("path:" + originalPath).digest("base64");
  return {
    id: item.id, name: name || "Unnamed video", capturedAt: item.fileCreatedAt ?? item.localDateTime ?? "",
    duration: item.duration == null ? "" : clock(item.duration / 1000), durationMs: item.duration ?? undefined,
    width: item.width || exif?.exifImageWidth || undefined, height: item.height || exif?.exifImageHeight || undefined,
    size: exif?.fileSizeInByte || undefined, favorite: visible ? item.isFavorite ?? undefined : undefined,
    originalPath, checksum: fileHash ? checksum : undefined,
  };
}

const noPreview = () => new HttpError(502, "immich_preview", "Immich couldn’t provide a preview for this file.");

// Partial MP4 playback needs the movie index in the returned range. Never fetch the tail.
function hasMovieIndex(bytes: Buffer) {
  if (bytes.toString("latin1", 4, 8) !== "ftyp") return false;
  let index = false, media = false;
  for (let at = 0; at + 8 <= bytes.length;) {
    const type = bytes.toString("latin1", at + 4, at + 8);
    const size = bytes.readUInt32BE(at);
    if (type === "mdat" && at + 8 < bytes.length) media = true;
    if (type === "moov" && size > 8 && at + size <= bytes.length) index = true;
    if (index && media) return true;
    if (size < 8) break;
    at += size;
  }
  return false;
}

// Only the requested byte range may reach the renderer. An Immich instance can fall
// back to the original if its transcode disappears between search and playback.
function videoRange(response: Response, originalSize: number) {
  const match = /^bytes 0-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  if (!match || response.status !== 206) return;
  const size = Number(match[1]) + 1, total = Number(match[2]);
  if (Number.isSafeInteger(total) && total !== originalSize && size === Math.min(total, VIDEO_LIMIT)) return size;
}

async function previewResponse(response: Response, signal: AbortSignal, video?: { originalSize: number }) {
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
  const length = response.headers.get("content-length");
  const limit = video ? videoRange(response, video.originalSize) : STILL_LIMIT;
  const supported = video ? type === "video/mp4" : response.status === 200 && STILL_TYPES.includes(type);
  if (!response.body || !supported || !limit || (length !== null && Number(length) > limit)) {
    await response.body?.cancel().catch(() => {});
    throw noPreview();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw noPreview();
      chunks.push(chunk);
    }
  } catch {
    signal.throwIfAborted();
    throw noPreview();
  }
  signal.throwIfAborted();
  if ((video && size !== limit) || (length !== null && Number(length) !== size)) throw noPreview();
  const bytes = Buffer.concat(chunks, size);
  if (video) {
    if (!hasMovieIndex(bytes)) throw noPreview();
  } else {
    const image = inspectImageBytes(bytes);
    if (image?.mimeType !== type || !image.width || !image.height || image.width * image.height > 16_777_216) throw noPreview();
  }
  // Drop upstream filenames, cookies, paths and cache headers.
  return new Response(bytes, { headers: {
    "Content-Type": type, "Content-Length": String(size), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
  } });
}

export function createImmichClient(serverUrl: string, apiKey: string, signal: AbortSignal) {
  const origin = serverOrigin(serverUrl);
  const key = apiKey.trim();
  if (!/^[!-~]{1,512}$/.test(key)) throw badRequest("immich_key", "Enter an Immich API key.");

  // Never follow a redirect with the API key or relay an upstream error body.
  async function request(path: string, accept: string, search?: object) {
    signal.throwIfAborted();
    const stop = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    let response: Response;
    try {
      response = await fetch(origin + "/api/" + path, {
        headers: { "x-api-key": key, Accept: accept, ...(search && { "Content-Type": "application/json" }),
          ...(accept === "video/mp4" && { Range: `bytes=0-${VIDEO_LIMIT - 1}` }) },
        ...(search && { method: "POST", body: JSON.stringify(search) }),
        signal: stop, redirect: "error", credentials: "omit",
      });
    } catch {
      signal.throwIfAborted();
      throw new HttpError(502, "immich_unreachable", "Couldn’t reach Immich. Check the server address and try again.");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) {
        if (accept !== "application/json") throw badRequest("immich_access", "Allow asset.view on your Immich key to see previews.");
        throw badRequest("immich_access", "Check your Immich key, album access and the album.read and asset.read permissions.");
      }
      throw accept === "application/json" ? invalid() : noPreview();
    }
    return response;
  }

  async function metadata<T>(schema: z.ZodType<T>, search?: object): Promise<T> {
    const response = await request(search ? "search/metadata" : "albums", "application/json", search);
    if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      await response.body?.cancel().catch(() => {});
      throw invalid();
    }
    const result = schema.safeParse(await readBoundedJson(response, 8 * 1024 * 1024).catch(() => null));
    signal.throwIfAborted();
    if (!result.success) throw invalid();
    return result.data;
  }

  return {
    origin,
    async albums() {
      return (await metadata(albums)).map(({ id, albumName, albumThumbnailAssetId }) => ({
        id, name: albumName || "Untitled album", thumbnailId: albumThumbnailAssetId ?? undefined,
      }));
    },
    async thumbnail(assetId: string, preview = false): Promise<Response> {
      if (!id.safeParse(assetId).success) throw noPreview();
      const path = `assets/${assetId}/thumbnail?size=${preview ? "preview" : "thumbnail"}`;
      return previewResponse(await request(path, STILL_TYPES.join(", ")), signal);
    },
    // Only on explicit Play. Album scoping lets a Viewer check for a transcode of someone else’s video.
    async previewVideo(assetId: string, albumId?: string): Promise<Response> {
      if (!id.safeParse(assetId).success || (albumId !== undefined && !id.safeParse(albumId).success)) throw noPreview();
      const filter = { id: { eq: assetId }, type: { eq: "VIDEO" }, isEncoded: { eq: true },
        ...(albumId && { albumIds: { any: [albumId] } }) };
      const { assets } = await metadata(page, { filter, size: 1, withExif: true });
      const clip = assets.items[0];
      if (!clip || assets.items.length !== 1 || assets.nextCursor || clip.id !== assetId || clip.type !== "VIDEO" || clip.isTrashed) throw noPreview();
      // A small original can fit entirely inside the preview range. Require a size to detect a fallback.
      const originalSize = clip.exifInfo?.fileSizeInByte;
      if (originalSize == null || originalSize <= 0) throw noPreview();
      const response = await request(`assets/${assetId}/video/playback`, "video/mp4");
      return previewResponse(response, signal, { originalSize });
    },
    async videos(albumId: string): Promise<ImmichVideo[]> {
      if (!id.safeParse(albumId).success) throw badRequest("immich_album", "Choose an Immich album.");
      const videos = new Map<string, ImmichVideo>();
      const seen = new Set<string>();
      const filter = { albumIds: { any: [albumId] }, type: { eq: "VIDEO" } };
      let cursor: string | undefined;
      // Structured search requires Immich 3.2+. Reject older responses without a cursor
      // since those servers may have ignored the album filter altogether.
      for (;;) {
        const { assets } = await metadata(page, { filter, size: PAGE_SIZE, withExif: true, cursor });
        for (const item of assets.items) {
          if (item.type !== "VIDEO" || item.isTrashed) continue;
          const clip = video(item);
          const previous = videos.get(clip.id);
          if (previous && (previous.checksum !== clip.checksum || previous.originalPath !== clip.originalPath)) throw invalid();
          videos.set(clip.id, clip);
        }
        if (!assets.nextCursor) return [...videos.values()];
        cursor = assets.nextCursor;
        if (seen.has(cursor)) throw invalid();
        if (seen.size + 1 >= MAX_PAGES) throw badRequest("immich_large_album", "This album is too large to review. Choose a smaller album.");
        seen.add(cursor);
      }
    },
  };
}
