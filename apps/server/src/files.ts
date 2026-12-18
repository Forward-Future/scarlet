import { createReadStream, statSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { SeekableGraphic } from "@scarlet/render";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { badRequest, HttpError } from "./errors.js";
import { requestLogId } from "./logText.js";

const fileLogs = new WeakMap<Request, { log: (line: string) => void; route: () => string }>();

/** Install the request's diagnostic sink before a route opens a file. */
export function startFileLog(req: Request, log: (line: string) => void, route: () => string) {
  fileLogs.set(req, { log, route });
}

function logFileTransfer(req: Request, stream: Readable, status: number, start: number, end: number, count: () => number, renderId?: string) {
  const context = fileLogs.get(req);
  if (!context) return;
  const started = performance.now();
  const download = req.headers.get("x-scarlet-download") === "1";
  const expected = end - start + 1;
  let failure: string | undefined;
  stream.once("error", (error: NodeJS.ErrnoException) => {
    if (error.name === "AbortError" || error.code === "ERR_STREAM_PREMATURE_CLOSE" && req.signal.aborted) return;
    failure = error.code && /^[A-Z][A-Z0-9_]{1,39}$/.test(error.code) ? error.code : "READ_ERROR";
  });
  stream.once("close", () => {
    const elapsedMs = Math.round(performance.now() - started);
    const readBytes = count();
    const outcome = failure ? "failed" : !stream.readableEnded ? "cancelled" : readBytes !== expected ? "truncated" : "finished";
    // A fast successful range or abandoned scrub is routine. Always keep faults and explicit downloads.
    if (!download && elapsedMs < 1000 && (outcome === "finished" || outcome === "cancelled")) return;
    const parts = new URL(req.url).pathname.split("/");
    const fields = [["project", /^prj_[a-z0-9]{12}$/], ["media", /^med_[a-z0-9]{12}$/], ["render", /^rnd_[a-z0-9]{12}$/]] as const;
    const ids = fields.map(([key, pattern]) => {
      const id = key === "render" && renderId && pattern.test(renderId) ? renderId : parts.find(part => pattern.test(part));
      return id ? ` ${key}=${id}` : "";
    }).join("");
    context.log(`[transfer] file-read request=${requestLogId(req)} route=${context.route()} status=${status} outcome=${outcome}`
      + ` startByte=${start} endByte=${end} readBytes=${readBytes} expectedBytes=${expected} elapsedMs=${elapsedMs}${ids}${failure ? ` code=${failure}` : ""}`);
  });
}

const TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".flac": "audio/flac",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".otio": "application/json",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};

export function contentTypeFor(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

/** Offer only a probed audio/video stream served with its matching media type. */
export function originalPlaybackType(path: string, kind: string, videoCodec?: string, audioCodec?: string): string | undefined {
  const type = contentTypeFor(path);
  if ((kind !== "video" && kind !== "audio") || !type.startsWith(`${kind}/`)) return undefined;
  if (!["video/mp4", "video/quicktime", "audio/mp4", "video/webm"].includes(type)) return type;
  const codecs: Record<string, string> = { h264: "avc1", hevc: "hvc1", av1: "av01", aac: "mp4a.40.2", ac3: "ac-3", eac3: "ec-3" };
  const streams = [videoCodec, audioCodec].filter((c): c is string => !!c);
  return streams.length ? `${type}; codecs="${streams.map(c => codecs[c] ?? c).join(",")}"` : undefined;
}

/** Original uploads are untrusted even after a successful media probe. */
export function serveOriginal(req: Request, path: string, opts: { contentType?: string; cacheControl?: string; downloadName?: string } = {}): Response {
  const type = opts.contentType ?? contentTypeFor(path);
  const passive = type.startsWith("audio/") || type.startsWith("video/") ||
    ["image/jpeg", "image/png", "image/gif", "image/webp", "image/x-icon"].includes(type);
  const response = serveFile(req, path, {
    contentType: passive ? type : "application/octet-stream",
    cacheControl: opts.cacheControl,
  });
  return secureOriginal(response, passive, opts.downloadName);
}

function secureOriginal(response: Response, passive: boolean, name?: string) {
  response.headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  response.headers.set("X-Content-Type-Options", "nosniff");
  if (!passive) response.headers.set("Content-Disposition", attachment(name));
  return response;
}

/** `attachment`, with the file's own name when there is one (plain ASCII fallback, then the exact UTF-8 name). */
function attachment(name?: string): string {
  if (!name) return "attachment";
  const plain = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\/]/g, "_");
  const exact = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${exact}`;
}

/**
 * A file's bytes, opened only when the first of them is read. A stream opens its file at once, and one that can't
 * before anything listens to it stops the engine.
 */
export async function* fileBytes(path: string): AsyncGenerator<Buffer> {
  try {
    yield* createReadStream(path) as AsyncIterable<Buffer>;
  } catch {
    throw badRequest("file_unreadable", "Scarlet can’t read this file. Check its permissions, and that it isn’t open in another app.");
  }
}

interface ServeOptions {
  contentType?: string;
  cacheControl?: string;
  renderId?: string;
}

/** Serve a file with HTTP Range support (single range), 404 when missing. */
export function serveFile(req: Request, path: string, opts: ServeOptions = {}): Response {
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error("not a file");
    size = st.size;
  } catch {
    throw new HttpError(404, "not_found", "file not found");
  }
  const selection = fileRange(req, size, opts.contentType ?? contentTypeFor(path), opts.cacheControl);
  if (selection instanceof Response) return selection;
  const { start, end, range } = selection;
  // Native Save consumes the entire file. Use larger reads for that transfer
  // while keeping range requests and abandoned playback seeks inexpensive.
  const wholeDownload = !range && size >= 1024 * 1024 && req.headers.get("x-scarlet-download") === "1";
  const stream = createReadStream(path, { start, end, highWaterMark: wholeDownload ? 1024 * 1024 : undefined });
  return streamResponse(req, stream, selection, () => stream.bytesRead, opts.renderId);
}

interface FileRange {
  status: number;
  headers: Headers;
  start: number;
  end: number;
  range: string | null;
}

function fileRange(req: Request, size: number, type: string, cacheControl?: string): Response | FileRange {
  const headers = new Headers({
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": cacheControl ?? "private, max-age=0",
  });

  const range = req.headers.get("range");
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (m[1] === "" && m[2] === "")) {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    if (m[1] === "") {
      const suffix = Math.min(size, Number(m[2]));
      start = size - suffix;
    } else {
      start = Number(m[1]);
      if (m[2] !== "") end = Math.min(end, Number(m[2]));
    }
    if (start > end || start >= size) {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    status = 206;
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  headers.set("Content-Length", String(end - start + 1));
  if (req.method === "HEAD") return new Response(null, { status, headers });
  if (size === 0) return new Response(new Uint8Array(0), { status, headers });
  return { status, headers, start, end, range };
}

function streamResponse(req: Request, stream: Readable, { status, headers, start, end }: FileRange, count: () => number, renderId?: string) {
  logFileTransfer(req, stream, status, start, end, count, renderId);
  const body = Readable.toWeb(stream, { strategy: new ByteLengthQueuingStrategy({ highWaterMark: stream.readableHighWaterMark }) });
  return new Response(body as ReadableStream, { status, headers });
}

/** Stream the same descriptor the caller verified. Reopening the path could serve a replacement file. */
export function serveOpenVideo(req: Request, file: FileHandle, size: number): Response {
  const selection = fileRange(req, size, "video/mp4", "private, no-store");
  if (selection instanceof Response) {
    void file.close().catch(() => {});
    return selection;
  }
  const { start, end } = selection;
  const stream = file.createReadStream({ start, end, highWaterMark: 1024 * 1024, signal: req.signal });
  return streamResponse(req, stream, selection, () => stream.bytesRead);
}

/** Byte ranges always address the original movie. The archive stays packed even on a full download. */
export async function servePackedGraphic(req: Request, graphic: SeekableGraphic): Promise<Response> {
  let streaming = false;
  try {
    const selection = fileRange(req, graphic.size, "video/quicktime");
    if (selection instanceof Response) return secureOriginal(selection, true);
    const { start, end } = selection;
    let bytes = 0;
    async function* chunks() {
      for await (const chunk of graphic.stream(start, end + 1, req.signal)) {
        bytes += chunk.length;
        yield chunk;
      }
    }
    const stream = Readable.from(chunks(), { objectMode: false, signal: req.signal });
    // Also runs when a request is cancelled before the iterator's first pull.
    stream.once("close", () => { void graphic.close().catch(() => {}); });
    const response = streamResponse(req, stream, selection, () => bytes);
    streaming = true;
    return secureOriginal(response, true);
  } finally {
    if (!streaming) await graphic.close();
  }
}
