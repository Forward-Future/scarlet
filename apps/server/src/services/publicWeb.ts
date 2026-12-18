import type { LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { pinnedTo, resolvePublicHost } from "@scarlet/render";
import { badRequest, HttpError } from "../errors.js";
import { errorMessage } from "../util.js";

/** User-Agent sent on Scarlet's outbound public-web API and media fetches (required by Wikimedia). */
export const SCARLET_WEB_USER_AGENT = "Scarlet/1.0 (https://github.com/Forward-Future/scarlet)";

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 15 * 1024 * 1024;

/** The address as Chrome or yt-dlp should open it: http or https, on a host that resolves only to public addresses. */
export async function publicWebAddress(raw: string): Promise<string> {
  let url: URL;
  try { url = new URL(raw); } catch { throw badRequest("bad_url", "Give the page's full web address, starting with https://."); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw badRequest("bad_url", "Only pages on the web (http or https) can be captured.");
  try {
    await resolvePublicHost(url.hostname);
  } catch (error) {
    throw badRequest("bad_url", error instanceof Error ? error.message : "Only public pages on the web can be captured.");
  }
  return url.href;
}

export interface PublicFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface PublicFetchResponse {
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
}

export type PublicFetch = (url: string, opts?: PublicFetchOptions) => Promise<PublicFetchResponse>;

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * Fetch a public HTTP(S) resource with every hop (initial URL and up to 5 redirects) DNS-resolved and pinned to a
 * verified public IP address, blocking loopback, LAN, CGNAT/Tailscale, and link-local addresses.
 */
export async function fetchPublic(rawUrl: string, opts: PublicFetchOptions = {}): Promise<PublicFetchResponse> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  let current = rawUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    opts.signal?.throwIfAborted();
    let parsed: URL;
    try { parsed = new URL(current); } catch {
      throw badRequest("bad_url", "Give a full public web address, starting with https://.");
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw badRequest("bad_url", "Only public web addresses (http or https) can be fetched.");
    }
    let peers: LookupAddress[];
    try {
      peers = await resolvePublicHost(parsed.hostname, opts.signal);
    } catch (error) {
      if (opts.signal?.aborted) throw error;
      throw badRequest("bad_url", error instanceof Error ? error.message : "Only public pages on the web can be reached.");
    }

    const res = await requestPinned(parsed, peers, {
      headers: {
        "User-Agent": SCARLET_WEB_USER_AGENT,
        ...(opts.headers ?? {}),
      },
      timeoutMs,
      maxBytes,
      signal: opts.signal,
    });

    if (isRedirect(res.status) && res.location) {
      if (hop === MAX_REDIRECTS) {
        throw new HttpError(502, "web_fetch_failed", "That address redirected too many times.");
      }
      try {
        current = new URL(res.location, parsed).href;
      } catch {
        throw new HttpError(502, "web_fetch_failed", "That address redirected to an invalid URL.");
      }
      continue;
    }

    return {
      url: parsed.href,
      status: res.status,
      contentType: res.contentType,
      body: res.body,
    };
  }

  throw new HttpError(502, "web_fetch_failed", "That address redirected too many times.");
}

function requestPinned(
  url: URL,
  peers: LookupAddress[],
  opts: { headers: Record<string, string>; timeoutMs: number; maxBytes: number; signal?: AbortSignal },
): Promise<{ status: number; contentType: string; location?: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === "https:";
    const doRequest = isHttps ? httpsRequest : httpRequest;
    let settled = false;
    const finish = (err?: unknown, value?: { status: number; contentType: string; location?: string; body: Buffer }) => {
      if (settled) return;
      settled = true;
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      if (err !== undefined) reject(err);
      else resolve(value!);
    };

    const req = doRequest({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: url.pathname + url.search,
      method: "GET",
      headers: opts.headers,
      agent: false,
      // Pin the underlying socket to the verified public IPs while preserving TLS SNI and certificate hostname checks.
      ...pinnedTo(peers),
      // Counts the time to connect too. The limit set below starts after that.
      timeout: opts.timeoutMs,
    }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 502;
      const contentType = String(res.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
      if (isRedirect(status) && location) {
        // Only the address matters here. A page read on to its end could go on for good.
        res.destroy();
        finish(undefined, { status, contentType, location, body: Buffer.alloc(0) });
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > opts.maxBytes) {
          req.destroy();
          finish(new HttpError(502, "web_too_large", `That file is larger than the ${Math.round(opts.maxBytes / (1024 * 1024))} MB limit.`));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        finish(undefined, { status, contentType, body: Buffer.concat(chunks) });
      });
      res.on("error", (err) => {
        finish(opts.signal?.aborted ? opts.signal.reason : new HttpError(502, "web_fetch_failed", `Couldn't read that web response: ${err.message}`));
      });
    });

    const onAbort = () => {
      req.destroy();
      finish(opts.signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.setTimeout(opts.timeoutMs, () => {
      req.destroy();
      finish(new HttpError(502, "web_fetch_failed", "That web request timed out."));
    });
    req.on("error", (err) => {
      finish(opts.signal?.aborted ? opts.signal.reason : new HttpError(502, "web_fetch_failed", `Couldn't reach that web address: ${errorMessage(err)}`));
    });
    req.end();
  });
}
