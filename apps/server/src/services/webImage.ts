/**
 * Search and fetch public images from Wikipedia, Wikimedia Commons and Openverse (with dimensions, license, attribution, and
 * preview thumbnails) and download verified public image URLs through Scarlet's public-web fetcher.
 */
import { isAllowedPublicRequestUrl } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { badRequest, HttpError } from "../errors.js";
import { clip, humanDuration } from "../logText.js";
import { inspectWebp } from "./imageInspect.js";
import { fetchPublic, type PublicFetch } from "./publicWeb.js";

const WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php";
const COMMONS_API = "https://commons.wikimedia.org/w/api.php";
const THUMB_WIDTH = 330;
const API_MAX_BYTES = 4 * 1024 * 1024;
const THUMB_MAX_BYTES = 1_500_000;
const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
const API_TIMEOUT_MS = 12_000;
const THUMB_TIMEOUT_MS = 8_000;
const DOWNLOAD_TIMEOUT_MS = 25_000;

export const MAX_IMAGE_RESULTS = 8;
export const DEFAULT_IMAGE_RESULTS = 6;

export type WebImageSource = "all" | "wikipedia" | "commons" | "openverse";

export interface WebImageResult {
  index: number;
  source: "wikipedia" | "commons" | "openverse";
  title: string;
  description?: string;
  pageUrl: string;
  imageUrl: string;
  thumbUrl?: string;
  width?: number;
  height?: number;
  mimeType?: string;
  license?: string;
  artist?: string;
  attributionRequired?: boolean;
  thumbnail?: { mimeType: string; data: string };
  sizeWarning?: string;
}

export interface WebImageDownload {
  url: string;
  mimeType: string;
  ext: string;
  width?: number;
  height?: number;
  size: number;
  data: string;
}

interface ImageInfoRaw {
  url?: string;
  descriptionurl?: string;
  thumburl?: string;
  width?: number;
  height?: number;
  mime?: string;
  extmetadata?: Record<string, { value?: string | number | boolean } | undefined>;
}

interface WikiPageRaw {
  title?: string;
  index?: number;
  pageimage?: string;
  extract?: string;
  original?: { source?: string; width?: number; height?: number };
  thumbnail?: { source?: string; width?: number; height?: number };
  imageinfo?: ImageInfoRaw[];
}

interface WikiApiResponse {
  query?: { pages?: WikiPageRaw[] };
}

const IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/svg+xml",
]);

const RASTER_THUMB_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
};

const UTM_PARAMS = ["utm_source", "utm_campaign", "utm_content", "utm_medium", "utm_term"];

/** Remove Wikimedia tracking query params so URLs stay clean and deduplicate reliably. */
export function cleanImageUrl(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    for (const key of UTM_PARAMS) u.searchParams.delete(key);
    return u.href;
  } catch {
    return undefined;
  }
}

/** Turn Wikimedia extmetadata HTML strings into concise plain text. */
export function cleanWikiText(raw: unknown, max: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = String(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

function normalizeFileKey(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const stripped = title.replace(/^File:/i, "").replace(/_/g, " ").trim().toLowerCase();
  return stripped || undefined;
}

/** Validate image magic bytes and read pixel dimensions for PNG, JPEG, WebP, and GIF without decoding. */
export function inspectImageBytes(
  buf: Buffer,
  headerMime?: string,
): { mimeType: string; ext: string; width?: number; height?: number } | undefined {
  if (!buf.length) return undefined;
  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { mimeType: "image/png", ext: ".png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let width: number | undefined;
    let height: number | undefined;
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) break;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) break;
      const marker = buf[i++]!;
      if (marker === 0xd9 || marker === 0xda) break;
      if (i + 2 > buf.length) break;
      const len = buf.readUInt16BE(i);
      if (len < 2 || i + len > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (len >= 7) {
          height = buf.readUInt16BE(i + 3);
          width = buf.readUInt16BE(i + 5);
          break;
        }
      }
      i += len;
    }
    return { mimeType: "image/jpeg", ext: ".jpg", ...(width && height ? { width, height } : {}) };
  }
  // GIF
  if (buf.length >= 10 && buf.subarray(0, 4).toString("ascii") === "GIF8") {
    return { mimeType: "image/gif", ext: ".gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP
  if (
    buf.length >= 16 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const webp = inspectWebp(buf);
    return { mimeType: "image/webp", ext: ".webp", ...(webp ? { width: webp.width, height: webp.height } : {}) };
  }
  // AVIF (ISO BMFF ftyp box)
  if (
    buf.length >= 12 &&
    buf.subarray(4, 8).toString("ascii") === "ftyp" &&
    /avif|avis/i.test(buf.subarray(8, Math.min(buf.length, 32)).toString("ascii"))
  ) {
    return { mimeType: "image/avif", ext: ".avif" };
  }
  // SVG
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString("utf8").trimStart();
  if (
    (headerMime === "image/svg+xml" || head.startsWith("<svg") || (head.startsWith("<?xml") && /<svg[\s>]/i.test(head))) &&
    /<svg[\s>]/i.test(head)
  ) {
    return { mimeType: "image/svg+xml", ext: ".svg" };
  }
  return undefined;
}

/** Fetch one small preview thumbnail via the public-web fetcher, returning undefined on error or non-raster payload. */
export async function fetchPreviewThumbnail(
  fetcher: PublicFetch,
  url: string | undefined,
  signal: AbortSignal,
): Promise<{ mimeType: string; data: string } | undefined> {
  if (!url) return undefined;
  try {
    const res = await fetcher(url, {
      headers: { Accept: "image/jpeg,image/png,image/webp,image/gif;q=0.9,*/*;q=0.1" },
      timeoutMs: THUMB_TIMEOUT_MS,
      maxBytes: THUMB_MAX_BYTES,
      signal,
    });
    if (res.status < 200 || res.status >= 300) return undefined;
    const meta = inspectImageBytes(res.body, res.contentType);
    if (!meta || !RASTER_THUMB_MIMES.has(meta.mimeType)) return undefined;
    return { mimeType: meta.mimeType, data: res.body.toString("base64") };
  } catch {
    return undefined;
  }
}

async function wikiResponse(fetcher: PublicFetch, url: string, signal: AbortSignal): Promise<WikiApiResponse> {
  const res = await fetcher(url, {
    headers: { Accept: "application/json" },
    timeoutMs: API_TIMEOUT_MS,
    maxBytes: API_MAX_BYTES,
    signal,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(502, "image_search_failed", `Image search returned HTTP ${res.status}.`);
  }
  try {
    const data = JSON.parse(res.body.toString("utf8"));
    // A query without matches may return only batchcomplete. An error can arrive with HTTP 200.
    if (data && !data.error && !data.errors && (Array.isArray(data.query?.pages) ||
        (data.batchcomplete === true && data.query?.pages === undefined))) return data as WikiApiResponse;
    throw new Error("Missing image search results.");
  } catch {
    throw new HttpError(502, "image_search_failed", "Image search returned an unreadable response.");
  }
}

type Candidate = Omit<WebImageResult, "index" | "thumbnail" | "sizeWarning"> & { fileKey?: string };

function parseExtMeta(meta: ImageInfoRaw["extmetadata"]) {
  const license = cleanWikiText(meta?.LicenseShortName?.value ?? meta?.UsageTerms?.value, 80);
  const artist = cleanWikiText(meta?.Artist?.value ?? meta?.Credit?.value, 120);
  const description = cleanWikiText(meta?.ImageDescription?.value ?? meta?.ObjectName?.value, 240);
  const attrVal = meta?.AttributionRequired?.value;
  const attributionRequired = attrVal === true || attrVal === "true"
    ? true
    : attrVal === false || attrVal === "false"
      ? false
      : undefined;
  return { license, artist, description, attributionRequired };
}

function isUsableImage(info: { mimeType?: string; width?: number; height?: number; imageUrl?: string }): boolean {
  if (!info.imageUrl) return false;
  const mime = info.mimeType?.toLowerCase();
  if (mime && !IMAGE_MIMES.has(mime)) return false;
  if (!mime && /\.(pdf|djvu|ogg|ogv|oga|webm|mp4|wav|mp3|flac|tif|tiff)(?:$|\?)/i.test(info.imageUrl)) return false;
  return true;
}

async function searchWikipedia(fetcher: PublicFetch, query: string, limit: number, signal: AbortSignal): Promise<Candidate[]> {
  const searchParams = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    generator: "search",
    gsrnamespace: "0",
    gsrsearch: query,
    gsrlimit: String(Math.min(6, Math.max(3, limit))),
    prop: "pageimages|extracts",
    piprop: "original|thumbnail|name",
    pithumbsize: String(THUMB_WIDTH),
    exintro: "1",
    explaintext: "1",
    exsentences: "1",
  });
  const data = await wikiResponse(fetcher, `${WIKIPEDIA_API}?${searchParams.toString()}`, signal);
  const pages = [...(data.query?.pages ?? [])]
    .filter(p => p.original?.source || p.pageimage)
    .sort((a, b) => (a.index ?? 999) - (b.index ?? 999));
  if (!pages.length) return [];

  // Batch-resolve File: metadata on en.wikipedia.org (InstantCommons covers Commons files too).
  const fileNames = [...new Set(pages.map(p => p.pageimage).filter((f): f is string => Boolean(f)))];
  const infoByFile = new Map<string, ImageInfoRaw>();
  if (fileNames.length) {
    const infoParams = new URLSearchParams({
      action: "query",
      format: "json",
      formatversion: "2",
      titles: fileNames.map(f => `File:${f}`).join("|"),
      prop: "imageinfo",
      iiprop: "url|size|mime|extmetadata",
      iiurlwidth: String(THUMB_WIDTH),
    });
    const infoData = await wikiResponse(fetcher, `${WIKIPEDIA_API}?${infoParams.toString()}`, signal).catch(() => undefined);
    for (const p of infoData?.query?.pages ?? []) {
      const key = normalizeFileKey(p.title);
      const ii = p.imageinfo?.[0];
      if (key && ii) infoByFile.set(key, ii);
    }
  }

  const out: Candidate[] = [];
  for (const page of pages) {
    const key = normalizeFileKey(page.pageimage);
    const ii = key ? infoByFile.get(key) : undefined;
    const imageUrl = cleanImageUrl(ii?.url ?? page.original?.source);
    const thumbUrl = cleanImageUrl(ii?.thumburl ?? page.thumbnail?.source);
    const width = ii?.width ?? page.original?.width;
    const height = ii?.height ?? page.original?.height;
    const mimeType = ii?.mime?.toLowerCase();
    if (!isUsableImage({ mimeType, width, height, imageUrl })) continue;
    const meta = parseExtMeta(ii?.extmetadata);
    const title = cleanWikiText(page.title, 140) ?? cleanWikiText(page.pageimage?.replace(/_/g, " "), 140) ?? "Untitled";
    const description = cleanWikiText(page.extract, 240) ?? meta.description;
    const pageUrl = cleanImageUrl(ii?.descriptionurl)
      ?? `https://en.wikipedia.org/wiki/${encodeURIComponent((page.title ?? "").replace(/ /g, "_"))}`;
    out.push({
      source: "wikipedia",
      fileKey: key,
      title,
      ...(description && { description }),
      pageUrl,
      imageUrl: imageUrl!,
      ...(thumbUrl && { thumbUrl }),
      ...(width && { width }),
      ...(height && { height }),
      ...(mimeType && { mimeType }),
      ...(meta.license && { license: meta.license }),
      ...(meta.artist && { artist: meta.artist }),
      ...(meta.attributionRequired !== undefined && { attributionRequired: meta.attributionRequired }),
    });
  }
  return out;
}

async function searchCommons(fetcher: PublicFetch, query: string, limit: number, signal: AbortSignal): Promise<Candidate[]> {
  const params = new URLSearchParams({
    action: "query",
    format: "json",
    formatversion: "2",
    generator: "search",
    gsrnamespace: "6",
    gsrsearch: query,
    gsrlimit: String(Math.min(16, Math.max(8, limit * 2 + 2))),
    prop: "imageinfo",
    iiprop: "url|size|mime|extmetadata",
    iiurlwidth: String(THUMB_WIDTH),
  });
  const data = await wikiResponse(fetcher, `${COMMONS_API}?${params.toString()}`, signal);
  const pages = [...(data.query?.pages ?? [])].sort((a, b) => (a.index ?? 999) - (b.index ?? 999));
  const out: Candidate[] = [];
  for (const page of pages) {
    const ii = page.imageinfo?.[0];
    if (!ii) continue;
    const imageUrl = cleanImageUrl(ii.url);
    const thumbUrl = cleanImageUrl(ii.thumburl);
    const mimeType = ii.mime?.toLowerCase();
    if (!isUsableImage({ mimeType, width: ii.width, height: ii.height, imageUrl })) continue;
    const meta = parseExtMeta(ii.extmetadata);
    const cleanTitle = (page.title ?? "")
      .replace(/^File:/i, "")
      .replace(/\.[a-z0-9]{2,5}$/i, "")
      .replace(/_/g, " ")
      .trim();
    const title = cleanWikiText(cleanTitle, 140) ?? "Untitled";
    const pageUrl = cleanImageUrl(ii.descriptionurl)
      ?? `https://commons.wikimedia.org/wiki/${encodeURIComponent((page.title ?? "").replace(/ /g, "_"))}`;
    out.push({
      source: "commons",
      fileKey: normalizeFileKey(page.title),
      title,
      ...(meta.description && { description: meta.description }),
      pageUrl,
      imageUrl: imageUrl!,
      ...(thumbUrl && { thumbUrl }),
      ...(ii.width && { width: ii.width }),
      ...(ii.height && { height: ii.height }),
      ...(mimeType && { mimeType }),
      ...(meta.license && { license: meta.license }),
      ...(meta.artist && { artist: meta.artist }),
      ...(meta.attributionRequired !== undefined && { attributionRequired: meta.attributionRequired }),
    });
  }
  return out;
}

export function sanitizeSearchQuery(raw: string): string {
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) throw badRequest("bad_query", "Give a non-empty search query.");
  if (cleaned.length > 200) throw badRequest("bad_query", "Keep the search query under 200 characters.");
  return cleaned;
}

/** Wikimedia's two sites share search infrastructure and can both report busy at once. */
async function searchOpenverse(fetcher: PublicFetch, query: string, limit: number, signal: AbortSignal): Promise<Candidate[]> {
  const params = new URLSearchParams({ q: query, page_size: String(limit), mature: "false" });
  const response = await fetcher("https://api.openverse.org/v1/images/?" + params, {
    headers: { Accept: "application/json" }, timeoutMs: API_TIMEOUT_MS, maxBytes: API_MAX_BYTES, signal,
  });
  if (response.status !== 200) throw new HttpError(502, "image_search_failed", `Openverse returned HTTP ${response.status}.`);
  const json = JSON.parse(response.body.toString("utf8"));
  if (!Array.isArray(json?.results)) throw new HttpError(502, "image_search_failed", "Openverse returned an unreadable response.");
  const address = (value: unknown) => {
    const url = typeof value === "string" && cleanImageUrl(value);
    if (!url || !isAllowedPublicRequestUrl(url)) return;
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
  };
  const found: Candidate[] = [];
  for (const item of json.results.slice(0, limit)) {
    if (!item || item.mature) continue;
    const imageUrl = address(item.url), pageUrl = address(item.foreign_landing_url);
    if (!imageUrl || !pageUrl) continue;
    const license = cleanWikiText(item.license, 32);
    found.push({
      source: "openverse", imageUrl, pageUrl, thumbUrl: address(item.thumbnail),
      title: cleanWikiText(item.title, 240) ?? pageUrl, artist: cleanWikiText(item.creator, 160),
      ...(license && { license: [license, cleanWikiText(item.license_version, 16)].filter(Boolean).join(" ") }),
      ...(license?.startsWith("by") && { attributionRequired: true }),
    });
  }
  return found;
}

/** Search public image collections for images and optionally fetch small preview thumbnails. */
export async function searchWebImages(
  ctx: Ctx,
  opts: { query: string; limit?: number; source?: WebImageSource; thumbnails?: boolean },
  signal: AbortSignal,
): Promise<{ query: string; results: WebImageResult[]; unavailable?: WebImageSource[] }> {
  const query = sanitizeSearchQuery(opts.query);
  const limit = Math.max(1, Math.min(MAX_IMAGE_RESULTS, Math.round(opts.limit ?? DEFAULT_IMAGE_RESULTS)));
  const source: WebImageSource = opts.source ?? "all";
  const fetcher = ctx.options.webSearch?.fetchPublic ?? fetchPublic;
  const began = performance.now();

  const sources: Exclude<WebImageSource, "all">[] = source === "all" ? ["wikipedia", "commons"] : [source];
  const settled = await Promise.allSettled(sources.map(name =>
    ({ wikipedia: searchWikipedia, commons: searchCommons, openverse: searchOpenverse }[name])(fetcher, query, limit, signal)));
  const unavailable = sources.filter((_, i) => settled[i]!.status === "rejected");
  if (signal.aborted) throw signal.reason;
  const fulfilled = settled.filter((r): r is PromiseFulfilledResult<Candidate[]> => r.status === "fulfilled");
  if (source === "all" && !fulfilled.some(batch => batch.value.length)) {
    try {
      const value = await searchOpenverse(fetcher, query, limit, signal);
      fulfilled.push({ status: "fulfilled", value });
    } catch {
      signal.throwIfAborted();
      unavailable.push("openverse");
    }
  }
  if (!fulfilled.length) {
    const firstErr = (settled[0] as PromiseRejectedResult).reason;
    ctx.log(`[web-image] search failed after ${humanDuration(performance.now() - began)}: ${clip(String(firstErr))}`);
    if (firstErr instanceof HttpError) throw firstErr;
    throw new HttpError(502, "image_search_failed", `Couldn't search for images: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`);
  }

  // Keep Wikipedia lead images first, then Commons hits, deduplicating by file name or image URL.
  const seenFiles = new Set<string>();
  const seenUrls = new Set<string>();
  const merged: Candidate[] = [];
  for (const batch of fulfilled) {
    for (const item of batch.value) {
      if (item.fileKey && seenFiles.has(item.fileKey)) continue;
      if (seenUrls.has(item.imageUrl)) continue;
      if (item.fileKey) seenFiles.add(item.fileKey);
      seenUrls.add(item.imageUrl);
      merged.push(item);
      if (merged.length >= limit) break;
    }
    if (merged.length >= limit) break;
  }

  const thumbnails = opts.thumbnails !== false
    ? await Promise.all(merged.map(item => fetchPreviewThumbnail(fetcher, item.thumbUrl ?? item.imageUrl, signal)))
    : merged.map(() => undefined);

  signal.throwIfAborted();
  const results: WebImageResult[] = merged.map((item, idx) => {
    const { fileKey: _fileKey, ...rest } = item;
    const thumb = thumbnails[idx];
    return {
      index: idx + 1,
      ...rest,
      ...(item.mimeType !== "image/svg+xml" && item.width && item.height && item.width < 160 && item.height < 160 && {
        sizeWarning: `This image has ${item.width}×${item.height} pixels. Enlarging it may soften detail.`,
      }),
      ...(thumb && { thumbnail: thumb }),
    };
  });

  ctx.log(`[web-image] found ${results.length} image(s) for ${JSON.stringify(clip(query, 60))} in ${humanDuration(performance.now() - began)}`);
  return { query, results, ...(unavailable.length && { unavailable }) };
}

/** Download one public image URL through Scarlet's SSRF-safe fetcher and verify it is a valid image file. */
export async function downloadWebImage(ctx: Ctx, rawUrl: string, signal: AbortSignal): Promise<WebImageDownload> {
  const fetcher = ctx.options.webSearch?.fetchPublic ?? fetchPublic;
  const began = performance.now();
  const res = await fetcher(rawUrl, {
    headers: { Accept: "image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/avif;q=0.9,*/*;q=0.1" },
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
    maxBytes: DOWNLOAD_MAX_BYTES,
    signal,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new HttpError(502, "image_download_failed", `Couldn't download that image (HTTP ${res.status}).`);
  }
  const meta = inspectImageBytes(res.body, res.contentType);
  if (!meta) {
    const ct = res.contentType || "unknown type";
    throw badRequest(
      "not_an_image",
      `That address returned ${ct} instead of an image file. Pass a direct image URL (or use web_capture for a webpage).`,
    );
  }
  ctx.log(
    `[web-image] downloaded ${meta.mimeType} (${res.body.length} bytes${meta.width && meta.height ? `, ${meta.width}×${meta.height}` : ""}) in ${humanDuration(performance.now() - began)}`,
  );
  return {
    url: cleanImageUrl(res.url) ?? res.url,
    mimeType: meta.mimeType,
    ext: MIME_TO_EXT[meta.mimeType] ?? meta.ext,
    ...(meta.width && meta.height ? { width: meta.width, height: meta.height } : {}),
    size: res.body.length,
    data: res.body.toString("base64"),
  };
}
