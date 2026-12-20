/**
 * Download a public sound file for the project, or read which sound files a public page links to and what it says of
 * their license, through Scarlet's public-web fetcher: a sandboxed run has no network of its own.
 */
import type { Ctx } from "../context.js";
import { badRequest, HttpError } from "../errors.js";
import { humanDuration } from "../logText.js";
import { fetchPublic } from "./publicWeb.js";

/** About six minutes of uncompressed stereo at 48 kHz. */
const MAX_BYTES = 64 * 1024 * 1024;
/** The whole fetch, inside the shortest wait a harness allows a tool (120 s). */
const TOTAL_MS = 90_000;
const IDLE_MS = 20_000;
/** A page is read this far. */
const PAGE_CHARS = 4_000_000;
const MAX_LINKS = 30;

export interface WebSoundFile {
  url: string;
  mimeType: string;
  ext: string;
  size: number;
  data: string;
}

export interface WebSoundPage {
  page: string;
  title?: string;
  /** Sound files the page links to, the ones it plays first. */
  files: string[];
  /** How many more it links to. */
  more?: number;
  /** License pages it links to. */
  licenses: string[];
  /** What it says around the word "license". */
  licenseText: string[];
}

/** The sound file these bytes are, by how they begin: a server's word for a file's type is often wrong. */
export function soundType(body: Buffer, contentType: string): { mimeType: string; ext: string } | undefined {
  const at = (from: number, to: number) => body.toString("latin1", from, to);
  const [a = 0, b = 0] = body;
  if (at(0, 3) === "ID3") return { mimeType: "audio/mpeg", ext: ".mp3" };
  if ((at(0, 4) === "RIFF" || at(0, 4) === "RF64") && at(8, 12) === "WAVE") return { mimeType: "audio/wav", ext: ".wav" };
  if (at(0, 4) === "fLaC") return { mimeType: "audio/flac", ext: ".flac" };
  if (at(0, 4) === "FORM" && /^AIF[FC]$/.test(at(8, 12))) return { mimeType: "audio/aiff", ext: ".aiff" };
  if (at(0, 4) === "caff") return { mimeType: "audio/x-caf", ext: ".caf" };
  if (at(0, 4) === "OggS") return at(0, 4096).includes("theora") ? undefined : { mimeType: "audio/ogg", ext: ".ogg" };
  // These two hold video as often as sound: the brand or the server says which.
  if (at(4, 8) === "ftyp" && (/^M4[AB] /.test(at(8, 12)) || contentType.startsWith("audio/"))) return { mimeType: "audio/mp4", ext: ".m4a" };
  if (at(0, 4) === "\x1a\x45\xdf\xa3" && contentType.startsWith("audio/")) return { mimeType: "audio/webm", ext: ".weba" };
  if (a === 0xff && (b & 0xf6) === 0xf0) return { mimeType: "audio/aac", ext: ".aac" };
  // An MPEG frame of layer 2 or 3. Layer 1 is no one's, and its bits are how UTF-16 text begins.
  if (a === 0xff && (b & 0xe0) === 0xe0 && (b & 0x18) !== 0x08 && [0x02, 0x04].includes(b & 0x06)) return { mimeType: "audio/mpeg", ext: ".mp3" };
  return undefined;
}

const SOUND_PATH = /\.(?:mp3|wav|ogg|oga|opus|flac|m4a|aac|aiff?)$/i;
const entities = (s: string) => s.replace(/&(?:amp|#38);/gi, "&").replace(/&(?:quot|#34);/gi, "\"").replace(/&(?:#0?39|apos);/gi, "'").replace(/&nbsp;/gi, " ");

/** The sound files and licenses a page's text names. Works on JSON too, such as a sound library's search results. */
export function readSoundPage(text: string, page: string): WebSoundPage {
  const body = text.slice(0, PAGE_CHARS);
  const own = new URL(page);
  const absolute = (raw: string) => {
    try {
      const url = new URL(entities(raw), page);
      return url.protocol === "https:" || url.protocol === "http:" ? url : undefined;
    } catch { return undefined; }
  };
  const found = (patterns: RegExp[], keep: (url: URL) => boolean) => {
    const urls = new Set<string>();
    for (const pattern of patterns) for (const match of body.matchAll(pattern)) {
      const url = absolute((match[1] ?? match[0]).replace(/\\\//g, "/"));
      if (url && keep(url)) urls.add(url.href);
    }
    return [...urls];
  };
  const files = found([
    // What the page plays, then what it links to, then an address written in a script or in JSON.
    /<(?:audio|source)\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi,
    /<meta\b[^>]*?og:audio[^>]*?\bcontent\s*=\s*["']([^"']+)["']/gi,
    /\b(?:href|src|data-[\w-]+)\s*=\s*["']([^"']+)["']/gi,
    /(?:https?:)?(?:\\?\/){2}[^\s"'<>()]+/gi,
  ], url => SOUND_PATH.test(url.pathname) && !(url.host === own.host && url.pathname === own.pathname));
  const licenses = found([
    /<a\b[^>]*?\brel\s*=\s*["'][^"']*\blicense\b[^"']*["'][^>]*?\bhref\s*=\s*["']([^"']+)["']/gi,
    /<a\b[^>]*?\bhref\s*=\s*["']([^"']+)["'][^>]*?\brel\s*=\s*["'][^"']*\blicense\b/gi,
    /https?:(?:\\?\/){2}creativecommons\.org(?:\\?\/)(?:licenses|publicdomain)[^\s"'<>()]*/gi,
  ], () => true);
  const title = /<title[^>]*>([^<]*)</i.exec(body)?.[1]?.replace(/\s+/g, " ").trim();
  const words = entities(body.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
  const licenseText: string[] = [];
  for (const { index } of words.matchAll(/\blicen[sc]e/gi)) {
    const said = words.slice(Math.max(0, index - 60), index + 120).trim();
    if (!licenseText.some(line => line.includes(words.slice(index, index + 40)))) licenseText.push(said);
    if (licenseText.length === 3) break;
  }
  return {
    page, ...(title && { title: entities(title).slice(0, 200) }),
    files: files.slice(0, MAX_LINKS), ...(files.length > MAX_LINKS && { more: files.length - MAX_LINKS }),
    licenses: licenses.slice(0, 5), licenseText,
  };
}

/** The sound at a public address, or what the page there links to. */
export async function fetchWebSound(ctx: Ctx, rawUrl: string, signal: AbortSignal): Promise<WebSoundFile | WebSoundPage> {
  const began = performance.now();
  const late = AbortSignal.timeout(TOTAL_MS);
  const res = await (ctx.options.webSearch?.fetchPublic ?? fetchPublic)(rawUrl, {
    headers: { Accept: "audio/*,text/html;q=0.9,application/json;q=0.8,*/*;q=0.5" },
    timeoutMs: IDLE_MS, maxBytes: MAX_BYTES, signal: AbortSignal.any([signal, late]),
  }).catch((error: unknown) => {
    if (late.aborted && !signal.aborted) throw new HttpError(504, "web_fetch_failed", `That address took longer than ${TOTAL_MS / 1000} seconds.`);
    throw error;
  });
  if (res.status < 200 || res.status >= 300) throw new HttpError(502, "sound_download_failed", `Couldn't open that address (HTTP ${res.status}).`);
  const type = soundType(res.body, res.contentType);
  const took = humanDuration(performance.now() - began);
  if (type) {
    ctx.log(`[web-sound] downloaded ${type.mimeType} (${res.body.length} bytes) in ${took}`);
    return { url: res.url, ...type, size: res.body.length, data: res.body.toString("base64") };
  }
  if (!/^text\/|html|json|xml/i.test(res.contentType)) {
    throw badRequest("not_a_sound", `That address returned ${res.contentType || "an unknown type"}, not a sound file or a page that links to one.`);
  }
  const page = readSoundPage(res.body.toString("utf8"), res.url);
  ctx.log(`[web-sound] read a page with ${page.files.length + (page.more ?? 0)} sound links in ${took}`);
  return page;
}
