import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ffmpeg } from "../render/ffmpeg.js";
import { createImmichClient } from "./immichClient.js";

const origin = "https://photos.example.test:2283";
const key = "test-key";
const request = vi.fn<typeof fetch>();
const connect = (url = origin, signal = new AbortController().signal) => createImmichClient(url, key, signal);
const checksum = createHash("sha1").update("test original").digest("base64");
const raw = {
  id: "clip-1", type: "VIDEO", originalFileName: "Camera.mp4", originalPath: "/data/library/Camera.mp4",
  fileCreatedAt: "2026-01-02T03:04:05.000Z", duration: 12345, checksum, owner: { name: "private" },
};
const page = (items: unknown[], nextCursor: string | null = null) => Response.json({ assets: { items, nextCursor } });

beforeEach(() => {
  request.mockReset().mockRejectedValue(new Error("Unexpected request"));
  vi.stubGlobal("fetch", request);
});
afterEach(() => { vi.unstubAllGlobals(); });

it("lists owned and shared albums, paging only the selected album’s videos without fetching originals", async () => {
  const client = connect(origin + "/api/");
  request.mockResolvedValueOnce(Response.json([
    { id: "mine", albumName: "My album", albumUsers: [{ name: "private" }] },
    { id: "shared", albumName: "Shared album", albumThumbnailAssetId: "cover" },
  ])).mockResolvedValueOnce(page([raw, { id: "photo", type: "IMAGE" }], "opaque-cursor"))
    .mockResolvedValueOnce(page([raw, { ...raw, id: "clip-2", duration: 3661000 }, { ...raw, id: "gone", isTrashed: true }]));
  expect(client.origin).toBe(origin);
  expect(await client.albums()).toEqual([{ id: "mine", name: "My album" }, { id: "shared", name: "Shared album", thumbnailId: "cover" }]);
  const clip = { id: raw.id, name: raw.originalFileName, capturedAt: raw.fileCreatedAt, duration: "0:12", durationMs: raw.duration, originalPath: raw.originalPath, checksum };
  expect(await client.videos("shared")).toEqual([clip, { ...clip, id: "clip-2", duration: "1:01:01", durationMs: 3661000 }]);
  const search = { filter: { albumIds: { any: ["shared"] }, type: { eq: "VIDEO" } }, size: 250, withExif: true };
  expect(request.mock.calls.map(([url, init]) => [url, init?.method ?? "GET", init?.body && JSON.parse(String(init.body))])).toEqual([
    [origin + "/api/albums", "GET", undefined],
    [origin + "/api/search/metadata", "POST", search],
    [origin + "/api/search/metadata", "POST", { ...search, cursor: "opaque-cursor" }],
  ]);
  for (const [, init] of request.mock.calls) {
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", headers: { "x-api-key": key } });
  }
});

it("keeps unavailable rows but never offers hidden metadata or a path-only checksum as evidence", async () => {
  const pathHash = createHash("sha1").update("path:" + raw.originalPath).digest("base64");
  request.mockResolvedValueOnce(page([
    { ...raw, id: "external", checksum: pathHash },
    { ...raw, id: "hidden", hasMetadata: false, duration: null },
    { ...raw, id: "invalid", checksum: "not-sha1" },
    { id: "sparse", type: "VIDEO", localDateTime: raw.fileCreatedAt },
  ]));
  const videos = await connect().videos("shared");
  expect(videos.map(v => v.id)).toEqual(["external", "hidden", "invalid", "sparse"]);
  for (const video of videos) expect(video.checksum).toBeUndefined();
  expect(videos[1]).toMatchObject({ name: "Unnamed video", duration: "", originalPath: undefined });
  expect(videos[3]?.capturedAt).toBe(raw.fileCreatedAt);
});

it("refuses ambiguous addresses, remote cleartext and injected headers before making a request", () => {
  for (const url of ["https://user:password@photos.test", "http://photos.test", "http://localhost.example", "https://a.test/share/id",
    "https://a.test/?key=private", "https://a.test/#token", "https://a.test\\@b.test", "file:///tmp", "bad-url"]) {
    expect(() => connect(url)).toThrow(/HTTPS/);
  }
  expect(connect("http://127.0.0.1:2283/").origin).toBe("http://127.0.0.1:2283");
  expect(() => createImmichClient(origin, "key\r\nSecret: header", new AbortController().signal)).toThrow(/API key/);
  expect(request).not.toHaveBeenCalled();
});

it("never relays redirect targets, private error bodies, malformed JSON or network errors", async () => {
  request.mockResolvedValueOnce(Response.redirect(origin + "/private"))
    .mockResolvedValueOnce(new Response("private", { status: 403 }))
    .mockResolvedValueOnce(new Response("private", { headers: { "Content-Type": "application/json" } }))
    .mockRejectedValueOnce(new Error("private"));
  for (const code of ["immich_response", "immich_access", "immich_response", "immich_unreachable"]) {
    await expect(connect().albums()).rejects.toMatchObject({ code, message: expect.not.stringContaining("private") });
  }
  expect(request).toHaveBeenCalledTimes(4);
});

it("rejects older unscoped responses, cursor loops and conflicting copies of an asset", async () => {
  request.mockResolvedValueOnce(Response.json({ assets: { items: [raw], nextPage: "2" } }))
    .mockResolvedValueOnce(Response.json({ assets: { items: [raw], nextCursor: null, nextPage: "2" } }))
    .mockResolvedValueOnce(page([raw], "repeat")).mockResolvedValueOnce(page([raw], "repeat"))
    .mockResolvedValueOnce(page([raw, { ...raw, originalPath: "/elsewhere.mp4" }]));
  for (let i = 0; i < 4; i++) await expect(connect().videos("shared")).rejects.toMatchObject({ code: "immich_response" });
  expect(request).toHaveBeenCalledTimes(5);
});

it("stops paging and refuses subsequent requests after disconnect", async () => {
  const stop = new AbortController();
  const client = connect(origin, stop.signal);
  request.mockImplementationOnce(async () => {
    stop.abort();
    return page([raw], "more");
  });
  await expect(client.videos("shared")).rejects.toMatchObject({ name: "AbortError" });
  await expect(client.albums()).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledTimes(1);
});

it("fails visibly instead of returning a partial album when pagination never ends", async () => {
  let n = 0;
  request.mockImplementation(async () => page([], String(++n)));
  await expect(connect().videos("shared")).rejects.toMatchObject({ code: "immich_large_album" });
  expect(n).toBe(400);
});

it("extracts capture dimensions and file size without exposing GPS, people or other EXIF", async () => {
  const exifInfo = { fileSizeInByte: 8_000_000_000, exifImageWidth: 3840, exifImageHeight: 2160, latitude: 12, city: "private" };
  request.mockResolvedValueOnce(page([
    { ...raw, width: 2160, height: 3840, isFavorite: true, exifInfo },
    { ...raw, id: "shared", width: null, height: null, isFavorite: false, exifInfo },
    { ...raw, id: "hidden", hasMetadata: false, exifInfo },
  ]));
  const videos = await connect().videos("shared");
  expect(videos[0]).toMatchObject({ width: 2160, height: 3840, size: 8_000_000_000, favorite: true, durationMs: 12345 });
  expect(videos[1]).toMatchObject({ width: 3840, height: 2160, favorite: false });
  expect(videos[2]?.size).toBeUndefined();
  expect(JSON.stringify(videos)).not.toMatch(/latitude|private|exifInfo/);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

it("requests only generated stills and returns no upstream headers or filenames", async () => {
  const client = connect();
  for (const preview of [false, true]) {
    request.mockResolvedValueOnce(new Response(png, { headers: {
      "Content-Type": "image/png", "Content-Disposition": "attachment; filename=private", "Set-Cookie": "private",
    } }));
    const response = await client.thumbnail("a", preview);
    expect(response.status).toBe(200);
    expect(Object.fromEntries(response.headers)).toEqual({
      "content-type": "image/png", "cache-control": "no-store", "content-length": String(png.length), "x-content-type-options": "nosniff",
    });
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(request).toHaveBeenLastCalledWith(origin + "/api/assets/a/thumbnail?size=" + (preview ? "preview" : "thumbnail"),
      expect.objectContaining({ redirect: "error", credentials: "omit", headers: expect.objectContaining({ "x-api-key": key }) }));
  }
});

it("rejects untrusted IDs, redirects, false MIME types, large stills and excessive dimensions", async () => {
  const client = connect();
  await expect(client.thumbnail("../a/original?")).rejects.toMatchObject({ code: "immich_preview" });
  await expect(client.previewVideo("../a")).rejects.toMatchObject({ code: "immich_preview" });
  expect(request).not.toHaveBeenCalled();
  const huge = Buffer.from(png);
  huge.writeUInt32BE(99999, 16);
  huge.writeUInt32BE(99999, 20);
  const headers = { "Content-Type": "image/png" };
  for (const response of [
    Response.redirect(origin + "/api/assets/a/original"),
    new Response("<svg/>", { headers }), new Response(png, { headers: { "Content-Type": "image/webp" } }),
    new Response(huge, { headers }), new Response(png, { headers: { ...headers, "Content-Length": "99999999" } }),
    new Response(Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]), { headers }),
  ]) {
    request.mockResolvedValueOnce(response);
    await expect(client.thumbnail("a", true)).rejects.toMatchObject({ code: "immich_preview" });
  }
  request.mockResolvedValueOnce(new Response("private", { status: 403 }));
  await expect(client.thumbnail("a")).rejects.toThrow("asset.view");
});

it("never requests playback without a known positive original size", async () => {
  const client = connect();
  for (const exifInfo of [undefined, null, {}, { fileSizeInByte: null }, { fileSizeInByte: 0 }]) {
    request.mockResolvedValueOnce(page([{ ...raw, exifInfo }]));
    await expect(client.previewVideo(raw.id)).rejects.toMatchObject({ code: "immich_preview" });
  }
  expect(request).toHaveBeenCalledTimes(5);
  for (const [url] of request.mock.calls) expect(url).toBe(origin + "/api/search/metadata");
});

const sized = { ...raw, exifInfo: { fileSizeInByte: 1_000_000 } };

it("checks for an encoded copy inside the album before requesting one bounded MP4 range", async () => {
  const bytes = await ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=64x96:d=1", "-c:v", "libx264",
    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
  request.mockResolvedValueOnce(page([sized])).mockResolvedValueOnce(new Response(new Uint8Array(bytes), { status: 206, headers: {
    "Content-Type": "video/mp4", "Content-Range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
  } }));
  const result = await connect().previewVideo(raw.id, "shared");
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toBe("video/mp4");
  expect(Buffer.from(await result.arrayBuffer())).toEqual(bytes);
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(request.mock.calls[0]![1]?.body)).filter).toEqual({
    id: { eq: raw.id }, albumIds: { any: ["shared"] }, type: { eq: "VIDEO" }, isEncoded: { eq: true },
  });
  expect(request).toHaveBeenLastCalledWith(origin + "/api/assets/clip-1/video/playback", expect.objectContaining({
    redirect: "error", headers: expect.objectContaining({ Range: "bytes=0-8388607", "x-api-key": key }),
  }));
});

it("doesn’t play missing proxies, unbounded responses, likely originals or MP4 data without an index", async () => {
  const client = connect();
  for (const items of [[], [{ ...sized, id: "other" }], [{ ...sized, isTrashed: true }]]) {
    request.mockResolvedValueOnce(page(items));
    await expect(client.previewVideo(raw.id)).rejects.toMatchObject({ code: "immich_preview" });
  }
  expect(request).toHaveBeenCalledTimes(3);
  const unindexed = Buffer.from("0000000c6674797069736f6d0000000c6d6461746d6f6f76", "hex");
  for (const [status, range, type] of [
    [200, "", "video/mp4"], [206, "bytes 0-8388608/9999999", "video/mp4"], [206, "bytes 1-24/25", "video/mp4"],
    [206, "bytes 0-23/24", "text/html"], [206, "bytes 0-23/24", "video/mp4"],
  ] as const) {
    request.mockResolvedValueOnce(page([sized])).mockResolvedValueOnce(new Response(unindexed, { status, headers: {
      "Content-Type": type, "Content-Range": range,
    } }));
    await expect(client.previewVideo(raw.id)).rejects.toMatchObject({ code: "immich_preview" });
  }
  const cancel = vi.fn();
  request.mockResolvedValueOnce(page([{ ...raw, exifInfo: { fileSizeInByte: 100 } }]))
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), {
      status: 206, headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-99/100" },
    }));
  await expect(client.previewVideo(raw.id)).rejects.toMatchObject({ code: "immich_preview" });
  expect(cancel).toHaveBeenCalledOnce();
});
