/**
 * The web-facing half of a sourcing evaluation. Its only input is a trusted, per-run
 * catalog of public result pages. No project, model prompt, camera clip or transcript.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cli, isMain, main } from "./args.ts";
import { writeJson } from "./paths.ts";

type Grant = { key: string; query: string; pages: string[] };
type QueryGrant = { key: string; query: string; hosts: string[] };
type SearchResult = { query: string; urls: string[] };

/** Select the first canonical result per trusted publisher, preserving the provider's ranking.
 * Both inputs come from outside the model's workspace. Never follow a result as a redirector.
 */
export function resultPages(grants: QueryGrant[], results: SearchResult[], keys: string[]): Grant[] {
  assert(Array.isArray(grants) && Array.isArray(results));
  return [...new Set(keys)].map(key => {
    const approved = grants.filter(g => g.key === key);
    assert(approved.length === 1, "Unknown or ambiguous search key");
    const { query, hosts } = approved[0]!;
    assert(query.trim() && hosts.length && hosts.length <= 12 && hosts.every(h =>
      /^[a-z0-9.-]+$/.test(h) && h.includes(".") && !h.endsWith(".")), "Invalid publisher grant");
    const matches = results.filter(r => r.query === query);
    assert(matches.length === 1 && Array.isArray(matches[0]!.urls), "Missing or ambiguous public search result");
    const remaining = new Set(hosts);
    const pages = [];
    for (const url of matches[0]!.urls) {
      if (typeof url !== "string" || !URL.canParse(url)) continue;
      const u = new URL(url);
      if (!remaining.has(u.hostname) || u.protocol !== "https:" || u.href !== url ||
          u.username || u.password || u.port || u.hash || u.search || /\/status\//i.test(u.pathname)) continue;
      pages.push(url);
      remaining.delete(u.hostname);
    }
    return { key, query, pages };
  });
}

type Snapshot = { title: string; text: string; url: string; png: Buffer; postLinks?: string[] };
type Capture = (args: { url: string; width: number; height: number; scale: number;
  publicOnly: true; colorScheme: "light" | "dark"; signal: AbortSignal }) => Promise<Snapshot>;

// The model can select an opaque key, never the text to send or a destination.
// The catalog must come from the operator, outside the task artifact directory.
export function approvedPages(catalog: Grant[], keys: string[]) {
  assert(Array.isArray(catalog) && keys.length && keys.length <= 12, "Missing approved source keys");
  const pages = new Set<string>();
  for (const key of new Set(keys)) {
    const entries = catalog.filter(e => e.key === key);
    assert(/^[a-z0-9_-]{1,64}$/i.test(key) && entries.length === 1, "Unknown or ambiguous source key");
    const entry = entries[0]!;
    assert(typeof entry.query === "string" && entry.query.trim() && Array.isArray(entry.pages) && entry.pages.length);
    for (const url of entry.pages) {
      const u = new URL(url);
      assert(u.protocol === "https:" && !u.username && !u.password && !u.port && !u.search && !u.hash &&
        u.href === url && !/(^|\.)(?:x|twitter)\.com$/i.test(u.hostname) && !/\/status\//i.test(u.pathname),
      "Only approved public HTTPS result pages without identifiers or query strings");
      pages.add(url);
    }
  }
  assert(pages.size <= 24, "Too many pages in this grant");
  return [...pages];
}

/** Keep an ID from a real link, never a URL chosen by page text or a search snippet. */
export function originalId(link: string) {
  return /^https:\/\/x\.com\/(?:[a-zA-Z0-9_]{1,15}|i\/web)\/status\/([1-9]\d{0,19})$/.exec(link)?.[1] ??
    /^https:\/\/platform\.twitter\.com\/embed\/Tweet\.html\?id=([1-9]\d{0,19})$/.exec(link)?.[1];
}

export async function discover(catalog: Grant[], keys: string[], capture: Capture,
  save: (name: string, png: Buffer) => Promise<void>, theme: "light" | "dark" = "light") {
  assert(theme === "light" || theme === "dark", "Unknown post theme");
  const pages = approvedPages(catalog, keys);
  const leads = new Map<string, Set<string>>();
  const misses: string[] = [];
  const visits: { url: string; ids: string[] }[] = [];
  const shot = (url: string, width: number, height: number, scale: number, colorScheme: "light" | "dark" = "light") =>
    capture({ url, width, height, scale, publicOnly: true, colorScheme, signal: AbortSignal.timeout(32_000) });
  for (const url of pages) {
    const result = await shot(url, 1280, 940, 1).catch(() => undefined);
    if (!result || new URL(result.url).origin !== new URL(url).origin) { misses.push(url); continue; }
    const ids = new Set<string>();
    for (const link of result.postLinks ?? []) {
      const id = originalId(link);
      if (!id) continue;
      ids.add(id);
      if (!leads.has(id)) leads.set(id, new Set());
      leads.get(id)!.add(url);
    }
    visits.push({ url, ids: [...ids] });
  }
  const posts: { id: string; embed: string; pages: string[]; file: string; sha256: string }[] = [];
  assert(leads.size <= 64, "Too many originals. Narrow the public catalog and retry.");
  for (const [id, origins] of leads) {
    const embed = "https://platform.twitter.com/embed/Tweet.html?id=" + id + "&theme=" + theme;
    const result = await shot(embed, 560, 900, 2, theme).catch(() => undefined);
    if (!result || result.url !== embed || !result.text.trim() ||
        /^(?:this (?:post|tweet) is unavailable|something went wrong|log in to (?:x|twitter)|nothing to see here|post not found)\b/i.test(result.text.trim()) ||
        result.png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") {
      misses.push(embed);
      continue;
    }
    const file = id + ".png";
    await save(file, result.png);
    posts.push({ id, embed, pages: [...origins], file, sha256: createHash("sha256").update(result.png).digest("hex") });
  }
  return { visits, posts, misses };
}

if (isMain(import.meta.url)) void main(async () => {
  const { values } = cli({ yes: { type: "boolean" }, catalog: { type: "string" },
    theme: { type: "string" }, results: { type: "string" }, keys: { type: "string" }, out: { type: "string" } },
    "discoverPosts.ts --yes --catalog APPROVED_FILE [--results PROVIDER_RESULTS] [--theme light|dark] --keys key1,key2 --out NEW_DIR");
  const { yes, catalog, keys, out, theme = "light" } = values;
  assert(theme === "light" || theme === "dark", "Unknown post theme");
  assert(yes && catalog && keys && out, "Choose a per-run grant and new output path");
  const selected = keys.split(",");
  const input = JSON.parse(await readFile(catalog, "utf8"));
  const grants: Grant[] = values.results
    ? resultPages(input, JSON.parse(await readFile(values.results, "utf8")), selected)
    : input;
  const pages = approvedPages(grants, selected);
  await mkdir(out, { mode: 0o700 });
  writeJson(join(out, "request.json"), { selected, pages, theme }, out);
  const { capturePage } = await import("../../packages/render/dist/graphic.js");
  const report = await discover(grants, selected, capturePage, (file, png) =>
    writeFile(join(out, file), png, { flag: "wx", mode: 0o600 }), theme);
  writeJson(join(out, "discovery.json"), report, out);
  console.log(report.visits.length, "public pages,", report.posts.length, "candidate posts,", report.misses.length, "unavailable.");
});
