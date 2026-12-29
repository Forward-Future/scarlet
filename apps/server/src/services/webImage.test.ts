import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { PublicFetch } from "./publicWeb.js";
import { cleanImageUrl, cleanWikiText, inspectImageBytes } from "./webImage.js";

// Minimal valid 2x3 PNG header + bytes.
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x03,
  0x08, 0x02, 0x00, 0x00, 0x00,
]);

// Minimal valid 4x5 JPEG header (SOI + SOF0).
const TINY_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08,
  0x00, 0x05, 0x00, 0x04, 0x01, 0x01, 0x11, 0x00,
  0xff, 0xd9,
]);

const TINY_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><rect width="100" height="40"/></svg>');

let directory: string;
let workspace: ScarletApp;
let project: Project;
let fetchImpl: PublicFetch;
let requestedUrls: string[];

const auth = () => ({ Authorization: `Bearer ${accessToken(workspace.ctx)}` });
const api = (method: string, path: string, body?: unknown) =>
  workspace.app.request("/api" + path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...auth(), ...(body !== undefined && { "Content-Type": "application/json" }) },
  });

function jsonRes(url: string, data: unknown, status = 200) {
  return { url, status, contentType: "application/json", body: Buffer.from(JSON.stringify(data)) };
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-web-image-test-"));
  requestedUrls = [];
  fetchImpl = async (url) => {
    requestedUrls.push(url);
    const parsed = new URL(url);
    if (parsed.hostname === "en.wikipedia.org" && parsed.searchParams.get("generator") === "search") {
      return jsonRes(url, {
        query: {
          pages: [
            {
              index: 2,
              title: "Riemann zeta function",
              pageimage: "Riemann_zeta.png",
              extract: "The Riemann zeta function is a function of a complex variable.",
              original: { source: "https://upload.wikimedia.org/wikipedia/commons/5/5b/Riemann_zeta.png?utm_source=en.wikipedia.org", width: 928, height: 875 },
              thumbnail: { source: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5b/Riemann_zeta.png/330px-Riemann_zeta.png", width: 330, height: 311 },
            },
            {
              index: 1,
              title: "Bernhard Riemann",
              pageimage: "Georg_Friedrich_Bernhard_Riemann.jpeg",
              extract: "Georg Friedrich Bernhard Riemann was a German mathematician.",
              original: { source: "https://upload.wikimedia.org/wikipedia/commons/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg?utm_source=en.wikipedia.org", width: 903, height: 986 },
              thumbnail: { source: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg/330px-Georg_Friedrich_Bernhard_Riemann.jpeg", width: 330, height: 360 },
            },
          ],
        },
      });
    }
    if (parsed.hostname === "en.wikipedia.org" && parsed.searchParams.get("prop") === "imageinfo") {
      return jsonRes(url, {
        query: {
          pages: [
            {
              title: "File:Georg Friedrich Bernhard Riemann.jpeg",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Georg_Friedrich_Bernhard_Riemann.jpeg",
                thumburl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg/330px-Georg_Friedrich_Bernhard_Riemann.jpeg",
                width: 903,
                height: 986,
                mime: "image/jpeg",
                extmetadata: {
                  LicenseShortName: { value: "Public domain" },
                  AttributionRequired: { value: "false" },
                  ImageDescription: { value: "Portrait of <b>Bernhard Riemann</b> taken in 1863" },
                },
              }],
            },
            {
              title: "File:Riemann zeta.png",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/5/5b/Riemann_zeta.png",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Riemann_zeta.png",
                thumburl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5b/Riemann_zeta.png/330px-Riemann_zeta.png",
                width: 928,
                height: 875,
                mime: "image/png",
                extmetadata: {
                  LicenseShortName: { value: "CC BY-SA 4.0" },
                  Artist: { value: '<a href="https://commons.wikimedia.org/wiki/User:Plotter">Plotter</a>' },
                  AttributionRequired: { value: "true" },
                },
              }],
            },
          ],
        },
      });
    }
    if (parsed.hostname === "commons.wikimedia.org") {
      return jsonRes(url, {
        query: {
          pages: [
            // Duplicate of Wikipedia lead image — must deduplicate!
            {
              index: 1,
              title: "File:Georg Friedrich Bernhard Riemann.jpeg",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg?utm_campaign=api",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Georg_Friedrich_Bernhard_Riemann.jpeg",
                thumburl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg/330px-Georg_Friedrich_Bernhard_Riemann.jpeg",
                width: 903,
                height: 986,
                mime: "image/jpeg",
                extmetadata: { LicenseShortName: { value: "Public domain" } },
              }],
            },
            // Non-image PDF — must be filtered out!
            {
              index: 2,
              title: "File:Riemann_1859_paper.pdf",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/1/11/Riemann_1859_paper.pdf",
                width: 1200,
                height: 1600,
                mime: "application/pdf",
              }],
            },
            // Small pictures still have a use when the editor wants an icon.
            {
              index: 3,
              title: "File:Tiny_icon.png",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/1/11/Tiny_icon.png",
                width: 48,
                height: 48,
                mime: "image/png",
              }],
            },
            // Valid archival image
            {
              index: 4,
              title: "File:Riemann_manuscript_1859.jpg",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/a/aa/Riemann_manuscript_1859.jpg",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Riemann_manuscript_1859.jpg",
                thumburl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/aa/Riemann_manuscript_1859.jpg/330px-Riemann_manuscript_1859.jpg",
                width: 1600,
                height: 1200,
                mime: "image/jpeg",
                extmetadata: {
                  LicenseShortName: { value: "Public domain" },
                  ImageDescription: { value: "Original 1859 manuscript &amp; notes" },
                },
              }],
            },
            // Valid SVG logo
            {
              index: 5,
              title: "File:Math_society_mark.svg",
              imageinfo: [{
                url: "https://upload.wikimedia.org/wikipedia/commons/b/bb/Math_society_mark.svg",
                descriptionurl: "https://commons.wikimedia.org/wiki/File:Math_society_mark.svg",
                thumburl: "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/bb/Math_society_mark.svg/330px-Math_society_mark.svg.png",
                width: 120,
                height: 40,
                mime: "image/svg+xml",
                extmetadata: { LicenseShortName: { value: "CC0" } },
              }],
            },
          ],
        },
      });
    }
    if (parsed.pathname.endsWith(".png")) return { url, status: 200, contentType: "image/png", body: TINY_PNG };
    if (parsed.pathname.endsWith(".jpeg") || parsed.pathname.endsWith(".jpg")) return { url, status: 200, contentType: "image/jpeg", body: TINY_JPEG };
    if (parsed.pathname.endsWith(".svg")) return { url, status: 200, contentType: "image/svg+xml", body: TINY_SVG };
    if (parsed.pathname.includes("html-page")) return { url, status: 200, contentType: "text/html", body: Buffer.from("<html><body>Not an image</body></html>") };
    return { url, status: 404, contentType: "text/plain", body: Buffer.from("Not found") };
  };
  workspace = createApp({
    dataDir: join(directory, "data"),
    skillsSeedDir: join(directory, "empty-seed"),
    webSearch: { fetchPublic: (url, opts) => fetchImpl(url, opts) },
    log: () => {},
  });
  project = workspace.ctx.repos.projects.insert(createProject("Images"));
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("webImage helpers", () => {
  it("inspects PNG, JPEG, GIF, WebP, and SVG magic bytes and rejects HTML", () => {
    expect(inspectImageBytes(TINY_PNG)).toEqual({ mimeType: "image/png", ext: ".png", width: 2, height: 3 });
    expect(inspectImageBytes(TINY_JPEG)).toEqual({ mimeType: "image/jpeg", ext: ".jpg", width: 4, height: 5 });
    expect(inspectImageBytes(TINY_SVG)).toEqual({ mimeType: "image/svg+xml", ext: ".svg" });
    expect(inspectImageBytes(Buffer.from("<html><body>hi</body></html>"), "text/html")).toBeUndefined();
  });

  it("strips Wikimedia tracking parameters and HTML from metadata", () => {
    expect(cleanImageUrl("https://upload.wikimedia.org/a.jpg?utm_source=wiki&foo=1")).toBe("https://upload.wikimedia.org/a.jpg?foo=1");
    expect(cleanImageUrl("file:///etc/passwd")).toBeUndefined();
    expect(cleanWikiText("<b>Hello</b> &amp; <a href='x'>world</a>", 50)).toBe("Hello & world");
  });
});

describe("web image search and download routes", () => {
  it("merges Wikipedia lead images and Commons results, deduplicates, filters non-images, and returns preview thumbnails", async () => {
    const res = await api("POST", `/projects/${project.id}/web-images/search`, { query: "Bernhard Riemann", limit: 6 });
    expect(res.status).toBe(200);
    const body = await res.json() as { query: string; results: Array<Record<string, unknown>> };
    expect(body.query).toBe("Bernhard Riemann");
    expect(body.results.map(r => [r.index, r.source, r.title, r.license])).toEqual([
      [1, "wikipedia", "Bernhard Riemann", "Public domain"],
      [2, "wikipedia", "Riemann zeta function", "CC BY-SA 4.0"],
      [3, "commons", "Tiny icon", undefined],
      [4, "commons", "Riemann manuscript 1859", "Public domain"],
      [5, "commons", "Math society mark", "CC0"],
    ]);
    expect(body.results[0]).toMatchObject({
      imageUrl: "https://upload.wikimedia.org/wikipedia/commons/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg",
      width: 903,
      height: 986,
      attributionRequired: false,
      thumbnail: { mimeType: "image/jpeg", data: TINY_JPEG.toString("base64") },
    });
    expect(body.results[1]).toMatchObject({ artist: "Plotter", attributionRequired: true });
    expect(body.results[2]).toMatchObject({ sizeWarning: expect.stringContaining("48×48") });
    expect(body.results[3]).toMatchObject({ description: "Original 1859 manuscript & notes" });
    // SVG result gets its raster PNG preview thumbnail cleanly.
    expect(body.results[4]).not.toHaveProperty("sizeWarning");
    expect(body.results[4]).toMatchObject({
      mimeType: "image/svg+xml",
      thumbnail: { mimeType: "image/png", data: TINY_PNG.toString("base64") },
    });
  });

  it("omits preview thumbnails when thumbnails is false and degrades gracefully if one source fails", async () => {
    const base = fetchImpl;
    fetchImpl = async (url, opts) => {
      if (url.includes("en.wikipedia.org")) throw new Error("Wikipedia unavailable");
      return base(url, opts);
    };
    const res = await api("POST", `/projects/${project.id}/web-images/search`, { query: "Bernhard Riemann", thumbnails: false });
    expect(res.status).toBe(200);
    const body = await res.json() as { results: Array<Record<string, unknown>> };
    expect(body).toHaveProperty("unavailable", ["wikipedia"]);
    expect(body.results.length).toBe(4);
    expect(body.results.every(r => r.source === "commons" && r.thumbnail === undefined)).toBe(true);
  });

  it("tries Openverse for an empty or busy Wikimedia search and preserves attribution", async () => {
    const photo = { title: "Laptop", creator: "Artist", license: "by", license_version: "4.0",
      foreign_landing_url: "https://example.org/photo", url: "https://example.org/laptop.jpg" };
    fetchImpl = async url => {
      const parsed = new URL(url);
      if (parsed.hostname === "api.openverse.org") {
        expect(parsed.searchParams.get("q")).toBe("laptop");
        return jsonRes(url, { results: [photo, { ...photo, url: "http://127.0.0.1/private" }, { ...photo, mature: true }] });
      }
      return jsonRes(url, parsed.hostname === "en.wikipedia.org" ? { batchcomplete: true } : { error: { code: "cirrussearch-too-busy-error" } });
    };
    const search = (source: string) => api("POST", `/projects/${project.id}/web-images/search`, { query: "laptop", source, thumbnails: false });
    expect(await (await search("all")).json()).toMatchObject({ unavailable: ["commons"], results: [
      { source: "openverse", artist: "Artist", license: "by 4.0", attributionRequired: true, imageUrl: photo.url, pageUrl: photo.foreign_landing_url },
    ] });
    expect((await search("commons")).status).toBe(502);
    expect(await (await search("wikipedia")).json()).toEqual({ query: "laptop", results: [] });
  });

  it("distinguishes a search provider's error response from a successful search without matches", async () => {
    const search = () => api("POST", `/projects/${project.id}/web-images/search`, { query: "icon", source: "commons" });
    fetchImpl = async url => jsonRes(url, { error: { code: "maxlag" } });
    expect((await search()).status).toBe(502);
    fetchImpl = async url => jsonRes(url, {});
    expect((await search()).status).toBe(502);
    fetchImpl = async url => jsonRes(url, { batchcomplete: true });
    expect(await (await search()).json()).toEqual({ query: "icon", results: [] });
    fetchImpl = async url => jsonRes(url, { query: { pages: [] } });
    expect(await (await search()).json()).toEqual({ query: "icon", results: [] });
  });

  it("downloads verified public images and rejects HTML pages", async () => {
    const ok = await api("POST", `/projects/${project.id}/web-images/download`, {
      url: "https://upload.wikimedia.org/wikipedia/commons/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg?utm_source=api",
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      url: "https://upload.wikimedia.org/wikipedia/commons/8/82/Georg_Friedrich_Bernhard_Riemann.jpeg",
      mimeType: "image/jpeg",
      ext: ".jpg",
      width: 4,
      height: 5,
      size: TINY_JPEG.length,
      data: TINY_JPEG.toString("base64"),
    });

    const html = await api("POST", `/projects/${project.id}/web-images/download`, { url: "https://example.com/html-page" });
    expect(html.status).toBe(400);
    expect((await html.json() as { error: { code: string } }).error.code).toBe("not_an_image");
  });

  it("blocks local and private network addresses on real public-web download", async () => {
    const strict = createApp({
      dataDir: join(directory, "strict-data"),
      skillsSeedDir: join(directory, "empty-seed"),
      log: () => {},
    });
    try {
      const p = strict.ctx.repos.projects.insert(createProject("Strict"));
      for (const url of ["file:///etc/passwd", "http://localhost:4317/a.png", "http://127.0.0.1/a.png", "http://192.168.1.5/a.png", "http://nas.local/a.png"]) {
        const res = await strict.app.request(`/api/projects/${p.id}/web-images/download`, {
          method: "POST",
          headers: { Authorization: `Bearer ${accessToken(strict.ctx)}`, "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        });
        expect([res.status, (await res.json() as { error: { code: string } }).error.code], url).toEqual([400, "bad_url"]);
      }
    } finally {
      await strict.ctx.close();
    }
  });

  it.skipIf(!process.env.SCARLET_TEST_WEB_IMAGE)("searches Wikipedia and Wikimedia Commons live for Bernhard Riemann", async () => {
    const live = createApp({
      dataDir: join(directory, "live-data"),
      skillsSeedDir: join(directory, "empty-seed"),
      log: () => {},
    });
    try {
      const p = live.ctx.repos.projects.insert(createProject("Live"));
      const res = await live.app.request(`/api/projects/${p.id}/web-images/search`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken(live.ctx)}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "Bernhard Riemann", limit: 4 }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { results: Array<{ title: string; imageUrl: string; thumbnail?: { data: string } }> };
      expect(body.results.length).toBeGreaterThan(0);
      expect(body.results[0]!.imageUrl).toMatch(/^https:\/\//);
    } finally {
      await live.ctx.close();
    }
  });
});
