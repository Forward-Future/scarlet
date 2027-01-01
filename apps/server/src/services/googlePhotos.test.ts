import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Ctx } from "../context.js";
import { pollPicker, selectedPhotos, startPicker, type PickedPhoto } from "./googlePhotos.js";
import * as auth from "./googlePhotosAuth.js";
import { deliveredName, downloadPhoto } from "./googlePhotosDownload.js";

const base = "https://lh3.googleusercontent.com/ppa/clip";
const signed = "https://video-downloads.googleusercontent.com/signed?expire=1";
const clip: PickedPhoto = { id: "clip", name: "take.MOV", kind: "video", ready: true, baseUrl: base };
const logs: string[] = [];
const ctx = { shutdown: new AbortController().signal, log: (line: string) => logs.push(line) } as unknown as Ctx;
let google: ReturnType<typeof vi.fn<typeof fetch>>;
const signal = new AbortController().signal;
const moved = (location: string, status = 302) => new Response("<html>Moved</html>", { status, headers: { location, "content-type": "text/html" } });
const media = (text: string, init?: ResponseInit) => new Response(new TextEncoder().encode(text), init);
const sent = () => google.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get("authorization")]);
const body = async (stream: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

beforeEach(() => {
  logs.length = 0;
  vi.spyOn(auth, "googlePhotosToken").mockImplementation(async (_ctx, _signal, refresh) => refresh ? "renewed" : "bearer");
  google = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", google);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([301, 302, 303, 307, 308])("follows a %i to Google’s video host without the sign-in", async status => {
  google.mockResolvedValueOnce(moved(signed, status)).mockResolvedValueOnce(media("movie", { headers: { "content-length": "5" } }));
  const stream = await downloadPhoto(ctx, clip, signal);
  expect(stream.size).toBe(5);
  expect(await body(stream)).toBe("movie");
  expect(sent()).toEqual([[base + "=dv", "Bearer bearer"], [signed, null]]);
  expect(google.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
});

it("keeps the sign-in on the same host and drops it for good after leaving", async () => {
  const edge = "https://rr1---sn-abc.googlevideo.com/videoplayback?id=1";
  google.mockResolvedValueOnce(moved("/ppa/next")).mockResolvedValueOnce(moved(signed))
    .mockResolvedValueOnce(moved(edge)).mockResolvedValueOnce(moved(base + "=again")).mockResolvedValueOnce(media("movie"));
  expect(await body(await downloadPhoto(ctx, clip, signal))).toBe("movie");
  expect(sent().map(([, header]) => header)).toEqual(["Bearer bearer", "Bearer bearer", null, null, null]);
});

it.each([
  "http://video-downloads.googleusercontent.com/x", "https://example.com/x", "https://googleusercontent.com.example.com/x",
  "https://evilgooglevideo.com/x", "https://accounts.google.com/x", "https://lh3.googleusercontent.com:8443/x",
  "https://user:pass@lh3.googleusercontent.com/x", "file:///etc/passwd", "https://[bad",
])("refuses a redirect to %s", async location => {
  google.mockResolvedValueOnce(moved(location));
  await expect(downloadPhoto(ctx, clip, signal)).rejects.toMatchObject({ code: "photos_download" });
  expect(google).toHaveBeenCalledOnce();
});

it("stops after a few redirects and keeps signed links out of the log", async () => {
  google.mockImplementation(async () => moved(signed));
  await expect(downloadPhoto(ctx, clip, signal)).rejects.toMatchObject({ code: "photos_download" });
  expect(google).toHaveBeenCalledTimes(6);
  google.mockReset().mockResolvedValueOnce(moved(signed)).mockResolvedValueOnce(new Response("", { status: 403 }));
  await expect(downloadPhoto(ctx, clip, signal)).rejects.toMatchObject({ code: "photos_download" });
  expect(logs.join()).toContain("403 from video-downloads.googleusercontent.com");
  expect(logs.join()).not.toMatch(/signed|ppa/);
});

it("renews the sign-in once on the listed host only", async () => {
  google.mockResolvedValueOnce(new Response("", { status: 401 })).mockResolvedValueOnce(moved(signed))
    .mockResolvedValueOnce(new Response("", { status: 401 }));
  await expect(downloadPhoto(ctx, clip, signal)).rejects.toMatchObject({ code: "photos_download" });
  expect(sent().map(([, header]) => header)).toEqual(["Bearer bearer", "Bearer renewed", null]);
});

it("tries again when Google is briefly busy", async () => {
  google.mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(media("movie"));
  expect(await body(await downloadPhoto(ctx, clip, signal))).toBe("movie");
  expect(google).toHaveBeenCalledTimes(2);
});

it("ignores the packed length of a compressed download", async () => {
  google.mockResolvedValueOnce(media("unpacked", { headers: { "content-encoding": "gzip", "content-length": "3" } }));
  const stream = await downloadPhoto(ctx, clip, signal);
  expect(new Headers(google.mock.calls[0]![1]?.headers).get("accept-encoding")).toBe("identity");
  expect(stream.size).toBe(0);
  expect(stream.headers["content-length"]).toBeUndefined();
  expect(await body(stream)).toBe("unpacked");
});

const boxed = (brand: string) => Buffer.from(`\0\0\0\x18ftyp${brand}\0\0\0\0isommp42`, "latin1");
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
it.each([
  ["take.MOV", "video", boxed("isom"), "take.mp4"],
  ["old.avi", "video", boxed("mp42"), "old.mp4"],
  ["take.MOV", "video", boxed("qt  "), "take.MOV"],
  ["take.m4v", "video", boxed("isom"), "take.m4v"],
  ["Google Photos video", "video", boxed("isom"), "Google Photos video.mp4"],
  ["trip 12.05", "video", boxed("isom"), "trip 12.05.mp4"],
  ["screen.mp4", "video", Buffer.from("\x1a\x45\xdf\xa3....webm", "latin1"), "screen.webm"],
  ["IMG_1.HEIC", "image", jpeg, "IMG_1.jpg"],
  ["IMG_1.JPEG", "image", jpeg, "IMG_1.JPEG"],
  ["IMG_1.heif", "image", boxed("heic"), "IMG_1.heic"],
  ["raw.dng", "image", Buffer.from("II*\0\x08\0\0\0", "latin1"), "raw.dng"],
  ["odd.mov", "video", jpeg, "odd.mov"],
] as const)("names %s (%s) after what arrived", (name, kind, head, expected) => {
  expect(deliveredName(name, kind, head)).toBe(expected);
});

it("reads odd items one by one and skips only those it can’t download", async () => {
  const file = { baseUrl: base, filename: "a.jpg", mimeType: "image/jpeg" };
  google.mockResolvedValueOnce(Response.json({ nextPageToken: "more" })).mockResolvedValueOnce(Response.json({ mediaItems: [
    { id: "zero", type: "PHOTO", createTime: "2026-12-02T13:54:11.123456789Z", mediaFile: { ...file, mediaFileMetadata: { width: 0, height: -1 } } },
    { id: "bare", type: "PHOTO", mediaFile: { baseUrl: base } },
    { id: "offset", type: "TYPE_UNSPECIFIED", createTime: "2026-12-02T13:54:11+02:00",
      mediaFile: { ...file, filename: "", mimeType: "video/mp4", mediaFileMetadata: { videoMetadata: { processingStatus: "READY" } } } },
    { id: "untyped", createTime: "yesterday", mediaFile: { ...file, mediaFileMetadata: null } },
    { id: "status", type: "VIDEO", mediaFile: { ...file, mediaFileMetadata: { width: 10, height: 20, videoMetadata: {} } } },
    { id: "motion", type: "PHOTO", mediaFile: { ...file, mediaFileMetadata: { videoMetadata: { processingStatus: "PROCESSING" } } } },
    { id: "unknown", type: "TYPE_UNSPECIFIED", mediaFile: { baseUrl: base } },
    { id: "nolink", type: "PHOTO", mediaFile: {} },
    { id: "elsewhere", type: "PHOTO", mediaFile: { baseUrl: "https://example.com/a" } },
    null,
  ] }));
  const files = [...(await selectedPhotos(ctx, "s")).values()].map(({ baseUrl: _, ...rest }) => rest);
  expect(files).toEqual([
    { id: "zero", name: "a.jpg", kind: "image", createdAt: "2026-12-02T13:54:11.123456789Z", ready: true },
    { id: "bare", name: "Google Photos photo", kind: "image", ready: true },
    { id: "offset", name: "Google Photos video", kind: "video", createdAt: "2026-12-02T11:54:11.000Z", ready: true },
    { id: "untyped", name: "a.jpg", kind: "image", ready: true },
    { id: "status", name: "a.jpg", kind: "video", width: 10, height: 20, ready: false },
    { id: "motion", name: "a.jpg", kind: "image", ready: true },
  ]);
  expect(logs).toEqual(["[connectors] Google Photos listed 4 item(s) Scarlet couldn’t use."]);
});

it("accepts any picker path on Google Photos and no other site", async () => {
  const pickerUri = "https://photos.google.com/integration/picker/auth/abc";
  google.mockResolvedValueOnce(Response.json({ id: "s", pickerUri, expireTime: "2027-01-07T10:00:00+01:00" }));
  expect(await startPicker(ctx)).toMatchObject({ pickerUri, expires: Date.parse("2027-01-07T09:00:00Z"), pollAfterMs: 3000 });
  google.mockResolvedValueOnce(Response.json({ id: "s", pickerUri }));
  expect((await startPicker(ctx)).expires).toBeUndefined();
  google.mockResolvedValueOnce(Response.json({ id: "s", pickerUri: "https://example.com/picker/abc" }))
    .mockResolvedValueOnce(new Response("", { status: 404 }));
  await expect(startPicker(ctx)).rejects.toMatchObject({ code: "photos_unavailable" });
});

it("explains Google’s documented refusals", async () => {
  const refuse = (code: number, status: string, message = "", reason?: string) => google.mockResolvedValueOnce(
    Response.json({ error: { code, status, message, details: reason ? [{ reason }] : [] } }, { status: code }));
  refuse(400, "FAILED_PRECONDITION");
  await expect(startPicker(ctx)).rejects.toMatchObject({ code: "photos_no_account" });
  refuse(429, "RESOURCE_EXHAUSTED");
  await expect(startPicker(ctx)).rejects.toMatchObject({ code: "photos_rate_limited" });
  refuse(403, "PERMISSION_DENIED", "Session has expired.");
  await expect(pollPicker(ctx, "s")).rejects.toMatchObject({ code: "photos_expired" });
  refuse(403, "PERMISSION_DENIED", "private detail", "SERVICE_DISABLED");
  await expect(pollPicker(ctx, "s")).rejects.toMatchObject({ code: "photos_access" });
  expect(logs.join()).toContain("SERVICE_DISABLED");
  expect(logs.join()).not.toContain("private detail");
});
