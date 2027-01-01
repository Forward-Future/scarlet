import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { PublicFetch } from "./publicWeb.js";
import { searchWeb } from "./webSearch.js";

const fetchPublic = vi.fn<PublicFetch>();
let folder: string;
let built: ReturnType<typeof createApp>;
let projectId: string;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "scarlet-web-search-"));
  built = createApp({ dataDir: join(folder, "data"), skillsSeedDir: join(folder, "empty"), log: () => {}, webSearch: { fetchPublic } });
  projectId = built.ctx.repos.projects.insert(createProject("Search")).id;
});
beforeEach(() => { fetchPublic.mockReset(); });
afterAll(async () => { await built.ctx.close(); await rm(folder, { recursive: true, force: true }); });

const search = (query: string, limit?: number) => built.app.request(`/api/projects/${projectId}/web-search`, {
  method: "POST", headers: { Authorization: `Bearer ${accessToken(built.ctx)}`, "Content-Type": "application/json" },
  body: JSON.stringify({ query, limit }),
});
const page = (html: string, status = 200): PublicFetch => async url => ({ url, status, contentType: "text/html", body: Buffer.from(html) });
const result = (href: string) => `<h2 class="result__title">
  <a rel="nofollow" class="result__a" href="${href}">Flight &amp; <b>landing</b></a></h2>
  <a class="result__snippet" href="${href}">The <b>pilot</b>&#39;s account</a>`;

it("returns plain text and unique direct URLs without fetching results or exposing private addresses", async () => {
  const original = "https://x.com/pilot/status/1234567890123456789";
  const addresses = ["https://user:password@example.org", "http://127.1/", "file:///tmp", "http://nas.local/", "http://[::1]/", "data:text/html,hi",
    "//duckduckgo.com/l/?uddg=http%3A%2F%2F10.0.0.1", "//duckduckgo.com/y.js?ad=123",
    `//duckduckgo.com/l/?uddg=${encodeURIComponent(original)}&amp;rut=123`, original, "https://example.org/watch?v=1&amp;t=2", "https://example.org/more"];
  fetchPublic.mockImplementationOnce(page(addresses.map(result).join("")));
  const res = await search(' "flight"   &\nlanding ', 2);
  expect(await res.json()).toEqual({ query: '"flight" & landing', provider: "DuckDuckGo", results: [
    { url: original, title: "Flight & landing", snippet: "The pilot's account" },
    { url: "https://example.org/watch?v=1&t=2", title: "Flight & landing", snippet: "The pilot's account" },
  ] });
  expect(fetchPublic).toHaveBeenCalledOnce();
  const [url, options] = fetchPublic.mock.calls[0]!;
  expect(new URL(url).searchParams.get("q")).toBe('"flight" & landing');
  expect(options).toMatchObject({ maxBytes: 1024 * 1024, signal: expect.any(AbortSignal) });
});

it("uses a second index when the first blocks search, and honors site restrictions even when the index ignores them", async () => {
  const url = "https://x.com/pilot/status/1234";
  const encoded = Buffer.from(url).toString("base64url");
  fetchPublic.mockImplementationOnce(page("challenge", 202)).mockImplementationOnce(page(`
    <li class="b_algo"><h2><a href="https://notx.com/">Other site</a></h2></li>
    <li class="b_algo" data-id><h2><a href="https://www.bing.com/ck/a?!&amp;u=a1${encoded}&amp;ntb=1">First <strong>flight</strong></a></h2>
      <div class="b_caption"><p class="b_lineclamp2">Flight highlights</p></div></li>`));
  const res = await search("site:x.com flight", 1);
  expect(await res.json()).toMatchObject({ provider: "Bing", unavailable: [expect.stringContaining("202")],
    results: [{ url, title: "First flight", snippet: "Flight highlights" }] });
  expect(fetchPublic).toHaveBeenCalledTimes(2);
});

it("checks another index even after a valid empty result", async () => {
  fetchPublic.mockImplementationOnce(page('<div class="no-results">No results</div>'))
    .mockImplementationOnce(page('<li class="b_algo"><h2><a href="https://example.org/post">Original</a></h2></li>'));
  expect(await (await search("flight")).json()).toMatchObject({ provider: "Bing", results: [{ title: "Original" }] });
});

it("distinguishes a genuine empty result from access challenges or an unreadable response", async () => {
  fetchPublic.mockImplementationOnce(page('<div class="no-results">No results</div>'));
  expect(await (await search("no matches")).json()).toMatchObject({ results: [] });
  expect(fetchPublic).toHaveBeenCalledTimes(2);
  fetchPublic.mockImplementationOnce(page("<title>Challenge</title>")).mockImplementationOnce(page("Unavailable", 429));
  const failed = await search("flight");
  expect(failed.status).toBe(502);
  expect(await failed.json()).toMatchObject({ error: { code: "web_search_failed", message: expect.stringContaining("429") } });
});

it("rejects invalid requests before searching and never falls back after cancellation", async () => {
  expect((await search("  ")).status).toBe(400);
  expect((await search("a".repeat(201))).status).toBe(400);
  expect((await search("flight", 9)).status).toBe(400);
  expect(fetchPublic).not.toHaveBeenCalled();
  const controller = new AbortController();
  fetchPublic.mockImplementationOnce(async () => { controller.abort(); throw controller.signal.reason; });
  await expect(searchWeb(built.ctx, { query: "flight" }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(fetchPublic).toHaveBeenCalledOnce();
});
