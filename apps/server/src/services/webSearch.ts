import { isAllowedPublicRequestUrl } from "@scarlet/render";
import { decodeHtmlEntities } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { fetchPublic } from "./publicWeb.js";
import { sanitizeSearchQuery } from "./webImage.js";

export const MAX_WEB_RESULTS = 8;
const providers = [
  { name: "DuckDuckGo", page: "https://html.duckduckgo.com/html/" },
  { name: "Bing", page: "https://www.bing.com/search" },
] as const;
type Provider = typeof providers[number];
interface Hit { url: string; title: string; snippet?: string }

function words(html: string, limit: number) {
  return decodeHtmlEntities(html.replace(/<[^<>]*>/g, "")).replace(/\s+/g, " ").trim().slice(0, limit);
}

/** Unwrap the provider's tracking link without visiting it or the page it names. */
function destination(raw: string, page: string): string | undefined {
  try {
    let url = new URL(decodeHtmlEntities(raw), page);
    if (/(^|\.)duckduckgo\.com$/.test(url.hostname)) {
      if (url.pathname !== "/l/") return;
      url = new URL(url.searchParams.get("uddg") ?? "");
    } else if (/(^|\.)bing\.com$/.test(url.hostname)) {
      const encoded = url.searchParams.get("u");
      if (url.pathname !== "/ck/a" || !encoded?.startsWith("a1")) return;
      url = new URL(Buffer.from(encoded.slice(2), "base64url").toString("utf8"));
    }
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.href.length > 4096 ||
        !isAllowedPublicRequestUrl(url.href)) return;
    return url.href;
  } catch { return; }
}

/** Read only ordinary result cards. Missing cards can mean a challenge page or changed markup, not zero hits. */
function readResults(provider: Provider, html: string, limit: number, sites: string[]): Hit[] | undefined {
  const duck = provider.name === "DuckDuckGo";
  const cards = duck ? html.split(/<h2\b[^<>]*class=["']result__title["'][^<>]*>/i)
    : html.split(/<li\b[^<>]*class=["']b_algo["'][^<>]*>/i);
  const hits = new Map<string, Hit>();
  for (const card of cards.slice(1)) {
    const header = duck ? card : card.split("</li>", 1)[0]!.split(/<h2\b[^<>]*>/i, 2)[1];
    const link = header?.match(/^\s*<a\b[^<>]*?\shref=["']([^"'<>]+)["'][^<>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const url = destination(link[1]!, provider.page);
    if (!url || hits.has(url)) continue;
    // Search engines sometimes silently drop a site restriction and return unrelated pages.
    const host = new URL(url).hostname;
    if (sites.length && !sites.some(site => host === site || host.endsWith("." + site))) continue;
    const title = words(link[2]!, 300);
    if (!title) continue;
    const excerpt = duck ? card.match(/<a\b[^<>]*class=["']result__snippet["'][^<>]*>([\s\S]*?)<\/a>/i)
      : header!.match(/<p\b[^<>]*>([\s\S]*?)<\/p>/i);
    const snippet = excerpt && words(excerpt[1]!, 500);
    hits.set(url, { url, title, ...(snippet && { snippet }) });
    if (hits.size >= limit) break;
  }
  if (hits.size) return [...hits.values()];
  if (duck ? /class=["']no-results\b/i.test(html) : /class=["']b_no["']/i.test(html)) return [];
}

export async function searchWeb(ctx: Ctx, opts: { query: string; limit?: number }, signal: AbortSignal) {
  const query = sanitizeSearchQuery(opts.query);
  const limit = Math.max(1, Math.min(MAX_WEB_RESULTS, Math.round(opts.limit ?? 6)));
  const sites = [...query.matchAll(/(?:^|\s)site:([a-z0-9.-]+)(?=\s|\/|$)/gi)].map(m => m[1]!.toLowerCase());
  const fetcher = ctx.options.webSearch?.fetchPublic ?? fetchPublic;
  const unavailable: string[] = [];
  let empty: Provider | undefined;
  for (const provider of providers) {
    signal.throwIfAborted();
    const url = new URL(provider.page);
    url.searchParams.set("q", query);
    const deadline = AbortSignal.timeout(8_000);
    try {
      const response = await fetcher(url.href, {
        signal: AbortSignal.any([signal, deadline]), maxBytes: 1024 * 1024,
        headers: { Accept: "text/html", "Accept-Language": "en-US,en;q=0.9" },
      });
      signal.throwIfAborted();
      if (response.status === 200 && response.contentType === "text/html" && new URL(response.url).origin === url.origin) {
        const results = readResults(provider, response.body.toString("utf8"), limit, sites);
        if (results?.length) return { query, provider: provider.name, ...(unavailable.length && { unavailable }), results };
        if (results) { empty = provider; continue; }
      }
      unavailable.push(`${provider.name} (HTTP ${response.status}, no usable results)`);
    } catch {
      signal.throwIfAborted();
      unavailable.push(`${provider.name} (${deadline.aborted ? "timed out" : "unreachable"})`);
    }
  }
  if (empty) return { query, provider: empty.name, ...(unavailable.length && { unavailable }), results: [] };
  throw new HttpError(502, "web_search_failed", `Web search unavailable: ${unavailable.join(", ")}. Try another available search tool or a known source URL.`);
}
