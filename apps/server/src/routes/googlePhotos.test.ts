import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import * as auth from "../services/googlePhotosAuth.js";

const pickerUri = "https://photos.google.com/picker/selected";
const createdAt = "2026-12-02T13:54:11Z";
const source = "https://lh3.googleusercontent.com/private";
const photo = {
  id: "pic", createTime: createdAt, type: "PHOTO",
  mediaFile: { baseUrl: source, filename: "rose.jpg", mimeType: "image/jpeg", mediaFileMetadata: { width: 900, height: 1200 } },
};
const clip = {
  id: "clip", createTime: createdAt, type: "VIDEO",
  mediaFile: { baseUrl: source + "video", filename: "take.mov", mimeType: "video/quicktime",
    mediaFileMetadata: { width: 1920, height: 1080, videoMetadata: { processingStatus: "READY" } } },
};
const bytes = Buffer.from("fixture");
let folder: string, project: string, picker: string, imports: string;
let workspace: ScarletApp;
let google: ReturnType<typeof vi.fn<typeof fetch>>;
const call = (path: string, body?: unknown, token = editorToken(workspace.ctx)) => workspace.app.request(path, {
  method: body === undefined ? "GET" : "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const start = async () => {
  const response = await call(picker, {});
  expect(response.status).toBe(200);
  const session = await response.json() as { sessionId: string; pickerUri: string; pollAfterMs: number };
  expect(session).toMatchObject({ pickerUri, pollAfterMs: 1000 });
  return picker + "/" + session.sessionId;
};
const selection = async (url: string) => (await call(url, {})).json();
const jobs = async () => (await call(imports)).json();
const files = () => workspace.ctx.repos.projects.listMedia(project);
const downloads = () => google.mock.calls.filter(([url]) => String(url).startsWith(source));
const deletes = () => google.mock.calls.filter(([, init]) => init?.method === "DELETE");
let items: unknown[], ready: boolean, selected: boolean, length: number;
let mediaBytes: Buffer;
let sessionCount: number;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "scarlet-photos-"));
  workspace = createApp({ dataDir: folder, skillsSeedDir: join(folder, "empty"), log: () => {} });
  workspace.ctx.speakers.beside = false;
  vi.spyOn(workspace.ctx.render, "probeMedia").mockImplementation(async file => file.endsWith(".jpg")
    ? { kind: "image", duration: 0, hasAudio: false } : { kind: "video", duration: 12, hasAudio: false });
  vi.spyOn(auth, "googlePhotosStatus").mockReturnValue({ configured: true, connected: true, connecting: false, allowLinked: false });
  vi.spyOn(auth, "googlePhotosToken").mockResolvedValue("test-bearer");
  project = workspace.ctx.repos.projects.insert(createProject("Studio")).id;
  const routes = "/api/connectors/google-photos/projects/" + project;
  picker = routes + "/picker";
  imports = routes + "/imports";
  items = [photo, clip];
  ready = selected = true;
  mediaBytes = bytes;
  sessionCount = 0;
  length = bytes.length;
  google = vi.fn<typeof fetch>(async (url, init) => {
    const target = new URL(String(url));
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-bearer");
    if (target.href.startsWith(source)) {
      expect(init?.redirect).toBe("manual");
      return new Response(new Uint8Array(mediaBytes), { headers: { "content-length": String(length) } });
    }
    expect(init?.redirect).toBe("error");
    expect(target.origin).toBe("https://photospicker.googleapis.com");
    if (init?.method === "DELETE") return Response.json({});
    if (target.pathname === "/v1/sessions" && init?.method === "POST") return Response.json({
      id: "private-session-" + ++sessionCount, pickerUri, expireTime: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
      pollingConfig: { pollInterval: "1s", timeoutIn: "60s" },
    });
    if (target.pathname === "/v1/sessions/private-session-" + sessionCount) return Response.json({
      mediaItemsSet: selected, pollingConfig: { pollInterval: "1.5s", timeoutIn: "59s" },
    });
    if (target.pathname !== "/v1/mediaItems" || target.searchParams.get("sessionId") !== "private-session-" + sessionCount) throw Error("Unexpected request");
    if (!target.searchParams.get("pageToken")) return Response.json({ mediaItems: items.slice(0, 1), nextPageToken: "second" });
    return Response.json({ mediaItems: ready ? items.slice(1) : [{ ...clip, mediaFile: {
      ...clip.mediaFile, mediaFileMetadata: { videoMetadata: { processingStatus: "PROCESSING" } },
    } }] });
  });
  vi.stubGlobal("fetch", google);
});
afterEach(async () => {
  await workspace.ctx.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

it("polls the Picker, shows metadata across pages and downloads exactly the confirmed items once", async () => {
  selected = false;
  const url = await start();
  expect(url).not.toContain("private-session");
  expect(await selection(url)).toEqual({ pending: true, pollAfterMs: 1500 });
  selected = true;
  const result = await selection(url);
  expect(result).toEqual({ pending: false, files: [
    { id: "pic", name: "rose.jpg", kind: "image", width: 900, height: 1200, createdAt, ready: true, alreadyImported: false },
    { id: "clip", name: "take.mov", kind: "video", width: 1920, height: 1080, createdAt, ready: true, alreadyImported: false },
  ] });
  expect(downloads()).toHaveLength(0);
  expect(files()).toHaveLength(0);
  expect((await call(url + "/import", { ids: ["pic", "bad"] })).status).toBe(400);
  expect((await call(url + "/import", { ids: ["pic", "clip"] })).status).toBe(202);
  await vi.waitFor(async () => {
    expect(await jobs()).toEqual([]);
    expect(deletes()).toHaveLength(1);
  }, { timeout: 10_000 });
  expect(downloads().map(([url]) => String(url))).toEqual([source + "=d", source + "video=dv"]);
  expect(files().map(f => f.googlePhotos)).toEqual([
    { id: "pic", createdAt, transcoded: false }, { id: "clip", createdAt, transcoded: true },
  ]);
  for (const file of files()) expect(readFileSync(join(workspace.ctx.paths.media(project), file.path))).toEqual(bytes);
  const repeat = await start();
  expect(await selection(repeat)).toMatchObject({ files: [{ alreadyImported: true }, { alreadyImported: true }] });
  expect((await call(repeat + "/import", { ids: ["clip"] })).status).toBe(202);
  expect(downloads()).toHaveLength(2);
  expect(deletes()).toHaveLength(2);
});

it("closes both selections when the same file is picked during a download", async () => {
  const pending = Promise.withResolvers<Response>();
  const request = google.getMockImplementation()!;
  google.mockImplementation((url, init) => String(url).startsWith(source) ? pending.promise : request(url, init));
  try {
    for (let i = 0; i < 2; i++) {
      const url = await start();
      await selection(url);
      expect((await call(url + "/import", { ids: ["pic"] })).status).toBe(202);
    }
    await vi.waitFor(() => expect(downloads()).toHaveLength(1));
    expect(deletes()).toHaveLength(0);
  } finally {
    pending.resolve(new Response(new Uint8Array(bytes)));
  }
  await vi.waitFor(() => expect(deletes()).toHaveLength(2));
  expect(files()).toHaveLength(1);
  expect(downloads()).toHaveLength(1);
  expect(await jobs()).toEqual([]);
});

it("refuses arbitrary imports and cross-project use, even with a valid session", async () => {
  expect((await call(picker, {}, accessToken(workspace.ctx))).status).toBe(403);
  const url = await start();
  expect((await call(url + "/import", { ids: ["pic"] })).status).toBe(400);
  await selection(url);
  const other = workspace.ctx.repos.projects.insert(createProject("Other")).id;
  expect((await call(url.replace(project, other) + "/import", { ids: ["clip"] })).status).toBe(404);
  expect((await call(imports, { files: [] })).status).toBe(403);
  expect((await call("/api/connectors/google-photos/search", { query: "a" })).status).toBe(403);
  expect((await call(url + "/import", { ids: ["clip"] }, accessToken(workspace.ctx))).status).toBe(403);
  expect(downloads()).toHaveLength(0);
  expect((await call(url + "/cancel", {})).status).toBe(200);
  expect(deletes()).toHaveLength(1);
});

it("never downloads a processing video or a file from an unexpected domain", async () => {
  ready = false;
  const url = await start();
  expect(await selection(url)).toMatchObject({ files: [{ ready: true }, { ready: false }] });
  expect((await call(url + "/import", { ids: ["clip"] })).status).toBe(400);
  await call(url + "/cancel", {});
  ready = true;
  items = [{ ...photo, mediaFile: { ...photo.mediaFile, baseUrl: "https://invalid.example/image" } }];
  expect((await call(await start(), {})).status).toBe(502);
  expect(downloads()).toHaveLength(0);
});

it("removes incomplete downloads and reports a retryable failure", async () => {
  length++;
  const url = await start();
  await selection(url);
  await call(url + "/import", { ids: ["pic"] });
  await vi.waitFor(async () => expect(await jobs()).toMatchObject([{ state: "failed" }]));
  expect(files()).toHaveLength(0);
  expect(readdirSync(workspace.ctx.paths.media(project))).toEqual([]);
  expect(deletes()).toHaveLength(1);
});

it("lets a standalone client start and wait, with an editor confirming in the matching project", async () => {
  publishDesktopSession(workspace.ctx, 49152);
  const token = JSON.parse(readFileSync(join(folder, "desktop-session.json"), "utf8")).token as string;
  const route = "/api/projects/" + project + "/google-photos/picker";
  expect((await call(route, {}, accessToken(workspace.ctx))).status).toBe(403);
  const response = await call(route, {}, token);
  expect(response.status).toBe(200);
  const session = await response.json() as { sessionId: string };
  const url = picker + "/" + session.sessionId;
  const wait = () => call(route + "/" + session.sessionId, undefined, token).then(r => r.json());
  expect(await (await call(picker)).json()).toEqual({ session });
  expect((await call(url, {}, token)).status).toBe(403);
  expect((await call(url + "/import", { ids: ["clip"] }, token)).status).toBe(403);
  await selection(url);
  expect(await wait()).toEqual({ state: "waiting", mediaIds: [] });
  expect(downloads()).toHaveLength(0);
  const approved = await call(url + "/import", { ids: ["clip"] });
  expect(await approved.json()).toMatchObject({ imports: [{ transcoded: true, name: "take.mov" }] });
  await vi.waitFor(async () => expect(await wait()).toMatchObject({ state: "done", mediaIds: [expect.any(String)] }));
  expect(await wait()).toEqual({ state: "done", mediaIds: [files()[0]!.id] });
  expect(downloads()).toHaveLength(1);
  expect((await call(route + "/" + session.sessionId, undefined, token)).headers.get("cache-control")).toBe("no-store");
  expect((await call(picker)).status).toBe(200);
  expect(await (await call(picker)).json()).toEqual({ session: null });
});

it("discards unconfirmed choices on disconnect and refuses old sessions", async () => {
  const url = await start();
  await selection(url);
  vi.spyOn(auth, "disconnectGooglePhotos").mockReturnValue({ configured: true, connected: false, connecting: false, allowLinked: false });
  expect((await call("/api/connectors/google-photos/disconnect", {})).status).toBe(200);
  expect(deletes()).toHaveLength(1);
  expect((await call(url + "/import", { ids: ["pic"] })).status).toBe(410);
  expect(downloads()).toHaveLength(0);
});

it("keeps the selection intact across repeated starts and relists a video after processing", async () => {
  ready = false;
  const url = await start();
  expect(await (await call(picker, {})).json()).toMatchObject({ sessionId: url.split("/").at(-1), resumed: true });
  expect(await selection(url)).toMatchObject({ files: [{ ready: true }, { ready: false }] });
  ready = true;
  expect(await selection(url)).toMatchObject({ files: [{ ready: true }, { ready: true }] });
  expect(downloads()).toHaveLength(0);
  expect((await call(url + "/cancel", {})).status).toBe(200);
  expect(deletes()).toHaveLength(1);
});

it("reads and imports a playable video even without a content length", async () => {
  const movie = join(folder, "test.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=320x180:d=1", "-c:v", "libx264", "-y", movie]);
  vi.mocked(workspace.ctx.render.probeMedia).mockRestore();
  mediaBytes = readFileSync(movie);
  const mock = google.getMockImplementation()!;
  google.mockImplementation((url, init) => String(url).startsWith(source)
    ? Promise.resolve(new Response(new Uint8Array(mediaBytes))) : mock(url, init));
  const url = await start();
  await selection(url);
  await call(url + "/import", { ids: ["clip"] });
  await vi.waitFor(async () => expect(await jobs()).toEqual([]), { timeout: 10_000 });
  expect(files()).toMatchObject([{ kind: "video", duration: 1, width: 320, height: 180, googlePhotos: { transcoded: true } }]);
  expect(readFileSync(join(workspace.ctx.paths.media(project), files()[0]!.path))).toEqual(mediaBytes);
  expect(workspace.ctx.repos.projects.header(project)!.settings).toMatchObject({ width: 320, height: 180 });
});

it("stops polling and deletes the Google session at the provider’s timeout", async () => {
  selected = false;
  const url = await start();
  expect(await selection(url)).toMatchObject({ pending: true });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
  try {
    expect((await call(url, {})).status).toBe(410);
    expect((await call(url + "/import", { ids: ["pic"] })).status).toBe(410);
    expect(deletes()).toHaveLength(1);
  } finally {
    clock.mockRestore();
  }
  expect(downloads()).toHaveLength(0);
});

it("reselects a failed item using the new session without leaving a duplicate job", async () => {
  length++;
  const first = await start();
  await selection(first);
  await call(first + "/import", { ids: ["pic"] });
  await vi.waitFor(async () => expect(await jobs()).toMatchObject([{ state: "failed" }]));
  length = bytes.length;
  const again = await start();
  await selection(again);
  await call(again + "/import", { ids: ["pic"] });
  await vi.waitFor(async () => expect(await jobs()).toEqual([]));
  expect(files()).toMatchObject([{ googlePhotos: { id: "pic" } }]);
  expect(deletes()).toHaveLength(2);
});

it("imports a redirected video under the format it arrived in, and a picture with transparency", async () => {
  const movie = join(folder, "test.mp4"), logo = join(folder, "logo.png");
  await ffmpeg(["-f", "lavfi", "-i", "color=blue:size=320x180:d=1", "-c:v", "libx264", "-y", movie]);
  await ffmpeg(["-f", "lavfi", "-i", "color=green@0.5:size=64x36,format=rgba", "-frames:v", "1", "-y", logo]);
  vi.mocked(workspace.ctx.render.probeMedia).mockRestore();
  items = [{ id: "pic", type: "PHOTO", mediaFile: { baseUrl: source } }, clip];
  const edge = "https://video-downloads.googleusercontent.com/signed";
  const mock = google.getMockImplementation()!;
  google.mockImplementation(async (url, init) => {
    if (String(url) === source + "=d") return new Response(new Uint8Array(readFileSync(logo)));
    if (String(url) === source + "video=dv") return new Response(null, { status: 302, headers: { location: edge } });
    if (String(url) === edge) return new Response(new Uint8Array(readFileSync(movie)));
    return mock(url, init);
  });
  const url = await start();
  await selection(url);
  await call(url + "/import", { ids: ["pic", "clip"] });
  await vi.waitFor(async () => expect(await jobs()).toEqual([]), { timeout: 10_000 });
  expect(files()).toMatchObject([
    { name: "Google Photos photo.png", kind: "graphic", path: expect.stringMatching(/\.png$/) },
    { name: "take.mp4", kind: "video", path: expect.stringMatching(/\.mp4$/), originalPlaybackType: expect.stringContaining("video/mp4") },
  ]);
  expect(files()[0]!.googlePhotos).toEqual({ id: "pic", transcoded: false });
});

it("renews download links for a confirmed queue that outlasts the hour", async () => {
  const pending = Promise.withResolvers<Response>();
  const mock = google.getMockImplementation()!;
  google.mockImplementation((url, init) => String(url) === source + "=d" ? pending.promise : mock(url, init));
  const url = await start();
  await selection(url);
  await call(url + "/import", { ids: ["pic", "clip"] });
  await vi.waitFor(() => expect(downloads()).toHaveLength(1));
  items = [photo, { ...clip, mediaFile: { ...clip.mediaFile, baseUrl: source + "renewed" } }];
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 3600_000);
  pending.resolve(new Response(new Uint8Array(bytes)));
  await vi.waitFor(async () => expect(await jobs()).toEqual([]));
  expect(downloads().map(([target]) => String(target))).toEqual([source + "=d", source + "renewed=dv"]);
  expect(files()).toHaveLength(2);
});

it("reports what arrived when Google’s own limit ends a confirmed queue", async () => {
  publishDesktopSession(workspace.ctx, 49152);
  const token = JSON.parse(readFileSync(join(folder, "desktop-session.json"), "utf8")).token as string;
  const url = await start();
  await selection(url);
  const pending = Promise.withResolvers<Response>();
  const mock = google.getMockImplementation()!;
  google.mockImplementation((target, init) => String(target) === source + "=d" ? pending.promise : mock(target, init));
  await call(url + "/import", { ids: ["pic", "clip"] });
  await vi.waitFor(() => expect(downloads()).toHaveLength(1));
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 24 * 3600_000);
  pending.resolve(new Response(new Uint8Array(bytes)));
  await vi.waitFor(async () => expect(await jobs()).toMatchObject([{ state: "failed" }]));
  const result = await call(`/api/projects/${project}/google-photos/picker/${url.split("/").at(-1)}`, undefined, token);
  expect(await result.json()).toMatchObject({ state: "failed", mediaIds: [files()[0]!.id] });
});
