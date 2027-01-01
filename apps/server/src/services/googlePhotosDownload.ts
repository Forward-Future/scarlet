import { extname } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { setTimeout as delay } from "node:timers/promises";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import type { PickedPhoto } from "./googlePhotos.js";
import { googlePhotosToken } from "./googlePhotosAuth.js";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const RETRY_MS = [1_000, 3_000];
const MEDIA_HOSTS = [".googleusercontent.com", ".googlevideo.com", ".fife.usercontent.google.com"];

const failed = () => new HttpError(502, "photos_download", "Google Photos didn’t send this file. Choose it again in Google Photos.");
const discard = (response: Response) => response.body?.cancel().catch(() => {});

function redirectTarget(ctx: Ctx, response: Response, from: URL) {
  const location = response.headers.get("location");
  const to = location ? URL.parse(location, from.href) : null;
  if (to && to.protocol === "https:" && !to.port && !to.username && !to.password &&
      MEDIA_HOSTS.some(host => to.hostname.endsWith(host))) return to;
  // Only the host: the rest of the address can be a signed link.
  ctx.log(`[connectors] Google Photos redirected a download to ${to ? `${to.protocol}//${to.host}` : "no address"}, which Scarlet refused.`);
  throw failed();
}

/**
 * Google answers a video download with a redirect to a signed link on another host, usually
 * video-downloads.googleusercontent.com. The sign-in goes only to the host Google listed, and never comes back
 * once a redirect has left it.
 */
async function follow(ctx: Ctx, start: string, signal: AbortSignal) {
  let url = new URL(start);
  let signedIn = true;
  for (let hop = 0; ; hop++) {
    let response: Response | undefined;
    for (const refresh of signedIn ? [false, true] : [false]) {
      const headers: Record<string, string> = { "Accept-Encoding": "identity" };
      if (signedIn) headers.Authorization = "Bearer " + await googlePhotosToken(ctx, signal, refresh);
      response = await fetch(url.href, { signal, redirect: "manual", headers }).catch(() => {
        signal.throwIfAborted();
        throw new HttpError(503, "photos_unreachable", "Couldn’t reach Google Photos. Choose the file again.");
      });
      if (response.status !== 401 || !signedIn) break;
      await discard(response);
    }
    if (response!.ok) return response!;
    const { status } = response!;
    await discard(response!);
    if (REDIRECTS.has(status)) {
      if (hop >= MAX_REDIRECTS) throw failed();
      const next = redirectTarget(ctx, response!, url);
      signedIn &&= next.origin === url.origin;
      url = next;
      continue;
    }
    ctx.log(`[connectors] Google Photos download answered ${status} from ${url.hostname}.`);
    if (status === 429 || status >= 500) throw new HttpError(503, "photos_unreachable", "Google Photos is busy. Choose the file again in a little while.");
    throw failed();
  }
}

export async function downloadPhoto(ctx: Ctx, file: PickedPhoto, signal: AbortSignal) {
  const start = file.baseUrl + (file.kind === "video" ? "=dv" : "=d");
  let response: Response;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await follow(ctx, start, signal);
      break;
    } catch (error) {
      // A failed Photos download has no Retry, so a brief outage gets another try here.
      if (!(error instanceof HttpError && error.code === "photos_unreachable") || attempt >= RETRY_MS.length) throw error;
      await delay(RETRY_MS[attempt], undefined, { signal });
    }
  }
  const headers = Object.fromEntries(response.headers);
  if (response.status !== 200 || !response.body || /^(text\/|application\/json)/i.test(headers["content-type"] ?? "")) {
    await discard(response);
    throw failed();
  }
  // fetch unpacks a compressed body, whose declared length counts the packed bytes.
  const encoding = headers["content-encoding"]?.trim().toLowerCase();
  if (encoding && encoding !== "identity") delete headers["content-length"];
  const size = Number(headers["content-length"] ?? 0);
  if (!Number.isSafeInteger(size) || size < 0) {
    await response.body.cancel();
    throw failed();
  }
  return Object.assign(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), { headers, size });
}

const STILL_BRANDS = /^(hei[cxms]|hev[cxms]|mif1|msf1|avif|avis)$/;

/** The extension for what these first bytes hold, when they say. */
function extensionOf(head: Buffer, kind: PickedPhoto["kind"]) {
  const at = (from: number, to: number) => head.toString("latin1", from, to);
  const brand = at(4, 8) === "ftyp" ? at(8, 12) : undefined;
  if (kind === "video") {
    if (brand !== undefined && !STILL_BRANDS.test(brand)) return brand === "qt  " ? ".mov" : ".mp4";
    if (at(0, 4) === "\x1a\x45\xdf\xa3") return at(0, 64).includes("webm") ? ".webm" : ".mkv";
    return;
  }
  if (at(0, 3) === "\xff\xd8\xff") return ".jpg";
  if (at(0, 8) === "\x89PNG\r\n\x1a\n") return ".png";
  if (/^GIF8[79]a$/.test(at(0, 6))) return ".gif";
  if (at(0, 4) === "RIFF" && at(8, 12) === "WEBP") return ".webp";
  if (at(0, 2) === "BM" && head.length >= 18) return ".bmp";
  if (brand !== undefined && STILL_BRANDS.test(brand)) return /^avi/.test(brand) || /avi[fs]/.test(at(16, 32)) ? ".avif" : ".heic";
}

const SAME: Record<string, string> = { ".jpeg": ".jpg", ".m4v": ".mp4" };

/**
 * Google keeps a file's original name for the copy it sends, which can be in another format: an MP4 for a .MOV or
 * .AVI, a JPEG for a .HEIC. Scarlet reads and plays a file by its extension, so the name follows the bytes.
 */
export function deliveredName(name: string, kind: PickedPhoto["kind"], head: Buffer) {
  const actual = extensionOf(head, kind);
  if (!actual) return name;
  const given = extname(name);
  const ext = given.toLowerCase();
  if ((SAME[ext] ?? ext) === actual) return name;
  const stem = /^\.[a-z0-9]{1,7}$/.test(ext) && /[a-z]/.test(ext) ? name.slice(0, -given.length) : name;
  return stem + actual;
}
