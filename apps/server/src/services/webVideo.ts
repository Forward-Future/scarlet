/**
 * A video on the web, for B-roll: what it is, what is said in it and one part of it as a file. yt-dlp does the reading
 * and the downloading, outside the agent's sandbox as page capture is, and Scarlet's own ffmpeg cuts the part.
 */
import { randomUUID } from "node:crypto";
import { access, constants, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { rootCertificates } from "node:tls";
import { colorInputFilters, isAllowedPublicRequestUrl, JPEG_COLOR, resolveFfmpeg, resolveFfprobe, startPublicWebProxy } from "@scarlet/render";
import type { Ctx } from "../context.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { clip, humanDuration, logId } from "../logText.js";
import { FfmpegError, run } from "../render/ffmpeg.js";
import { assertDiskSpace, freeDiskBytes, isOutOfDiskError, minFreeBytes, outOfDiskError } from "./diskSpace.js";
import { fetchPublic, publicWebAddress } from "./publicWeb.js";
import { DOWNLOADERS, DownloaderTimeout, VideoDownloader } from "./videoDownloader.js";
import { fetchPreviewThumbnail, sanitizeSearchQuery } from "./webImage.js";

/** The longest part one call saves: a call is one shot of B-roll, and the whole part is held in memory on its way to the task folder. */
export const MAX_PART_SECONDS = 600;
/** How much of the captions one call returns. */
export const CAPTION_CHARS = 20_000;
/** How long a video's reading is kept: the addresses it holds for the picture and sound stop working within hours. */
const KEEP_MS = 30 * 60_000;
/** Per-socket inactivity timeout passed to yt-dlp (seconds) and ffmpeg input streams (microseconds). */
const SOCKET_TIMEOUT_SECONDS = 15;
const FFMPEG_INPUT_ARGS = "ffmpeg_i:-rw_timeout 20000000 -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 5";

/**
 * How long yt-dlp may take over a page, its captions or a search. The slowest that worked took 80 s (2026-12-21). One
 * that hung held its caller until that gave up, five minutes later (2026-12-24).
 */
const READ_TIMEOUT_MS = 120_000;

/** Bound one clip download so a stalled stream fails promptly instead of hanging until the caller disconnects. */
export function partTimeoutMs(seconds: number): number {
  return Math.min(150_000, Math.max(60_000, 45_000 + Math.round(seconds * 1_000)));
}

const runnable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);
const downloaders = new Map<string, Promise<VideoDownloader>>();

/** This library's yt-dlp: `YT_DLP_PATH` when it names a program, else Scarlet's own copy, which it keeps working. */
function downloader(ctx: Ctx): Promise<VideoDownloader> {
  const folder = join(ctx.paths.root, "tools");
  let tool = downloaders.get(folder);
  if (!tool) {
    downloaders.set(folder, tool = (async () => {
      const set = (ctx.options.env?.YT_DLP_PATH ?? process.env.YT_DLP_PATH)?.trim();
      return new VideoDownloader({ folder, pinned: DOWNLOADERS[`${process.platform}-${process.arch}`], log: ctx.log, shutdown: ctx.shutdown,
        own: set && isAbsolute(set) && await runnable(set) ? set : undefined });
    })());
  }
  return tool;
}

/**
 * What yt-dlp and the ffmpeg it runs need around them: a folder where ffmpeg and ffprobe go by those names, and the
 * certificates to check a site with. The ffmpeg Scarlet ships carries its own OpenSSL and no certificates: it refused
 * every https address until it was given some (2026-11-23).
 */
async function surroundings(ctx: Ctx): Promise<{ ffmpegDir: string; env: NodeJS.ProcessEnv }> {
  const folder = join(ctx.paths.root, "tools");
  await mkdir(folder, { recursive: true });
  const env = { ...process.env, ...ctx.options.env };
  if (!env.SSL_CERT_FILE) {
    const roots = join(folder, "roots.pem");
    const pem = `${rootCertificates.join("\n")}\n`;
    if ((await stat(roots).catch(() => undefined))?.size !== Buffer.byteLength(pem)) await writeFile(roots, pem);
    env.SSL_CERT_FILE = roots;
  }
  const programs = [["ffmpeg", resolveFfmpeg()], ["ffprobe", resolveFfprobe()]] as const;
  const named = (name: string, path: string) => basename(path).replace(/\.exe$/i, "") === name;
  if (programs.every(([name, path]) => named(name, path)) && dirname(programs[0][1]) === dirname(programs[1][1]) && isAbsolute(programs[0][1])) {
    return { ffmpegDir: dirname(programs[0][1]), env };
  }
  // A development build names them for the machine they run on (`ffmpeg-aarch64-apple-darwin`), and one found on the
  // PATH has no folder to give: yt-dlp finds the PATH's by itself.
  if (!programs.every(([, path]) => isAbsolute(path)) || process.platform === "win32") return { ffmpegDir: "", env };
  const links = join(folder, "ffmpeg");
  await mkdir(links, { recursive: true });
  for (const [name, path] of programs) {
    // Several reads start at once, and a yt-dlp already running may be about to use a link: one that names the program
    // stays, and another is replaced in one step, so the link is never missing and two reads never make it twice.
    const link = join(links, name);
    if (await readlink(link).catch(() => undefined) === path) continue;
    const made = `${link}.${randomUUID()}`;
    await symlink(path, made);
    await rename(made, link).catch(async error => {
      await rm(made, { force: true });
      throw error;
    });
  }
  return { ffmpegDir: links, env };
}

export const MAX_VIDEO_SEARCH_RESULTS = 8;
export const DEFAULT_VIDEO_SEARCH_RESULTS = 6;

/** One video returned by a keyword search. */
export interface WebVideoSearchResult {
  index: number;
  url: string;
  title: string;
  channel?: string;
  duration?: number;
  views?: number;
  uploaded?: string;
  thumbnailUrl?: string;
  thumbnail?: { mimeType: string; data: string };
}

/** What a site says about one video. */
export interface WebVideoAbout {
  url: string;
  title: string;
  channel?: string;
  /** Seconds. */
  duration?: number;
  /** The day it went up, as YYYY-MM-DD. */
  uploaded?: string;
  license?: string;
  width?: number;
  height?: number;
  chapters?: Array<{ start: number; end: number; title: string }>;
  description?: string;
}

interface CaptionLine { start: number; text: string }
interface Captions { language: string; automatic: boolean; lines: CaptionLine[] }
interface Reading { folder: string; info: string; about: WebVideoAbout; raw: Record<string, unknown>; at: number;
  /** This reading as `readings` keeps it, to forget it by. */
  kept?: Promise<Reading>;
  /** The captions being read or read, and the signal of the caller whose read it is. */
  captions?: { read: Promise<Captions | undefined>; signal: AbortSignal } }

const readings = new Map<string, Promise<Reading>>();
const parts = new Map<string, { folder: string; file: string; projectId: string }>();

function forget(reading: Promise<Reading>) {
  for (const [key, kept] of readings) if (kept === reading) readings.delete(key);
  void reading.then(r => letGo(r.folder), () => {});
}

/** The YouTube video a link names, however the link is written. A clip of one, or any other site's link, names none. */
export function youtubeVideoOf(link: string): string | undefined {
  let url: URL;
  try { url = new URL(link); } catch { return; }
  const host = url.hostname.replace(/^(?:www|m|music)\./, "");
  const id = host === "youtu.be" ? /^\/([^/]+)\/?$/.exec(url.pathname)?.[1]
    : host !== "youtube.com" ? undefined
    : url.pathname === "/watch" ? url.searchParams.get("v") ?? undefined
    : /^\/(?:shorts|embed|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  return id && YOUTUBE_ID_RE.test(id) ? id : undefined;
}

/**
 * Keep a reading under the address it gives for itself too. That is the address callers are told and ask with next,
 * so a shared link with its tracking or start time would otherwise have the same page read twice.
 */
function keepUnderOwnAddress(asked: string, own: string, reading: Promise<Reading>) {
  const id = youtubeVideoOf(asked);
  if (!id || own === asked || youtubeVideoOf(own) !== id || readings.get(asked) !== reading || readings.has(own)) return;
  readings.set(own, reading);
}

/** yt-dlp's own last word on why it stopped, without its prefix. Includes ffmpeg's underlying input error when yt-dlp reports only a bare exit code. */
function said(error: unknown): string {
  const text = error instanceof FfmpegError ? error.stderr : String((error as Error)?.message ?? error);
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  const line = lines.filter(l => l.startsWith("ERROR:")).pop();
  const base = (line ?? lines.at(-1) ?? "").replace(/^ERROR:\s*/, "").replace(/^\[[^\]]+\]\s*\S+:\s*/, "").slice(0, 400);
  if (/^ffmpeg exited with code \d+$/i.test(base)) {
    const detail = lines
      .filter(l => /^(?:Error opening input(?: files)?:|\[https?\b|Server returned\b)/i.test(l) || /(?:HTTP error \d+|Server returned [^\n]+|Operation timed out|Connection timed out|Connection reset)/i.test(l))
      .map(l => l.replace(/^\[[^\]]+\]\s*/, "").replace(/^Error opening input(?: files)?:\s*/i, "").replace(/\bhttps?:\/\/\S+/gi, "an address").trim())
      .filter(l => l && !/^an address\.?$/i.test(l))
      .pop();
    if (detail) return `${base} (${detail})`.slice(0, 400);
  }
  return base || "the site gave no reason";
}

const RETRYABLE_PART_ERROR = /(?:ffmpeg exited with code 8\b|HTTP (?:error|Error) (?:403|5\d\d)\b|Server returned (?:403|5\d\d)\b|Operation timed out|Connection timed out|Connection reset)/i;

/** yt-dlp's reason for the log, without any address it names: a query can carry a token. */
const reasonForLog = (error: unknown) => clip(said(error).replace(/\bhttps?:\/\/\S+/gi, "an address"));
const took = (began: number) => humanDuration(performance.now() - began);
const PYINSTALLER_EXTRACT_ERROR = /\[PYI-\d+:ERROR\]|Failed to extract entry/i;
const WEB_VIDEO_READ_MIN_FREE_BYTES = 64 * 1024 * 1024;
const WEB_VIDEO_PART_MIN_FREE_BYTES = 128 * 1024 * 1024;

/** Turn a yt-dlp failure into HTTP 507 when it failed from a full temp/library drive, 504 when its time was up, else 502 video_failed. */
async function classifyYtDlpError(ctx: Ctx, error: Error, fallback: string, what: string): Promise<HttpError> {
  if (error instanceof DownloaderTimeout) return new HttpError(504, "video_timeout", fallback);
  if (isOutOfDiskError(error)) return outOfDiskError(what);
  const raw = error instanceof FfmpegError ? `${error.stderr}\n${error.message}` : error.message;
  if (PYINSTALLER_EXTRACT_ERROR.test(raw)) {
    const free = await freeDiskBytes(tmpdir());
    const threshold = Math.max(256 * 1024 * 1024, minFreeBytes(WEB_VIDEO_PART_MIN_FREE_BYTES, ctx.options.env));
    if (free !== undefined && free < threshold) return outOfDiskError(what);
  }
  return new HttpError(502, "video_failed", fallback);
}

async function ytDlp(
  ctx: Ctx,
  args: string[],
  signal: AbortSignal,
  around?: Awaited<ReturnType<typeof surroundings>>,
  opts: { playlist?: boolean; limitMs?: number } = {},
): Promise<Buffer> {
  const { ffmpegDir, env } = around ?? await surroundings(ctx);
  const proxy = await startPublicWebProxy();
  const proxiedEnv: NodeJS.ProcessEnv = {
    ...env,
    HTTP_PROXY: proxy.url,
    HTTPS_PROXY: proxy.url,
    http_proxy: proxy.url,
    https_proxy: proxy.url,
    NO_PROXY: "",
    no_proxy: "",
  };
  delete proxiedEnv.ALL_PROXY;
  delete proxiedEnv.all_proxy;
  try {
    return await (await downloader(ctx)).run(
      [
        "--ignore-config",
        ...(opts.playlist ? [] : ["--no-playlist"]),
        "--no-warnings",
        "--no-progress",
        "--socket-timeout",
        String(SOCKET_TIMEOUT_SECONDS),
        "--proxy",
        proxy.url,
        ...(ffmpegDir ? ["--ffmpeg-location", ffmpegDir] : []),
        ...args,
      ],
      { signal, env: proxiedEnv, limitMs: opts.limitMs },
    );
  } finally {
    await proxy.close();
  }
}

const text = (value: unknown, max: number) => typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;

function about(raw: Record<string, unknown>, asked: string): WebVideoAbout {
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(String(raw.upload_date ?? ""));
  const chapters = Array.isArray(raw.chapters) ? (raw.chapters as Array<Record<string, unknown>>).flatMap(c => {
    const start = number(c.start_time), end = number(c.end_time), title = text(c.title, 200);
    return start !== undefined && end !== undefined && title ? [{ start, end, title }] : [];
  }) : [];
  return {
    url: text(raw.webpage_url, 2048) ?? asked,
    title: text(raw.title, 300) ?? "Untitled",
    channel: text(raw.channel, 200) ?? text(raw.uploader, 200),
    duration: number(raw.duration),
    uploaded: day ? `${day[1]}-${day[2]}-${day[3]}` : undefined,
    license: text(raw.license, 200),
    width: number(raw.width),
    height: number(raw.height),
    ...(chapters.length && { chapters }),
    description: text(raw.description, 2000),
  };
}

/** Every address a reading would fetch from is on the public web: a site's page can point anywhere. */
async function publicOnly(raw: Record<string, unknown>) {
  const hosts = new Map<string, string>();
  const note = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    if (!/^https?:/i.test(value)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(value)) throw badRequest("bad_url", "Only public pages on the web can be captured.");
      return;
    }
    try { const url = new URL(value); if (!hosts.has(url.host)) hosts.set(url.host, url.origin); } catch { /* not an address */ }
  };
  note(raw.webpage_url); note(raw.url); note(raw.manifest_url);
  for (const list of [raw.formats, raw.requested_formats, raw.thumbnails]) {
    if (Array.isArray(list)) for (const f of list as Array<Record<string, unknown>>) { note(f?.url); note(f?.manifest_url); }
  }
  for (const group of [raw.subtitles, raw.automatic_captions, raw.requested_subtitles]) {
    if (!group || typeof group !== "object") continue;
    for (const entries of Object.values(group as Record<string, unknown>)) {
      if (Array.isArray(entries)) {
        for (const entry of entries as Array<Record<string, unknown>>) note(entry?.url);
      } else if (entries && typeof entries === "object") {
        note((entries as Record<string, unknown>).url);
      }
    }
  }
  for (const origin of hosts.values()) await publicWebAddress(origin);
}

/** Read one video's page: what it is, and where its picture, sound and captions are. Kept a while, so its parts skip the reading. */
function read(ctx: Ctx, url: string, signal: AbortSignal): Promise<Reading> {
  const known = readings.get(url);
  if (known) {
    return known.then(r => Date.now() - r.at < KEEP_MS ? r : (forget(known), read(ctx, url, signal)),
      (error: unknown) => {
        // A caller who waited for a page that never came has waited long enough.
        if (error instanceof HttpError && error.code === "video_timeout") throw error;
        if (readings.get(url) === known) readings.delete(url);
        return read(ctx, url, signal);
      });
  }
  const reading = (async (): Promise<Reading> => {
    const began = performance.now();
    await assertDiskSpace(tmpdir(), WEB_VIDEO_READ_MIN_FREE_BYTES, "read this web video", ctx.options.env);
    const folder = await mkdtemp(join(tmpdir(), "scarlet-web-video-"));
    try {
      const out = await ytDlp(ctx, ["-J", "--", url], signal, undefined, { limitMs: READ_TIMEOUT_MS }).catch(async (error: Error) => {
        if (signal.aborted) throw error;
        ctx.log(`[web-video] couldn't read a video's page after ${took(began)}: ${reasonForLog(error)}`);
        throw await classifyYtDlpError(ctx, error, `Couldn't read that video: ${said(error)}`, "read this web video");
      });
      const raw = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
      if (raw._type === "playlist") throw badRequest("bad_url", "That address is a list of videos. Give the address of one video.");
      if (raw.is_live === true) throw badRequest("bad_url", "That video is live. Only a finished video can be used.");
      await publicOnly(raw);
      const info = join(folder, "info.json");
      await writeFile(info, out);
      const read = about(raw, url);
      ctx.log(`[web-video] read a video's page in ${took(began)}: ${read.duration ? `${Math.round(read.duration)} s long` : "length unknown"}`);
      return { folder, info, about: read, raw, at: Date.now() };
    } catch (error) {
      await letGo(folder);
      if (isOutOfDiskError(error) && !(error instanceof HttpError)) throw outOfDiskError("read this web video");
      throw error;
    }
  })();
  readings.set(url, reading);
  reading.then(r => { r.kept = reading; keepUnderOwnAddress(url, r.about.url, reading); }, () => { if (readings.get(url) === reading) readings.delete(url); });
  // Old readings go as new ones come: each holds only a page's worth of text.
  for (const old of [...new Set(readings.values())].slice(0, -16)) forget(old);
  return reading;
}

export async function aboutWebVideo(ctx: Ctx, raw: string, signal: AbortSignal): Promise<WebVideoAbout> {
  return (await read(ctx, await publicWebAddress(raw), signal)).about;
}

const CAPTION_LANG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/** The captions to read: the uploader's own in the video's language, else the site's automatic ones in it. */
export function captionTrack(raw: Record<string, unknown>): { language: string; automatic: boolean } | undefined {
  const spoken = text(raw.language, 20) ?? "en";
  const pick = (tracks: unknown, names: string[]) => {
    const have = tracks && typeof tracks === "object"
      ? Object.keys(tracks).filter(k => k !== "live_chat" && CAPTION_LANG_RE.test(k))
      : [];
    for (const name of names) {
      const found = have.find(k => k === name) ?? have.find(k => k.startsWith(`${name}-`));
      if (found) return found;
    }
    return have;
  };
  const own = pick(raw.subtitles, [spoken, "en"]);
  if (typeof own === "string") return { language: own, automatic: false };
  const auto = pick(raw.automatic_captions, [`${spoken}-orig`, spoken, "en-orig", "en"]);
  if (typeof auto === "string") return { language: auto, automatic: true };
  // Captions in another language still say where things are.
  return own[0] ? { language: own[0], automatic: false } : undefined;
}

const seconds = (stamp: string) => stamp.split(":").reduce((sum, part) => sum * 60 + Number(part.replace(",", ".")), 0);

/** Captions as lines with the second each starts on, from the two forms sites give: YouTube's JSON and WebVTT. */
export function captionLines(file: string, body: string): CaptionLine[] {
  const lines: CaptionLine[] = [];
  const add = (start: number, said: string) => {
    const words = said.replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
    // A rolling caption repeats the line before it.
    if (words && Number.isFinite(start) && lines.at(-1)?.text !== words) lines.push({ start: Math.round(start * 10) / 10, text: words });
  };
  if (file.endsWith(".json3")) {
    const events = (JSON.parse(body) as { events?: Array<{ tStartMs?: number; segs?: Array<{ utf8?: string }> }> }).events ?? [];
    for (const event of events) add((event.tStartMs ?? NaN) / 1000, (event.segs ?? []).map(s => s.utf8 ?? "").join(""));
    return lines;
  }
  for (const cue of body.replace(/\r/g, "").split(/\n\n+/)) {
    const rows = cue.split("\n");
    const at = rows.findIndex(row => row.includes("-->"));
    const start = at >= 0 ? /^(\d+(?::\d+){1,2}[.,]\d+)/.exec(rows[at]!.trim())?.[1] : undefined;
    if (start) add(seconds(start), rows.slice(at + 1).join(" "));
  }
  return lines;
}

async function readCaptions(ctx: Ctx, reading: Reading, signal: AbortSignal): Promise<Captions | undefined> {
  const track = captionTrack(reading.raw);
  if (!track || !CAPTION_LANG_RE.test(track.language)) { ctx.log("[web-video] the video has no captions to read"); return; }
  const began = performance.now();
  await ytDlp(ctx, ["--load-info-json", reading.info, "--skip-download", track.automatic ? "--write-auto-subs" : "--write-subs",
    "--sub-langs", track.language, "--sub-format", "json3/vtt/best", "-o", join(reading.folder, "captions")], signal, undefined, { limitMs: READ_TIMEOUT_MS }).catch(async (error: Error) => {
    if (signal.aborted) throw error;
    ctx.log(`[web-video] couldn't read captions after ${took(began)}: ${reasonForLog(error)}`);
    throw await classifyYtDlpError(ctx, error, `Couldn't read that video's captions: ${said(error)}`, "read that video's captions");
  });
  const file = (await readdir(reading.folder)).find(name => name.startsWith("captions.") && /\.(json3|vtt)$/.test(name));
  const kind = `${clip(track.language, 20)}${track.automatic ? ", automatic" : ""}`;
  if (!file) {
    ctx.log(`[web-video] the site gave no caption file (${kind}) after ${took(began)}`);
    return { ...track, lines: [] };
  }
  const lines = captionLines(file, await readFile(join(reading.folder, file), "utf8"));
  ctx.log(`[web-video] read ${lines.length} caption lines (${kind}) in ${took(began)}`);
  return { ...track, lines };
}

/**
 * A video's captions, read once for everyone who asks at the same time. The read runs for the caller who started it,
 * so one that caller gave up on is read again for a caller who still wants it, as a shared reading of the page is.
 */
async function captionsOf(ctx: Ctx, reading: Reading, signal: AbortSignal): Promise<Captions | undefined> {
  for (;;) {
    const shared = reading.captions ?? { read: readCaptions(ctx, reading, signal), signal };
    if (!reading.captions) {
      reading.captions = shared;
      shared.read.catch(() => { if (reading.captions === shared) reading.captions = undefined; });
    }
    try {
      const captions = await shared.read;
      if (captions && !captions.lines.length && reading.captions === shared) reading.captions = undefined;
      return captions;
    } catch (error) {
      if (shared.signal === signal || signal.aborted || !shared.signal.aborted) throw error;
      if (reading.captions === shared) reading.captions = undefined;
    }
  }
}

/**
 * What is said in a video, from a second on: the site's captions as lines of `seconds words`, as much as one call
 * holds, and where to read on when there is more. None for a video the site has no captions for.
 */
export async function webVideoCaptions(ctx: Ctx, raw: string, from: number, signal: AbortSignal) {
  const reading = await read(ctx, await publicWebAddress(raw), signal);
  const captions = await captionsOf(ctx, reading, signal);
  if (!captions) return;
  const rest = captions.lines.filter(line => line.start >= from);
  let size = 0;
  const shown = rest.findIndex(line => (size += String(line.start).length + line.text.length + 2) > CAPTION_CHARS);
  const lines = shown < 0 ? rest : rest.slice(0, Math.max(1, shown));
  return { language: captions.language, automatic: captions.automatic, text: lines.map(line => `${line.start} ${line.text}`).join("\n"),
    ...(!captions.lines.length && { warning: "The site listed captions but returned no readable lines. A later request can try again." }),
    ...(lines.length < rest.length && { next: rest[lines.length]!.start }) };
}

/**
 * Save one part of a video: cut exactly at the seconds asked, as H.264 and AAC in an MP4, which every tool here reads,
 * with a picture from its middle to show where it came from. The file waits for `readWebVideoPart`.
 */
export async function saveWebVideoPart(
  ctx: Ctx,
  projectId: string,
  raw: string,
  range: { from: number; to: number; height: number },
  signal: AbortSignal,
  opts: { timeoutMs?: number } = {},
) {
  const url = await publicWebAddress(raw);
  let wasCached = readings.has(url);
  let reading = await read(ctx, url, signal);
  const length = reading.about.duration;
  const to = length ? Math.min(range.to, length) : range.to;
  if (!(to > range.from)) throw badRequest("bad_range", length ? `That part is past the video's end: it is ${length} seconds long.` : "`to` comes after `from`.");
  if (to - range.from > MAX_PART_SECONDS) throw badRequest("bad_range", `One call saves up to ${MAX_PART_SECONDS / 60} minutes. Ask for a shorter part, or for the parts one at a time.`);
  await assertDiskSpace(tmpdir(), WEB_VIDEO_PART_MIN_FREE_BYTES, "download this web video", ctx.options.env);
  const began = performance.now();
  const timeoutMs = opts.timeoutMs ?? partTimeoutMs(to - range.from);
  const deadline = AbortSignal.timeout(timeoutMs);
  const attemptSignal = AbortSignal.any([signal, deadline]);
  // Only the reading this part used: another part that failed on it may be downloading from a newer one by now.
  const forgetReading = () => { if (reading.kept) forget(reading.kept); };
  const timedOutError = () => {
    forgetReading();
    ctx.log(`[web-video] timed out downloading a ${Math.round(to - range.from)} s part for ${logId(projectId)} after ${took(began)}`);
    return new HttpError(504, "video_timeout", `Downloading that part timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} s. Try a shorter stretch, a lower resolution, or a different video.`);
  };
  const around = await surroundings(ctx);
  let folder = "";
  let file = "";
  let probed: { streams?: Array<{ width?: number; height?: number }>; format?: { duration?: string } } | undefined;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      folder = await mkdtemp(join(tmpdir(), "scarlet-web-video-part-"));
      try {
        await ytDlp(ctx, ["--load-info-json", reading.info, "--downloader-args", FFMPEG_INPUT_ARGS,
          "--download-sections", `*${range.from}-${to}`, "--force-keyframes-at-cuts",
          "-S", `res:${range.height},vcodec:h264,acodec:aac`, "--merge-output-format", "mp4",
          "-o", join(folder, "part.%(ext)s")], attemptSignal, around);
      } catch (error) {
        if (signal.aborted) throw error;
        if (deadline.aborted) throw timedOutError();
        const err = error instanceof Error ? error : new Error(String(error));
        const rawText = err instanceof FfmpegError ? `${err.stderr}\n${err.message}` : err.message;
        // Signed stream URLs from cached or transient edge readings can return 403/exit code 8; refresh once.
        forgetReading();
        if (attempt === 0 && !isOutOfDiskError(err) && (wasCached || RETRYABLE_PART_ERROR.test(rawText))) {
          ctx.log(`[web-video] retrying ${Math.round(to - range.from)} s part for ${logId(projectId)} with a fresh reading after ${took(began)}: ${reasonForLog(err)}`);
          await letGo(folder);
          folder = "";
          wasCached = false;
          reading = await read(ctx, url, attemptSignal).catch(readErr => {
            if (deadline.aborted && !signal.aborted) throw timedOutError();
            throw readErr;
          });
          continue;
        }
        ctx.log(`[web-video] couldn't download a ${Math.round(to - range.from)} s part for ${logId(projectId)} after ${took(began)}: ${reasonForLog(err)}`);
        throw await classifyYtDlpError(ctx, err, `Couldn't download that part: ${said(err)}`, "download this web video");
      }
      const name = (await readdir(folder)).find(n => n.startsWith("part.") && !n.endsWith(".part"));
      if (!name) {
        ctx.log(`[web-video] yt-dlp finished without a file for ${logId(projectId)} after ${took(began)}`);
        throw new HttpError(502, "video_failed", "The site gave no video for that part.");
      }
      file = join(folder, name);
      probed = JSON.parse((await run(resolveFfprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration",
        "-of", "json", file], { signal: attemptSignal })).toString("utf8")) as { streams?: Array<{ width?: number; height?: number }>; format?: { duration?: string } };
      if (!probed.streams?.[0]?.width || !probed.streams[0].height) {
        forgetReading();
        if (attempt === 0 && wasCached && !deadline.aborted) {
          ctx.log(`[web-video] retrying ${Math.round(to - range.from)} s part for ${logId(projectId)}: cached reading produced no video track`);
          await letGo(folder);
          folder = "";
          wasCached = false;
          reading = await read(ctx, url, attemptSignal).catch(readErr => {
            if (deadline.aborted && !signal.aborted) throw timedOutError();
            throw readErr;
          });
          continue;
        }
        throw new HttpError(502, "video_failed", "The downloaded part contained no readable video track.");
      }
      break;
    }
    const duration = Number(probed?.format?.duration) || to - range.from;
    const filters = [...await colorInputFilters(file, { signal: attemptSignal }), "scale=960:-2:force_original_aspect_ratio=decrease", JPEG_COLOR];
    // The part is still usable without its picture: the call returns it with none.
    const poster = await run(resolveFfmpeg(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-ss", String(duration / 2), "-i", file, "-frames:v", "1",
      "-vf", filters.join(","), "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], { signal: attemptSignal }).catch((error: unknown) => {
      // ffmpeg names its input in what it says: the part's working folder is left out.
      const text = error instanceof FfmpegError ? error.stderr || error.message : error instanceof Error ? error.message : String(error);
      if (!attemptSignal.aborted) ctx.log(`[web-video] couldn't take a picture from a part for ${logId(projectId)}: ${clip(text.split(folder).join("<part>"))}`);
      return undefined;
    });
    signal.throwIfAborted();
    if (deadline.aborted) throw timedOutError();
    const size = (await stat(file)).size;
    const id = randomUUID();
    parts.set(id, { folder, file, projectId });
    // A part nobody came for doesn't stay on the disk.
    setTimeout(() => { if (parts.delete(id)) void letGo(folder); }, KEEP_MS).unref();
    ctx.log(`[web-video] saved a ${Math.round(duration)} s part for ${logId(projectId)} (${size} bytes, ${probed?.streams?.[0]?.height ?? "?"}p) in ${took(began)}`);
    return { about: reading.about, part: { id, from: range.from, to, duration: Math.round(duration * 1000) / 1000, width: probed?.streams?.[0]?.width, height: probed?.streams?.[0]?.height,
      size, ...(poster?.length && { poster: poster.toString("base64") }) } };
  } catch (error) {
    if (folder) await letGo(folder);
    if (deadline.aborted && !signal.aborted && !(error instanceof HttpError)) throw timedOutError();
    if (isOutOfDiskError(error) && !(error instanceof HttpError)) throw outOfDiskError("download this web video");
    throw error;
  }
}

/** Remove a reading's or a part's folder. One that can't be (Windows refuses while anything holds its file) stays for the system to clear. */
const letGo = (folder: string) => rm(folder, { recursive: true, force: true }).catch(() => {});

/** A saved part's bytes, once: it leaves the engine as it is read. */
export async function readWebVideoPart(projectId: string, id: string): Promise<Buffer> {
  const part = parts.get(id);
  if (!part || part.projectId !== projectId) throw notFound("video part");
  parts.delete(id);
  try { return await readFile(part.file); } finally { await letGo(part.folder); }
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function pickSearchThumbnail(entry: Record<string, unknown>): string | undefined {
  const candidates: Array<{ url: string; width?: number }> = [];
  if (Array.isArray(entry.thumbnails)) {
    for (const item of entry.thumbnails as Array<Record<string, unknown>>) {
      const url = text(item?.url, 2048);
      if (url && isAllowedPublicRequestUrl(url)) candidates.push({ url, width: number(item?.width) });
    }
  }
  const single = text(entry.thumbnail, 2048);
  if (single && isAllowedPublicRequestUrl(single) && !candidates.some(c => c.url === single)) {
    candidates.push({ url: single });
  }
  if (!candidates.length) return undefined;
  const medium = candidates
    .filter(c => c.width !== undefined && c.width >= 300 && c.width <= 640)
    .sort((a, b) => Math.abs((a.width ?? 360) - 360) - Math.abs((b.width ?? 360) - 360));
  if (medium.length) return medium[0]!.url;
  const sized = candidates
    .filter(c => c.width !== undefined && c.width > 0)
    .sort((a, b) => Math.abs((a.width ?? 360) - 360) - Math.abs((b.width ?? 360) - 360));
  return sized[0]?.url ?? candidates[0]!.url;
}

/**
 * Search public videos by keyword via yt-dlp (`--flat-playlist` over `ytsearch<N>:`), filtering out live streams and
 * optionally fetching small preview thumbnails through Scarlet's public-web fetcher.
 */
export async function searchWebVideos(
  ctx: Ctx,
  opts: { query: string; limit?: number; thumbnails?: boolean },
  signal: AbortSignal,
): Promise<{ query: string; results: WebVideoSearchResult[] }> {
  const query = sanitizeSearchQuery(opts.query);
  const limit = Math.max(1, Math.min(MAX_VIDEO_SEARCH_RESULTS, Math.round(opts.limit ?? DEFAULT_VIDEO_SEARCH_RESULTS)));
  const fetchCount = Math.min(12, limit + 3);
  const began = performance.now();
  await assertDiskSpace(tmpdir(), WEB_VIDEO_READ_MIN_FREE_BYTES, "search web videos", ctx.options.env);

  const out = await ytDlp(
    ctx,
    ["--flat-playlist", "-J", "--", `ytsearch${fetchCount}:${query}`],
    signal,
    undefined,
    { playlist: true, limitMs: READ_TIMEOUT_MS },
  ).catch(async (error: Error) => {
    if (signal.aborted) throw error;
    ctx.log(`[web-video] search failed after ${took(began)}: ${reasonForLog(error)}`);
    throw await classifyYtDlpError(ctx, error, `Couldn't search videos: ${said(error)}`, "search web videos");
  });

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(out.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new HttpError(502, "video_failed", "Video search returned an unreadable response.");
  }

  if (!Array.isArray(raw?.entries)) throw new HttpError(502, "video_failed", "Video search returned no results list.");
  const entries = raw.entries as Array<Record<string, unknown>>;
  const items: Array<Omit<WebVideoSearchResult, "index" | "thumbnail">> = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const liveStatus = text(entry.live_status, 40);
    if (entry.is_live === true || liveStatus === "is_live" || liveStatus === "is_upcoming") continue;
    let url = text(entry.webpage_url, 2048) ?? text(entry.url, 2048);
    if (!url || !/^https?:\/\//i.test(url)) {
      const id = text(entry.id, 64) ?? url;
      if (id && YOUTUBE_ID_RE.test(id)) url = `https://www.youtube.com/watch?v=${id}`;
      else continue;
    }
    if (!isAllowedPublicRequestUrl(url)) continue;
    const title = text(entry.title, 300);
    if (!title) continue;
    const day = /^(\d{4})(\d{2})(\d{2})$/.exec(String(entry.upload_date ?? ""));
    const channel = text(entry.channel, 200) ?? text(entry.uploader, 200);
    const duration = number(entry.duration);
    const views = number(entry.view_count);
    const thumbnailUrl = pickSearchThumbnail(entry);
    items.push({
      url,
      title,
      ...(channel && { channel }),
      ...(duration !== undefined && duration > 0 && { duration }),
      ...(views !== undefined && { views }),
      ...(day && { uploaded: `${day[1]}-${day[2]}-${day[3]}` }),
      ...(thumbnailUrl && { thumbnailUrl }),
    });
    if (items.length >= limit) break;
  }

  const fetcher = ctx.options.webSearch?.fetchPublic ?? fetchPublic;
  const thumbs = opts.thumbnails !== false
    ? await Promise.all(items.map(item => fetchPreviewThumbnail(fetcher, item.thumbnailUrl, signal)))
    : items.map(() => undefined);

  signal.throwIfAborted();
  const results: WebVideoSearchResult[] = items.map((item, idx) => ({
    index: idx + 1,
    ...item,
    ...(thumbs[idx] && { thumbnail: thumbs[idx] }),
  }));

  ctx.log(`[web-video] found ${results.length} video(s) for ${JSON.stringify(clip(query, 60))} in ${took(began)}`);
  return { query, results };
}
