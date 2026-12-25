import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it as vitestIt, vi } from "vitest";
import { partedIt } from "../../../../test/parts";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, type WsEvent, type YouTubePublishRequest, type YouTubeUploadJob } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, localUser } from "../auth.js";
import { openDb } from "../db.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import { pruneCaches } from "./storage.js";
import { storeVersion } from "./timeline.js";
import { getYouTubeStatus } from "./youtubeAuth.js";

/** A full run spreads this file's tests over youtubePublish.part*.test.ts. */
const it = partedIt(vitestIt);
import {
  cancelYouTubeUpload,
  getYouTubeUpload,
  isUploadActive,
  listProjectYouTubeUploads,
  mapYouTubeApiError,
  recoverYouTubeUploads,
  startYouTubePublish,
} from "./youtubePublish.js";

// Google is a fake fetch that keeps a resumable session the way YouTube does; the render is a stand-in file, so no
// FFmpeg runs. Everything between (the queue, the job, the chunk loop, the stored sign-in) is the real engine.
const GOOGLE = "https://google.test";
const UPLOAD = "https://upload.test";
const SESSION = `${UPLOAD}/upload/session/1`;
const CHUNK = 256 * 1024;

interface Call { url: string; method: string; headers: Headers; body?: RequestInit["body"]; signal?: AbortSignal | null }
type Reply = (call: Call) => Response | Promise<Response>;

let directory: string;
let workspace: ScarletApp;
let project: Project;
let version: string;
let calls: Call[];
let logs: string[];
let events: YouTubeUploadJob[];
let reports: Array<{ event: string; properties: Record<string, unknown> }>;
let renderBytes: number;
let renderError: string | null;
let openRender: (() => void) | null;
let renderGate: Promise<void> | null;
let onInit: Reply;
let onChunk: Reply;
let onProbe: Reply;
let onToken: Reply;
let onChannel: Reply;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const rangeOf = (call: Call) => call.headers.get("content-range") ?? "";
const chunks = () => calls.filter(c => c.url === SESSION && !rangeOf(c).startsWith("bytes */"));
const probes = () => calls.filter(c => c.url === SESSION && rangeOf(c).startsWith("bytes */"));
const inits = () => calls.filter(c => c.url.startsWith(`${UPLOAD}/upload/youtube/v3/videos`));

/** YouTube's own answer to a chunk: 308 with what it holds until the last byte, then the video. */
const youtubeChunk: Reply = call => {
  const [, end, total] = /bytes \d+-(\d+)\/(\d+)/.exec(rangeOf(call))!.map(Number);
  return end! + 1 < total! ? new Response(null, { status: 308, headers: { Range: `bytes=0-${end}` } }) : json(200, { id: "vid_123" });
};
/** YouTube's answer to a status check: the bytes it holds so far. */
const holding = (bytes: number): Reply => () => new Response(null, { status: 308, headers: bytes ? { Range: `bytes=0-${bytes - 1}` } : {} });
const dropped: Reply = () => { throw new TypeError("fetch failed"); };
const unavailable: Reply = () => json(503, {});
const quotaUsedUp: Reply = () => json(403, { error: { message: "You have exceeded your quota.", errors: [{ reason: "quotaExceeded" }] } });
/** A reply that goes wrong `times` times before it comes, as through an outage. */
const failing = (times: number, failure: Reply, reply: Reply): Reply => call => (times-- > 0 ? failure : reply)(call);

const fakeFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const call: Call = { url: String(input), method: init.method ?? "GET", headers: new Headers(init.headers), body: init.body, signal: init.signal };
  calls.push(call);
  if (call.url === `${GOOGLE}/token`) return onToken(call);
  if (call.url === `${GOOGLE}/youtube/v3/channels?part=snippet&mine=true`) return onChannel(call);
  if (call.url === SESSION) return rangeOf(call).startsWith("bytes */") ? onProbe(call) : onChunk(call);
  if (call.url.startsWith(`${UPLOAD}/upload/youtube/v3/videos`)) return onInit(call);
  return new Response("not found", { status: 404 });
}) as typeof fetch;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-youtube-publish-test-"));
  calls = [];
  logs = [];
  events = [];
  reports = [];
  renderBytes = 2 * CHUNK + 1000;
  renderError = null;
  renderGate = null;
  openRender = null;
  onInit = () => new Response(null, { status: 200, headers: { Location: SESSION } });
  onChunk = youtubeChunk;
  onProbe = () => new Response(null, { status: 200 });
  onToken = () => json(200, { access_token: "ya29.refreshed", expires_in: 3600 });
  onChannel = () => json(200, { items: [{ id: "first", snippet: { title: "First" } }] });
  workspace = createApp({
    dataDir: directory,
    skillsSeedDir: join(directory, "empty-seed"),
    env: { SCARLET_YOUTUBE_CLIENT_ID: "client-id-1234567890.apps.googleusercontent.com" },
    log: line => logs.push(line),
    render: {
      ...scarletRenderAdapter,
      async renderFullCached(_project, _timeline, _cache, file, opts) {
        opts.onProgress?.(0.5);
        if (renderGate) await renderGate;
        if (renderError) throw new Error(renderError);
        writeFileSync(file, Buffer.alloc(renderBytes, 7));
      },
    },
    youtube: { tokenUrl: `${GOOGLE}/token`, apiBaseUrl: GOOGLE, uploadBaseUrl: `${UPLOAD}/`, uploadChunkBytes: 1, fetch: fakeFetch },
    telemetry: { posthogKey: "phc_test", fetch: async (_url, init) => {
      reports.push(...(JSON.parse(String(init!.body)) as { batch: typeof reports }).batch);
      return new Response(null, { status: 200 });
    } },
  });
  const { ctx } = workspace;
  project = ctx.repos.projects.insert(createProject("Publish"));
  ctx.repos.projects.putMedia(project.id, { id: "camera", kind: "video", name: "Camera", path: "camera.mp4", duration: 30, hasAudio: true }, "ready");
  version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 30 }]), { parent: null }).version;
  ctx.repos.projects.update(project.id, { head: version });
  ctx.bus.on("ws", (ev: WsEvent) => { if (ev.type === "youtube.upload.updated") events.push(ev.upload); });
  signIn();
});

afterEach(async () => {
  openRender?.();
  vi.useRealTimers();
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

/** An older engine's plain token file, which the store still reads. */
function signIn(tokens: Record<string, unknown> = {}) {
  writeFileSync(workspace.ctx.paths.youtubeAuth, JSON.stringify({
    version: 1, accessToken: "ya29.current", refreshToken: "1//refresh", expiresAt: Date.now() + 3_600_000, ...tokens,
  }), { mode: 0o600 });
}

function holdRender() {
  renderGate = new Promise<void>(resolve => { openRender = () => { renderGate = null; openRender = null; resolve(); }; });
}

const settle = async () => { while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]); };

async function api<T>(method: string, path: string, body?: unknown) {
  const res = await workspace.app.request(`/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${editorToken(workspace.ctx)}`, ...(body !== undefined && { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as T & { error?: { code: string; message: string } } };
}

const request = (patch: Partial<YouTubePublishRequest> = {}): YouTubePublishRequest =>
  ({ title: "Final cut", description: "Chapters", visibility: "private", quality: "delivery", ...patch });

function publish(patch: Partial<YouTubePublishRequest> = {}) {
  return startYouTubePublish(workspace.ctx, localUser(workspace.ctx), project.id, request(patch));
}

async function publishAndSettle(patch: Partial<YouTubePublishRequest> = {}) {
  const job = publish(patch);
  await settle();
  return getYouTubeUpload(workspace.ctx, job.id)!;
}

/** Render the delivery file once, so publishes reuse it and go straight to uploading. */
async function prerender() {
  workspace.ctx.renders.request({ projectId: project.id, version, kind: "full", range: null, quality: "delivery", exportOptions: undefined });
  await settle();
}

/** Drives the retry pauses with fake timers while the real file reads and fake replies run, until the upload ends or `stop`. */
async function runClock(id: string, step = 100, stop = () => false) {
  // Bounded by real time, not a count of turns: the upload reads its file for real, and on a slow Linux runner 200 turns
  // ended with a retry still waiting on the fake clock, which never fired once real timers were back (2026-11-29).
  for (const until = Date.now() + 60_000; Date.now() < until && !stop() && isUploadActive(getYouTubeUpload(workspace.ctx, id)!.phase);) {
    await new Promise(resolve => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(step);
  }
}

/** The quick retries are over and the upload waits for YouTube to be back. */
const untilItWaits = (id: string) => runClock(id, 100, () => logs.some(line => line.startsWith(`[youtube] upload waiting id=${id} `)));

/** The connection goes as the only chunk is sent: YouTube may have made the video, and the upload waits to ask. */
async function loseTheLastReply() {
  renderBytes = 1000;
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = dropped;
  onProbe = dropped;
  const { id } = publish();
  await untilItWaits(id);
  return id;
}

async function runOut(id: string, step?: number) {
  await runClock(id, step);
  vi.useRealTimers();
  await settle();
  return getYouTubeUpload(workspace.ctx, id)!;
}

it("rejects uploads with the agent host credential even when no task is named", async () => {
  const response = await workspace.app.request(`/api/projects/${project.id}/youtube/publish`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify(request({ visibility: "public", version })),
  });
  expect(response.status).toBe(403);
  expect(listProjectYouTubeUploads(workspace.ctx, project.id)).toEqual([]);
  expect(calls).toEqual([]);
});

it("keeps channel details and upload controls with the editor, even for an incomplete task identity", async () => {
  const path = `/api/projects/${project.id}/youtube`;
  for (const identity of [{ [TASK_HEADER]: "task" }, { [ATTEMPT_HEADER]: "start" }, { [TASK_HEADER]: "", [ATTEMPT_HEADER]: "" }]) {
    const headers = { Authorization: `Bearer ${editorToken(workspace.ctx)}`, "Content-Type": "application/json", ...identity };
    const upload = await workspace.app.request(`${path}/publish`, {
      method: "POST", headers, body: JSON.stringify(request({ visibility: "public", version })),
    });
    expect(upload.status).toBe(403);
    expect((await workspace.app.request("/api/youtube/uploads/unknown/cancel", { method: "POST", headers })).status).toBe(403);
    expect((await workspace.app.request("/api/settings/youtube", { headers })).status).toBe(403);
    expect((await workspace.app.request(`${path}/uploads`, { headers })).status).toBe(403);
    expect((await workspace.app.request("/api/youtube/uploads/unknown", { headers })).status).toBe(403);
    expect((await workspace.app.request(`${path}/chapters`, { headers })).status).toBe(200);
  }
  expect(listProjectYouTubeUploads(workspace.ctx, project.id)).toEqual([]);
  expect(events).toEqual([]);
  expect(calls).toEqual([]);
});

it("renders the edit, uploads it in resumable chunks and links to the finished video", async () => {
  const res = await api<{ upload: YouTubeUploadJob }>("POST", `/projects/${project.id}/youtube/publish`, {
    title: "My cut", description: "0:00 Intro", visibility: "unlisted",
  });
  expect(res.status).toBe(201);
  expect(res.json.upload).toMatchObject({ phase: "rendering", reusedRender: false, title: "My cut", visibility: "unlisted", version });
  await settle();

  const job = (await api<{ upload: YouTubeUploadJob }>("GET", `/youtube/uploads/${res.json.upload.id}`)).json.upload;
  const size = renderBytes;
  expect(job).toMatchObject({
    phase: "done", progress: 1, bytesUploaded: size, bytesTotal: size, videoId: "vid_123",
    studioUrl: "https://studio.youtube.com/video/vid_123/edit", watchUrl: "https://www.youtube.com/watch?v=vid_123",
  });
  expect(job.finishedAt).toBeTruthy();
  expect(events.some(e => e.phase === "rendering" && e.progress === 0.5)).toBe(true);
  expect(events.some(e => e.phase === "uploading" && e.bytesUploaded === 0 && e.bytesTotal === size)).toBe(true);

  const [init] = inits();
  expect(init!.url).toBe(`${UPLOAD}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`);
  expect(init!.headers.get("authorization")).toBe("Bearer ya29.current");
  expect(init!.headers.get("x-upload-content-length")).toBe(String(size));
  expect(init!.headers.get("x-upload-content-type")).toBe("video/mp4");
  expect(JSON.parse(String(init!.body))).toEqual({
    snippet: { title: "My cut", description: "0:00 Intro", categoryId: "22" },
    status: { privacyStatus: "unlisted", selfDeclaredMadeForKids: false },
  });
  // The chunk size is never under 256 KiB, whatever the setting asks.
  expect(chunks().map(rangeOf)).toEqual([`bytes 0-${CHUNK - 1}/${size}`, `bytes ${CHUNK}-${2 * CHUNK - 1}/${size}`, `bytes ${2 * CHUNK}-${size - 1}/${size}`]);
  expect(chunks().map(c => (c.body as Uint8Array).byteLength)).toEqual([CHUNK, CHUNK, 1000]);

  const [activity] = workspace.ctx.repos.activity.select("type = ?", ["youtube.published"]);
  expect(activity).toMatchObject({ projectId: project.id, summary: "Uploaded to YouTube (unlisted)", data: { version, videoId: "vid_123", visibility: "unlisted" } });
  expect((activity!.data as Record<string, unknown>).reusedRender).toBeUndefined();
  expect(logs).toContainEqual(expect.stringMatching(new RegExp(`^\\[youtube\\] upload complete id=${job.id} visibility=unlisted size_mb=1 upload=`)));
});

it("reports a first export when that export is an upload, and only the first", async () => {
  await publishAndSettle();
  await publishAndSettle();
  await workspace.ctx.telemetry.flush();
  expect(reports.filter(r => r.event === "export.finished").map(r => r.properties)).toMatchObject([
    { route: "youtube", firstExport: true }, { route: "youtube", firstExport: false },
  ]);
});

it("still reports a first export after an upload YouTube refused, with the edit changed since", async () => {
  const { ctx } = workspace;
  const accept = onInit;
  onInit = () => json(403, { error: { errors: [{ reason: "youtubeSignupRequired" }], message: "Unauthorized" } });
  expect((await publishAndSettle()).phase).toBe("failed");
  onInit = accept;
  version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 20 }]), { parent: version }).version;
  ctx.repos.projects.update(project.id, { head: version });
  expect((await publishAndSettle()).phase).toBe("done");
  await ctx.telemetry.flush();
  expect(reports.filter(r => r.event === "export.finished").map(r => r.properties)).toMatchObject([{ route: "youtube", firstExport: true }]);
});

it("uploads a render that is already finished straight away and lists uploads newest first", async () => {
  const first = await publishAndSettle();
  const second = publish({ title: "Again", visibility: "public" });
  expect(second).toMatchObject({ phase: "uploading", progress: 0, reusedRender: true, renderId: first.renderId });
  await settle();
  expect(getYouTubeUpload(workspace.ctx, second.id)).toMatchObject({ phase: "done", reusedRender: true });
  expect(logs).toContainEqual(expect.stringMatching(new RegExp(`^\\[youtube\\] upload complete id=${second.id} visibility=public reusedRender=true size_mb=1 upload=`)));
  const activities = workspace.ctx.repos.activity.select("type = ?", ["youtube.published"]);
  expect(activities.map(a => (a.data as Record<string, unknown>).reusedRender)).toContain(true);

  const listed = await api<{ uploads: YouTubeUploadJob[] }>("GET", `/projects/${project.id}/youtube/uploads`);
  expect(listed.json.uploads.map(u => u.id)).toEqual(listProjectYouTubeUploads(workspace.ctx, project.id).map(u => u.id));
  expect(new Set(listed.json.uploads.map(u => u.id))).toEqual(new Set([first.id, second.id]));
  const created = listed.json.uploads.map(u => u.createdAt);
  expect([...created].sort().reverse()).toEqual(created);
  expect(listProjectYouTubeUploads(workspace.ctx, "prj_other")).toEqual([]);
  expect((await api("GET", "/youtube/uploads/ytup_missing")).status).toBe(404);
});

it("publishes at preview size while caching is paused and reuses a finished preview when available", async () => {
  const { ctx } = workspace;
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  const quick = await publishAndSettle({ quality: "preview" });
  expect(quick.phase).toBe("done");
  expect(ctx.repos.renders.get(quick.renderId!)?.height).toBe(Math.min(ctx.settings().render.previewHeight, project.settings.height));

  ctx.repos.projects.update(project.id, { mediaPaused: false });
  const preview = ctx.renders.request({ projectId: project.id, version, kind: "full", range: null, quality: "preview" });
  await settle();
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  const reused = await publishAndSettle({ quality: "preview" });
  expect(reused).toMatchObject({ phase: "done", renderId: preview.id, reusedRender: true });
});

it("finishes an upload from the preview already rendering when media preparation is paused", async () => {
  const { ctx } = workspace;
  holdRender();
  const preview = ctx.renders.request({ projectId: project.id, version, kind: "full", range: null, quality: "preview" }, "cache");
  const upload = publish({ quality: "preview" });
  expect(upload.renderId).toBe(preview.id);
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  ctx.renders.stopProject(project.id, true);
  ctx.renders.release(preview.id, "cache");
  openRender!();
  await settle();
  expect(getYouTubeUpload(ctx, upload.id)?.phase).toBe("done");
});

it("stops a paused cache when the upload that still needed it is cancelled", async () => {
  const { ctx } = workspace;
  holdRender();
  const preview = ctx.renders.request({ projectId: project.id, version, kind: "full", range: null, quality: "preview" }, "cache");
  const upload = publish({ quality: "preview" });
  await vi.waitFor(() => expect(ctx.repos.renders.get(preview.id)?.state).toBe("running"));
  ctx.repos.projects.update(project.id, { mediaPaused: true });
  ctx.renders.stopProject(project.id, true);
  expect(ctx.repos.renders.get(preview.id)?.state).toBe("running");
  cancelYouTubeUpload(ctx, upload.id);
  expect(ctx.repos.renders.get(preview.id)?.state).toBe("cancelled");
});

it("keeps the video being uploaded when the active project needs to free disk space", async () => {
  const { ctx } = workspace;
  ctx.paths.ensureProject(project.id);
  writeFileSync(join(ctx.paths.media(project.id), "camera.mp4"), "source footage");
  const init = onInit;
  onInit = async call => {
    await pruneCaches(ctx, { activeProjectId: project.id, freeBytes: 0 });
    return init(call);
  };
  const upload = await publishAndSettle();
  expect(upload.phase).toBe("done");
});

it("renders a custom export when a height or best quality is asked", async () => {
  const job = await publishAndSettle({ height: 720, bestQuality: true, quality: "preview" });
  expect(job.phase).toBe("done");
  expect(workspace.ctx.repos.renders.get(job.renderId!)).toMatchObject({ kind: "export", quality: "delivery", exportOptions: { height: 720, bestQuality: true } });

  const heightOnly = await publishAndSettle({ height: 480 });
  const render = workspace.ctx.repos.renders.get(heightOnly.renderId!)!;
  expect(render).toMatchObject({ kind: "export", exportOptions: { height: 480 } });
  expect(render.exportOptions?.bestQuality).toBeUndefined();
});

it("refuses to publish with no edit, no sign-in, or while another upload of the project runs", async () => {
  const { ctx } = workspace;
  expect((await api("POST", "/projects/prj_nope/youtube/publish", { title: "x" })).status).toBe(404);

  const empty = ctx.repos.projects.insert(createProject("Empty"));
  const noEdit = await api("POST", `/projects/${empty.id}/youtube/publish`, { title: "x" });
  expect(noEdit.status).toBe(400);
  expect(noEdit.json.error).toMatchObject({ code: "no_timeline", message: "There’s no edited video to publish yet." });
  expect((await api("POST", `/projects/${project.id}/youtube/publish`, { title: "x", version: "ver_missing" })).json.error?.code).toBe("no_timeline");

  // A sign-in marked expired, saved as a plain object.
  writeFileSync(ctx.paths.youtubeAuth, JSON.stringify({ tokens: { accessToken: "a", expiresAt: Date.now() + 3_600_000, connectedAt: "x", needsReconnect: true } }), { mode: 0o600 });
  let res = await api("POST", `/projects/${project.id}/youtube/publish`, { title: "x" });
  expect(res.status).toBe(401);
  expect(res.json.error).toMatchObject({ code: "youtube_reconnect_required", message: "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings." });

  rmSync(ctx.paths.youtubeAuth);
  res = await api("POST", `/projects/${project.id}/youtube/publish`, { title: "x" });
  expect(res.status).toBe(401);
  expect(res.json.error).toMatchObject({ code: "youtube_not_connected", message: "Connect your YouTube account in Settings before uploading." });

  signIn();
  holdRender();
  const running = publish();
  res = await api("POST", `/projects/${project.id}/youtube/publish`, { title: "x", version });
  expect(res.status).toBe(409);
  expect(res.json.error).toMatchObject({ code: "youtube_upload_in_progress", message: "A YouTube upload is already running for this project." });
  cancelYouTubeUpload(ctx, running.id);
});

it.each<[string, Partial<YouTubePublishRequest>, string]>([
  ["a menu path in the description", { description: "Open Settings > Models" },
    "YouTube doesn’t allow < or > in a description. Remove them, or use ‹ and › instead, and try again."],
  ["a heart in the title", { title: "We <3 editing" },
    "YouTube doesn’t allow < or > in a title. Remove them, or use ‹ and › instead, and try again."],
  ["a description over 5,000 bytes", { description: "あ".repeat(1700) },
    "YouTube counts this description as 5,100 characters, and its limit is 5,000. Emoji, curly quotes and letters outside plain English count as 2 to 4 each. Shorten it and try again."],
  ["more chapters than a description holds", { description: "0:00 Intro\n".repeat(500) },
    "YouTube counts this description as 5,500 characters, and its limit is 5,000. Emoji, curly quotes and letters outside plain English count as 2 to 4 each. Shorten it and try again."],
])("refuses %s before the export starts, and says what to change", async (_, words, message) => {
  const res = await api("POST", `/projects/${project.id}/youtube/publish`, request(words));
  expect(res.status).toBe(400);
  expect(res.json.error).toMatchObject({ code: "youtube_invalid_metadata", message });
  expect(workspace.ctx.repos.renders.select("project_id = ?", [project.id])).toEqual([]);
  expect(events).toEqual([]);
  expect(calls).toEqual([]);
});

it("uploads a description of exactly 5,000 bytes", async () => {
  const description = `${"あ".repeat(1666)}ok`;
  expect(Buffer.byteLength(description)).toBe(5000);
  expect((await publishAndSettle({ description })).phase).toBe("done");
  expect(JSON.parse(String(inits()[0]!.body)).snippet.description).toBe(description);
});

it("cancels an upload that is still rendering and lets its render go", async () => {
  holdRender();
  const job = publish();
  await vi.waitFor(() => expect(events.some(e => e.id === job.id && e.progress === 0.5)).toBe(true));

  // Only the upload pipeline owns this render. The ordinary export cleanup endpoint cannot cancel it.
  const release = await api("DELETE", `/renders/${job.renderId}/owners/${job.id}`);
  expect(release.status).toBe(400);
  expect(workspace.ctx.repos.renders.get(job.renderId!)?.state).toBe("running");

  const res = await api<{ upload: YouTubeUploadJob }>("POST", `/youtube/uploads/${job.id}/cancel`, {});
  expect(res.status).toBe(200);
  expect(res.json.upload.phase).toBe("cancelled");
  expect(workspace.ctx.repos.renders.get(job.renderId!)?.state).toBe("cancelled");
  expect(logs).toContain(`[youtube] upload cancelled id=${job.id}`);
  // Cancelling again just reports where it stands.
  expect(cancelYouTubeUpload(workspace.ctx, job.id)).toMatchObject({ phase: "cancelled", finishedAt: res.json.upload.finishedAt });
  expect((await api("POST", "/youtube/uploads/ytup_missing/cancel", {})).status).toBe(404);

  openRender!();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, job.id)?.phase).toBe("cancelled");
  expect(inits()).toHaveLength(0);
  // A finished project is free to publish again.
  expect(publish().phase).toBe("rendering");
});

it("fails with the render's own reason when rendering stops", async () => {
  renderError = "ffmpeg exited with code 1";
  const job = await publishAndSettle();
  const render = workspace.ctx.repos.renders.get(job.renderId!)!;
  expect(render.state).toBe("failed");
  expect(job).toMatchObject({ phase: "failed", errorCode: "render_failed", error: render.error });
  expect(job.error).toBeTruthy();
  expect(inits()).toHaveLength(0);
  expect(logs).toContainEqual(expect.stringMatching(new RegExp(`^\\[youtube\\] upload failed id=${job.id} code=render_failed phase=rendering after=`)));
});

it("ends as cancelled when the project goes to the trash during the upload", async () => {
  onChunk = call => new Promise<Response>((_resolve, reject) => {
    call.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    workspace.ctx.stopMedia(project.id, true);
  });
  const job = await publishAndSettle();
  expect(job.phase).toBe("cancelled");
  expect(job.finishedAt).toBeTruthy();
  expect(chunks()).toHaveLength(1);
  expect(events.at(-1)?.phase).toBe("cancelled");
});

it("finishes with the link when the editor cancels or the project closes as YouTube makes the video", async () => {
  const size = renderBytes;
  const last = `bytes ${2 * CHUNK}-${size - 1}/${size}`;
  let id = "";
  onChunk = call => {
    if (rangeOf(call) !== last) return youtubeChunk(call);
    cancelYouTubeUpload(workspace.ctx, id);
    return json(200, { id: "vid_123" });
  };
  id = publish().id;
  let job = (await settle(), getYouTubeUpload(workspace.ctx, id)!);
  expect(job).toMatchObject({ phase: "done", videoId: "vid_123", watchUrl: "https://www.youtube.com/watch?v=vid_123", progress: 1 });
  expect(events.at(-1)).toMatchObject({ id, phase: "done", videoId: "vid_123" });
  expect(cancelYouTubeUpload(workspace.ctx, id).phase).toBe("done");

  onChunk = call => {
    if (rangeOf(call) !== last) return youtubeChunk(call);
    workspace.ctx.stopMedia(project.id, true);
    return json(200, { id: "vid_456" });
  };
  job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "done", videoId: "vid_456" });
  expect(workspace.ctx.repos.activity.select("type = ?", ["youtube.published"]).map(a => (a.data as { videoId: string }).videoId).sort()).toEqual(["vid_123", "vid_456"]);
});

it("asks YouTube whether it made the video when a cancel cuts off the last chunk, and keeps the link if it did", async () => {
  const size = renderBytes;
  const last = `bytes ${2 * CHUNK}-${size - 1}/${size}`;
  let id = "";
  let stop = () => { cancelYouTubeUpload(workspace.ctx, id); };
  // The last chunk's request is cut off on its way: YouTube may have taken every byte and made the video by then.
  onChunk = call => rangeOf(call) !== last ? youtubeChunk(call) : new Promise<Response>((_resolve, reject) => {
    call.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    stop();
  });
  onProbe = call => call.signal?.aborted ? Promise.reject(new DOMException("aborted", "AbortError")) : json(200, { id: "vid_789" });
  id = publish().id;
  let job = (await settle(), getYouTubeUpload(workspace.ctx, id)!);
  expect(job).toMatchObject({ phase: "done", videoId: "vid_789", watchUrl: "https://www.youtube.com/watch?v=vid_789", progress: 1 });
  expect(events.at(-1)).toMatchObject({ id, phase: "done", videoId: "vid_789" });
  expect(probes().map(rangeOf)).toEqual([`bytes */${size}`]);

  // YouTube hadn't finished it when the project closed: the upload stays stopped, with no link.
  stop = () => workspace.ctx.stopMedia(project.id, true);
  onProbe = () => new Response(null, { status: 308, headers: { Range: `bytes=0-${2 * CHUNK - 1}` } });
  job = await publishAndSettle();
  expect(job.phase).toBe("cancelled");
  expect(job.videoId).toBeUndefined();
  expect(probes()).toHaveLength(2);
});

/** Another open copy of Scarlet on this library, closed when the test ends. */
async function withPeer(run: (peer: ScarletApp["ctx"]) => Promise<void>) {
  const peer = createApp(workspace.ctx.options);
  try { await run(peer.ctx); } finally { await peer.ctx.close(); }
}
/** How the uploads that ended were reported, by either copy. */
async function reportedEnds(peer: ScarletApp["ctx"]) {
  for (const ctx of [workspace.ctx, peer]) await ctx.telemetry.flush();
  return reports.filter(r => r.event === "youtube.upload_finished").map(r => r.properties.state);
}

it("sends nothing more once another open copy of Scarlet cancels the upload", () => withPeer(async peer => {
  await prerender();
  const sending = Promise.withResolvers<void>(), taken = Promise.withResolvers<void>();
  onChunk = async call => {
    if (chunks().length === 2) { sending.resolve(); await taken.promise; }
    return youtubeChunk(call);
  };
  const { id } = publish();
  await sending.promise;
  expect(cancelYouTubeUpload(peer, id).phase).toBe("cancelled");
  taken.resolve();
  await settle();
  // The copy that was sending it saved how far it had got, and the cancel was gone.
  expect(getYouTubeUpload(peer, id)?.phase).toBe("cancelled");
  expect(getYouTubeUpload(workspace.ctx, id)?.phase).toBe("cancelled");
  expect(chunks()).toHaveLength(2);
  expect(events.at(-1)).toMatchObject({ id, phase: "cancelled" });
}));

it.each(["is being exported", "has a part on its way"])("stops an upload that %s when another open copy of Scarlet cancels it", at => withPeer(async peer => {
  const exporting = at === "is being exported";
  if (exporting) holdRender();
  else await prerender();
  onChunk = call => new Promise<Response>((_resolve, reject) => {
    call.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  const { id, renderId } = publish();
  await vi.waitFor(() => {
    if (exporting) expect(workspace.ctx.repos.renders.get(renderId!)?.state).toBe("running");
    else expect(chunks()).toHaveLength(1);
  }, { timeout: 10_000 });
  cancelYouTubeUpload(peer, id);
  await vi.waitFor(() => expect(getYouTubeUpload(workspace.ctx, id)?.phase).toBe("cancelled"), { timeout: 10_000 });
  openRender?.();
  await settle();
  expect(chunks().map(c => c.signal!.aborted)).toEqual(exporting ? [] : [true]);
  expect(await reportedEnds(peer)).toEqual(["cancelled"]);
}));

it.each(["YouTube then refuses the part on its way", "this copy then closes"])("keeps the cancel another open copy of Scarlet made when %s", how => withPeer(async peer => {
  await prerender();
  const sending = Promise.withResolvers<void>();
  let refuse = () => {};
  onChunk = call => new Promise<Response>((resolve, reject) => {
    call.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    refuse = () => resolve(json(413, {}));
    sending.resolve();
  });
  const { id } = publish();
  await sending.promise;
  cancelYouTubeUpload(peer, id);
  if (how === "this copy then closes") {
    await workspace.ctx.close();
    [onChunk, onProbe] = [youtubeChunk, holding(0)];
    reopen();
  } else refuse();
  await settle();
  for (const ctx of [workspace.ctx, peer]) expect(getYouTubeUpload(ctx, id)?.phase).toBe("cancelled");
  expect(chunks()).toHaveLength(1);
}));

it("finishes with the link when YouTube makes the video as another open copy of Scarlet cancels it", () => withPeer(async peer => {
  renderBytes = 1000;
  let id = "";
  onChunk = call => { cancelYouTubeUpload(peer, id); return youtubeChunk(call); };
  id = publish().id;
  await settle();
  for (const ctx of [workspace.ctx, peer]) expect(getYouTubeUpload(ctx, id)).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(await reportedEnds(peer)).toEqual(["done"]);
}));

it("refuses an upload if the channel displayed at Publish is no longer connected", async () => {
  signIn({ channel: { id: "second", title: "Second" } });
  const res = await api("POST", `/projects/${project.id}/youtube/publish`, { title: "Draft", expectedChannelId: "first" });
  expect(res.status).toBe(409);
  expect(res.json.error?.code).toBe("youtube_channel_changed");
  expect(events).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

it("blocks a saved sign-in whose old refresh token actually belongs to another channel", async () => {
  signIn({ channel: { id: "second", title: "Second" }, expiresAt: 0 });
  expect(await publishAndSettle()).toMatchObject({ phase: "failed", errorCode: "youtube_reconnect_required" });
  expect(getYouTubeStatus(workspace.ctx).needsReconnect).toBe(true);
  expect(inits()).toHaveLength(0);
  expect(chunks()).toHaveLength(0);
});

it.each<[string, Reply, string, string]>([
  ["the daily quota is used up", () => json(403, { error: { message: "The request cannot be completed because you have exceeded your quota.", errors: [{ reason: "quotaExceeded" }] } }),
    "youtube_quota_exceeded", "YouTube’s daily upload limit was reached. Try again tomorrow or upload directly in YouTube Studio."],
  ["YouTube has a temporary error", unavailable, "youtube_server_error", "YouTube had a temporary error. Try again in a moment."],
  ["YouTube never answers", () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
    "youtube_offline", "Couldn’t reach YouTube. Check your internet connection and try again."],
  ["there is no connection", dropped, "youtube_offline", "Couldn’t reach YouTube. Check your internet connection and try again."],
  ["the connection goes part way through the reply", () => new Response(new ReadableStream({ start: body => body.error(new TypeError("terminated")) })),
    "youtube_offline", "Couldn’t reach YouTube. Check your internet connection and try again."],
])("gives the reason when the channel can't be checked because %s", async (_, reply, errorCode, error) => {
  signIn({ channel: { id: "first", title: "First" } });
  onChannel = reply;
  expect(await publishAndSettle()).toMatchObject({ phase: "failed", errorCode, error });
  expect(getYouTubeStatus(workspace.ctx).needsReconnect).toBeFalsy();
  expect(inits()).toHaveLength(0);
});

it("refreshes an expired sign-in when verifying the channel before upload", async () => {
  signIn({ channel: { id: "first", title: "First" } });
  onChannel = call => call.headers.get("authorization") === "Bearer ya29.refreshed"
    ? json(200, { items: [{ id: "first", snippet: { title: "First" } }] }) : json(401, {});
  expect((await publishAndSettle()).phase).toBe("done");
  expect(inits().map(c => c.headers.get("authorization"))).toEqual(["Bearer ya29.refreshed"]);
});

it("stops before sending any video or metadata if the channel changes during rendering", async () => {
  signIn({ channel: { id: "first", title: "First" } });
  holdRender();
  const job = publish();
  expect(job.phase).toBe("rendering");
  signIn({ channel: { id: "second", title: "Second" }, accessToken: "ya29.other" });
  openRender!();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, job.id)).toMatchObject({ phase: "failed", errorCode: "youtube_channel_changed" });
  expect(calls).toHaveLength(0);
});

it("never retries an upload with a channel connected during a token refresh", async () => {
  signIn({ channel: { id: "first", title: "First" } });
  onInit = () => json(401, {});
  onToken = () => {
    signIn({ channel: { id: "second", title: "Second" }, accessToken: "ya29.other", refreshToken: "1//other" });
    return json(200, { access_token: "ya29.refreshed", expires_in: 3600 });
  };
  expect(await publishAndSettle()).toMatchObject({ phase: "failed", errorCode: "youtube_channel_changed" });
  expect(inits()).toHaveLength(1);
  expect(getYouTubeStatus(workspace.ctx)).toMatchObject({ state: "connected", channel: { id: "second" } });
});

it.each<[string, Reply]>([
  ["answers for it", () => json(200, { items: [{ id: "first", snippet: { title: "First" } }] })],
  ["turns it down", () => json(401, {})],
])("finishes an upload whose sign-in another upload renews before YouTube %s", async (_, answer) => {
  signIn({ channel: { id: "first", title: "First" } });
  const { ctx } = workspace;
  const other = ctx.repos.projects.insert(createProject("Another"));
  ctx.repos.projects.putMedia(other.id, { id: "camera2", kind: "video", name: "Camera", path: "camera2.mp4", duration: 30, hasAudio: true }, "ready");
  ctx.repos.projects.update(other.id, { head: storeVersion(ctx, other.id, timelineFromKeepRanges(other.id, "camera2", [{ start: 0, end: 30 }]), { parent: null }).version });
  const asked = Promise.withResolvers<void>(), answered = Promise.withResolvers<void>();
  const known = onChannel;
  onChannel = async call => {
    onChannel = known;
    asked.resolve();
    await answered.promise;
    return answer(call);
  };
  const first = publish();
  await asked.promise;
  // The hour of the access token is up as the other upload starts.
  signIn({ channel: { id: "first", title: "First" }, expiresAt: 0 });
  const second = startYouTubePublish(ctx, localUser(ctx), other.id, request());
  await vi.waitFor(() => expect(getYouTubeUpload(ctx, second.id)?.phase).toBe("done"), { timeout: 20_000 });
  answered.resolve();
  await settle();
  expect(getYouTubeUpload(ctx, first.id)).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(inits().map(c => c.headers.get("authorization"))).toEqual(["Bearer ya29.refreshed", "Bearer ya29.refreshed"]);
  expect(calls.filter(c => c.url === `${GOOGLE}/token`)).toHaveLength(1);
});

it("leaves a new sign-in connected when a previous upload is rejected", async () => {
  onChunk = () => {
    signIn({ channel: { id: "second", title: "Second" }, accessToken: "ya29.other" });
    return json(401, {});
  };
  expect((await publishAndSettle()).phase).toBe("failed");
  expect(getYouTubeStatus(workspace.ctx)).toMatchObject({ state: "connected", channel: { id: "second" } });
});

it("refreshes the sign-in once when YouTube turns down the first upload request", async () => {
  let n = 0;
  onInit = () => (n++ === 0 ? json(401, { error: { message: "Invalid Credentials" } }) : new Response(null, { status: 200, headers: { Location: SESSION } }));
  const job = await publishAndSettle();
  expect(job.phase).toBe("done");
  expect(inits().map(c => c.headers.get("authorization"))).toEqual(["Bearer ya29.current", "Bearer ya29.refreshed"]);
  const refresh = new URLSearchParams(String(calls.find(c => c.url === `${GOOGLE}/token`)!.body));
  expect(refresh.get("grant_type")).toBe("refresh_token");
  expect(getYouTubeStatus(workspace.ctx).state).toBe("connected");
});

it("asks to reconnect when YouTube keeps turning down the sign-in", async () => {
  onInit = () => json(401, { error: { message: "Invalid Credentials" } });
  const job = await publishAndSettle();
  expect(job).toMatchObject({
    phase: "failed", errorCode: "youtube_reconnect_required",
    error: "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.",
  });
  expect(inits()).toHaveLength(2);
  expect(getYouTubeStatus(workspace.ctx).needsReconnect).toBe(true);
});

it("reports being offline when the upload request can't reach YouTube", async () => {
  onInit = () => { throw new TypeError("fetch failed"); };
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_offline", error: "Couldn’t reach YouTube. Check your internet connection and try again." });
});

it("fails plainly when YouTube's error reply can't be read", async () => {
  onInit = () => new Response("<html>Bad Request</html>", { status: 400 });
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_upload_failed", error: "YouTube couldn’t complete the upload. Try again." });
  expect(chunks()).toHaveLength(0);
});

it("fails when YouTube gives no upload address", async () => {
  onInit = () => new Response(null, { status: 200 });
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_missing_session", error: "YouTube didn’t return an upload session address. Try again." });
});

it("needs a video id from YouTube's last reply, and accepts it with 201", async () => {
  renderBytes = 1000;
  onChunk = () => json(200, {});
  let job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_missing_video_id", error: "YouTube finished the upload, but didn’t return a video ID." });

  onChunk = () => new Response("not json", { status: 200 });
  expect((await publishAndSettle()).errorCode).toBe("youtube_missing_video_id");

  onChunk = () => json(201, { id: "vid_created" });
  job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "done", videoId: "vid_created", bytesUploaded: 1000, progress: 1 });
});

it("stops with YouTube's reason when a chunk is turned down", async () => {
  onChunk = () => json(413, { error: { message: "Request Entity Too Large" } });
  let job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_file_too_large", error: "This video exceeds YouTube’s upload size limit for this account." });
  expect(getYouTubeStatus(workspace.ctx).needsReconnect).toBeUndefined();

  onChunk = () => json(401, { error: { errors: [{ reason: "authError" }] } });
  job = await publishAndSettle();
  expect(job.errorCode).toBe("youtube_reconnect_required");
  expect(getYouTubeStatus(workspace.ctx).needsReconnect).toBe(true);
});

it("treats an unexpected chunk status as a failed upload", async () => {
  onChunk = () => new Response(null, { status: 302 });
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_upload_failed", error: "YouTube couldn’t complete the upload. Try again." });
});

it("resends from the byte YouTube says it holds, and from the start when a reply has no Range", async () => {
  const size = renderBytes;
  const replies = [
    () => new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK + 99}` } }),
    // Google's way of saying it holds none of the file: the next chunk must not leave a hole.
    () => new Response(null, { status: 308 }),
    () => new Response(null, { status: 308, headers: { Range: "items=whatever" } }),
  ];
  onChunk = call => (replies.shift() ?? youtubeChunk)(call);
  const job = await publishAndSettle();
  expect(job.phase).toBe("done");
  expect(chunks().map(rangeOf)).toEqual([
    `bytes 0-${CHUNK - 1}/${size}`,
    `bytes ${CHUNK + 100}-${2 * CHUNK + 99}/${size}`,
    `bytes 0-${CHUNK - 1}/${size}`,
    `bytes 0-${CHUNK - 1}/${size}`,
    `bytes ${CHUNK}-${2 * CHUNK - 1}/${size}`,
    `bytes ${2 * CHUNK}-${size - 1}/${size}`,
  ]);
  expect(logs).toContainEqual(expect.stringMatching(new RegExp(`^\\[youtube\\] upload complete id=${job.id} .* retries=2$`)));
});

it("gives up when YouTube keeps holding none of the file", async () => {
  onChunk = () => new Response(null, { status: 308 });
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_upload_failed", error: "YouTube couldn’t complete the upload. Try again." });
  expect(chunks().map(rangeOf)).toEqual(Array(4).fill(`bytes 0-${CHUNK - 1}/${renderBytes}`));
});

it("stops retrying when an upload repeatedly loses the same chunk", async () => {
  let sent = 0;
  onChunk = call => {
    // Bound the fixture even if the upload would otherwise loop forever.
    if (++sent > 10) return json(400, {});
    return sent % 2 ? youtubeChunk(call) : new Response(null, { status: 308 });
  };
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_upload_failed" });
  expect(sent).toBeLessThan(10);
});

it("fails when YouTube holds every byte but never confirms the video", async () => {
  const size = renderBytes;
  onChunk = () => new Response(null, { status: 308, headers: { Range: `bytes=0-${size + 50}` } });
  const job = await publishAndSettle();
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_upload_incomplete", error: "The upload ended before YouTube confirmed the video." });
  expect(chunks()).toHaveLength(1);
});

it("fails without uploading when the finished render was emptied or removed", async () => {
  await prerender();
  const render = workspace.ctx.repos.renders.select("project_id = ? AND state = 'done'", [project.id])[0]!;
  const file = join(workspace.ctx.paths.renders(project.id), render.path!);
  const size = statSync(file).size;

  let job = publish();
  expect(job.reusedRender).toBe(true);
  truncateSync(file, 0);
  await settle();
  job = getYouTubeUpload(workspace.ctx, job.id)!;
  expect(job).toMatchObject({ phase: "failed", errorCode: "render_empty", error: "The rendered video file was empty." });

  writeFileSync(file, Buffer.alloc(size, 7));
  job = publish();
  expect(job.reusedRender).toBe(true);
  rmSync(file);
  await settle();
  job = getYouTubeUpload(workspace.ctx, job.id)!;
  expect(job).toMatchObject({ phase: "failed", errorCode: "youtube_upload_failed", error: "Couldn’t upload to YouTube. Try again." });
  expect(inits()).toHaveLength(0);
});

it("keeps only the 40 most recent finished uploads in memory", async () => {
  renderBytes = 1000;
  await prerender();
  const ids: string[] = [];
  for (let i = 0; i < 41; i++) ids.push((await publishAndSettle({ title: `Take ${i}` })).id);
  const kept = listProjectYouTubeUploads(workspace.ctx, project.id);
  expect(kept).toHaveLength(40);
  expect(getYouTubeUpload(workspace.ctx, ids[0]!)).toBeNull();
  expect(getYouTubeUpload(workspace.ctx, ids[40]!)?.phase).toBe("done");
});

it("skips ahead after a dropped chunk when YouTube already holds it", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let dropped = false;
  onChunk = call => {
    if (!dropped) { dropped = true; throw new TypeError("fetch failed"); }
    return youtubeChunk(call);
  };
  onProbe = () => new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK - 1}` } });
  const job = await runOut(publish().id);
  expect(job.phase).toBe("done");
  const size = renderBytes;
  expect(chunks().map(rangeOf)).toEqual([`bytes 0-${CHUNK - 1}/${size}`, `bytes ${CHUNK}-${2 * CHUNK - 1}/${size}`, `bytes ${2 * CHUNK}-${size - 1}/${size}`]);
  expect(probes().map(rangeOf)).toEqual([`bytes */${size}`]);
  expect(probes()[0]!.headers.get("content-length")).toBe("0");
});

it("retries a chunk after a temporary server error when YouTube shows no new bytes", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const replies: Reply[] = [() => json(503, {}), () => json(502, {})];
  onChunk = call => (replies.shift() ?? youtubeChunk)(call);
  const probeReplies: Reply[] = [() => { throw new TypeError("fetch failed"); }, () => new Response(null, { status: 308 })];
  onProbe = call => (probeReplies.shift() ?? (() => new Response(null, { status: 200 })))(call);
  const job = await runOut(publish().id);
  expect(job.phase).toBe("done");
  expect(chunks().slice(0, 3).map(rangeOf)).toEqual(Array(3).fill(`bytes 0-${CHUNK - 1}/${renderBytes}`));
  expect(probes()).toHaveLength(2);
});

it("resumes from the byte YouTube reports after a temporary server error", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let failed = false;
  onChunk = call => {
    if (!failed) { failed = true; return json(500, {}); }
    return youtubeChunk(call);
  };
  onProbe = () => new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK + 9}` } });
  const job = await runOut(publish().id);
  expect(job.phase).toBe("done");
  expect(chunks().map(rangeOf)[1]).toBe(`bytes ${CHUNK + 10}-${2 * CHUNK + 9}/${renderBytes}`);
  expect(events.some(e => e.id === job.id && e.bytesUploaded === CHUNK + 10)).toBe(true);
});

it("rewinds to the byte YouTube still holds when its status check reports lost progress", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = call => chunks().length === 2 ? json(503, {}) : youtubeChunk(call);
  onProbe = () => new Response(null, { status: 308 });
  expect((await runOut(publish().id)).phase).toBe("done");
  const first = `bytes 0-${CHUNK - 1}/${renderBytes}`;
  expect(chunks().map(rangeOf).slice(0, 3)).toEqual([first, `bytes ${CHUNK}-${2 * CHUNK - 1}/${renderBytes}`, first]);
});

it("finishes as uploaded when the reply to the last chunk is lost but YouTube already has the video", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const size = renderBytes;
  const last = `bytes ${2 * CHUNK}-${size - 1}/${size}`;
  let lastSent = 0;
  onChunk = call => {
    if (rangeOf(call) !== last) return youtubeChunk(call);
    // YouTube takes the last bytes and makes the video, but its reply never arrives. The session is finished after that.
    if (lastSent++ === 0) throw new TypeError("fetch failed");
    return json(404, { error: { message: "Upload session has finished" } });
  };
  onProbe = () => json(200, { id: "vid_123", status: { uploadStatus: "uploaded" } });
  const job = await runOut(publish().id);
  expect(job).toMatchObject({ phase: "done", videoId: "vid_123", bytesUploaded: size, progress: 1, watchUrl: "https://www.youtube.com/watch?v=vid_123" });
  expect(job.error).toBeUndefined();
  expect(lastSent).toBe(1);
  expect(probes().map(rangeOf)).toEqual([`bytes */${size}`]);
});

it("finishes as uploaded when the last chunk gets a server error but YouTube's session says the video is there", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const size = renderBytes;
  const last = `bytes ${2 * CHUNK}-${size - 1}/${size}`;
  let lastSent = 0;
  onChunk = call => {
    if (rangeOf(call) !== last) return youtubeChunk(call);
    return lastSent++ === 0 ? json(503, {}) : json(404, { error: { message: "Upload session has finished" } });
  };
  onProbe = () => json(201, { id: "vid_201" });
  const job = await runOut(publish().id);
  expect(job).toMatchObject({ phase: "done", videoId: "vid_201" });
  expect(lastSent).toBe(1);
});

it("keeps the video link if YouTube accepted the final retry and its reply was lost", async () => {
  renderBytes = 1000;
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = () => { throw new TypeError("fetch failed"); };
  onProbe = () => chunks().length === 4 ? json(200, { id: "vid_final" }) : new Response(null, { status: 308 });
  expect(await runOut(publish().id)).toMatchObject({ phase: "done", videoId: "vid_final" });
  expect(chunks()).toHaveLength(4);
});

it("waits out a lost connection and goes on from the last byte YouTube holds", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // The connection goes once YouTube has the first chunk, and stays away for ten waits: more than the limit for tries that YouTube answers.
  const second = failing(4, dropped, youtubeChunk);
  onChunk = call => (chunks().length === 1 ? youtubeChunk : second)(call);
  onProbe = failing(39, dropped, holding(CHUNK));
  const job = await runOut(publish().id, 1000);
  expect(job).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(events.map(e => e.phase)).not.toContain("failed");
  // Nothing YouTube already had is sent again.
  expect(inits()).toHaveLength(1);
  expect(chunks().slice(5).map(rangeOf)).toEqual([`bytes ${CHUNK}-${2 * CHUNK - 1}/${renderBytes}`, `bytes ${2 * CHUNK}-${renderBytes - 1}/${renderBytes}`]);
});

it("goes on through more outages than the limit when each try gets the video further", async () => {
  renderBytes = 10 * CHUNK;
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // One try loses all four sends of a chunk, and the next gets it through.
  let sends = 0;
  let held = 0;
  onChunk = call => {
    if (++sends % 5) return dropped(call);
    held += CHUNK;
    return youtubeChunk(call);
  };
  onProbe = call => holding(held)(call);
  expect((await runOut(publish().id, 10_000)).phase).toBe("done");
  expect(inits()).toHaveLength(1);
  expect(sends).toBe(50);
});

it("stays uploading while the connection is away, until the editor cancels", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = call => (chunks().length === 1 ? youtubeChunk : dropped)(call);
  onProbe = dropped;
  const { id } = publish();
  await untilItWaits(id);
  const waiting = getYouTubeUpload(workspace.ctx, id)!;
  expect(waiting).toMatchObject({ phase: "uploading", bytesTotal: renderBytes });
  expect(waiting.error).toBeUndefined();
  expect(() => publish()).toThrow("already running");

  const asked = calls.length;
  expect(cancelYouTubeUpload(workspace.ctx, id).phase).toBe("cancelled");
  vi.useRealTimers();
  await settle();
  expect(calls).toHaveLength(asked);
  onChunk = youtubeChunk;
  expect((await publishAndSettle()).phase).toBe("done");
});

it("stops waiting for the connection when the project goes to the trash", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = dropped;
  onProbe = dropped;
  const { id } = publish();
  await untilItWaits(id);
  workspace.ctx.stopMedia(project.id, true);
  vi.useRealTimers();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, id)?.phase).toBe("cancelled");
  expect(events.at(-1)).toMatchObject({ id, phase: "cancelled" });
});

it("ends with the reason when YouTube refuses the upload once the connection is back", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = call => (chunks().length === 1 ? youtubeChunk : dropped)(call);
  onProbe = dropped;
  const { id } = publish();
  await untilItWaits(id);
  onProbe = () => json(403, { error: { errors: [{ reason: "uploadLimitExceeded" }] } });
  expect(await runOut(id, 1000)).toMatchObject({ phase: "failed", errorCode: "youtube_quota_exceeded" });
  expect(inits()).toHaveLength(1);
});

it("finds the video instead of sending it twice when the connection went as the last chunk landed", async () => {
  renderBytes = 1000;
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // YouTube made the video, but nothing it says arrives until the connection is back.
  onChunk = dropped;
  onProbe = failing(9, dropped, () => json(200, { id: "vid_landed" }));
  const job = await runOut(publish().id, 1000);
  expect(job).toMatchObject({ phase: "done", videoId: "vid_landed", progress: 1 });
  expect(inits()).toHaveLength(1);
  expect(chunks()).toHaveLength(4);
});

it.each<[string, () => void]>([
  ["the daily quota is used up", () => { onChannel = quotaUsedUp; }],
  ["the sign-in was revoked", () => { onChannel = () => json(401, {}); onToken = () => json(400, { error: "invalid_grant" }); }],
])("finds the video YouTube had made when the connection is back but %s", async (_, trouble) => {
  signIn({ channel: { id: "first", title: "First" } });
  const id = await loseTheLastReply();
  onProbe = () => json(200, { id: "vid_landed" });
  trouble();
  expect(await runOut(id, 1000)).toMatchObject({ phase: "done", videoId: "vid_landed" });
});

it("asks the editor to check YouTube when the session that took the last chunk is gone and the daily quota is used up", async () => {
  signIn({ channel: { id: "first", title: "First" } });
  const id = await loseTheLastReply();
  onProbe = () => new Response(null, { status: 404 });
  onChannel = quotaUsedUp;
  expect(await runOut(id, 1000)).toMatchObject({ phase: "failed", error: expect.stringContaining("Check YouTube Studio before uploading again.") });
});

it.each(["waits", "asks YouTube again"])("keeps the link when an upload is cancelled as it %s and YouTube had made the video", async when => {
  const id = await loseTheLastReply();
  onProbe = call => {
    cancelYouTubeUpload(workspace.ctx, id);
    if (call.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return json(200, { id: "vid_landed" });
  };
  if (when === "waits") cancelYouTubeUpload(workspace.ctx, id);
  else await runClock(id, 1000);
  vi.useRealTimers();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, id)).toMatchObject({ phase: "done", videoId: "vid_landed" });
});

it("gives up with an offline message when YouTube answers but every chunk drops", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = dropped;
  onProbe = holding(0);
  const job = await runOut(publish().id, 10_000);
  expect(job).toMatchObject({
    phase: "failed", errorCode: "youtube_offline",
    error: "Connection to YouTube dropped during upload. Check your internet connection and try again.",
  });
  expect(inits()).toHaveLength(1);
});

it("gives up with YouTube's temporary-error message when its servers keep failing", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = () => json(500, { error: { message: "Backend Error" } });
  onProbe = holding(0);
  const job = await runOut(publish().id, 10_000);
  expect(job).toMatchObject({
    phase: "failed", errorCode: "youtube_server_error",
    error: "YouTube had a temporary error while receiving the video. Try again in a moment.",
  });
  expect(inits()).toHaveLength(1);
  // Four quick tries at a time, with seven waits between them that each last twice as long as the one before.
  expect(chunks()).toHaveLength(8 * 4);
});

it.each<[string, string, () => void]>([
  ["only the channel check gets through", "youtube_offline", () => { onChunk = dropped; onProbe = dropped; }],
  ["YouTube forgets the upload every time", "youtube_server_error", () => {
    onChunk = call => (rangeOf(call).startsWith("bytes 0-") ? youtubeChunk : unavailable)(call);
    onProbe = () => new Response(null, { status: 404 });
  }],
])("doesn't keep trying for ever when %s", async (_, errorCode, trouble) => {
  signIn({ channel: { id: "first", title: "First" } });
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  trouble();
  expect(await runOut(publish().id, 10_000)).toMatchObject({ phase: "failed", errorCode });
});

it("asks the editor to check YouTube when its servers never say whether the last chunk made the video", async () => {
  renderBytes = 1000;
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = unavailable;
  onProbe = unavailable;
  const job = await runOut(publish().id, 10_000);
  expect(job).toMatchObject({ phase: "failed", error: expect.stringContaining("Check YouTube Studio before uploading again.") });
  expect(inits()).toHaveLength(1);
});

it.each([408, 429])("sends a chunk again when YouTube answers %i", async status => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = failing(1, () => json(status, {}), youtubeChunk);
  onProbe = holding(0);
  expect((await runOut(publish().id)).phase).toBe("done");
  expect(chunks().map(rangeOf).slice(0, 2)).toEqual(Array(2).fill(`bytes 0-${CHUNK - 1}/${renderBytes}`));
});

it("stops waiting to retry when the editor cancels", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = () => { throw new TypeError("fetch failed"); };
  const job = publish();
  await vi.waitFor(() => expect(chunks()).toHaveLength(1), { timeout: 10_000 });
  expect(cancelYouTubeUpload(workspace.ctx, job.id).phase).toBe("cancelled");
  vi.useRealTimers();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, job.id)?.phase).toBe("cancelled");
  expect(chunks()).toHaveLength(1);
  expect(probes()).toHaveLength(0);
});

it("stops at once when a server error arrives just after the editor cancels", async () => {
  await prerender();
  let id = "";
  onChunk = () => { cancelYouTubeUpload(workspace.ctx, id); return json(503, {}); };
  id = publish().id;
  await settle();
  expect(getYouTubeUpload(workspace.ctx, id)?.phase).toBe("cancelled");
  expect(chunks()).toHaveLength(1);
  expect(probes()).toHaveLength(0);
});

it("maps YouTube's error replies to plain messages for the editor", () => {
  const cases: Array<[number, { reason?: string; message?: string }, string]> = [
    [401, {}, "youtube_reconnect_required"],
    [403, { reason: "authError" }, "youtube_reconnect_required"],
    [400, { reason: "unauthorized" }, "youtube_reconnect_required"],
    [400, { reason: "invalidCredentials" }, "youtube_reconnect_required"],
    [403, { reason: "quotaExceeded" }, "youtube_quota_exceeded"],
    [403, { reason: "dailyLimitExceeded" }, "youtube_quota_exceeded"],
    [400, { reason: "uploadLimitExceeded" }, "youtube_quota_exceeded"],
    [403, { message: "You have exceeded your Quota." }, "youtube_quota_exceeded"],
    [400, { message: "The user has exceeded the number of videos they may upload (upload limit)." }, "youtube_quota_exceeded"],
    [401, { reason: "quotaExceeded" }, "youtube_reconnect_required"],
    [403, { reason: "youtubeSignupRequired" }, "youtube_no_channel"],
    [404, { reason: "channelNotFound" }, "youtube_no_channel"],
    [403, { message: "The user doesn't have a YouTube account." }, "youtube_no_channel"],
    [403, { reason: "forbidden" }, "youtube_forbidden"],
    [400, { message: "Invalid video title" }, "youtube_invalid_metadata"],
    [400, { reason: "invalidTitle" }, "youtube_invalid_metadata"],
    [400, { reason: "invalidDescription" }, "youtube_invalid_metadata"],
    [400, { message: "The request metadata specifies an invalid video description." }, "youtube_invalid_metadata"],
    [403, { reason: "accessNotConfigured" }, "youtube_api_disabled"],
    [413, {}, "youtube_file_too_large"],
    [408, {}, "youtube_server_error"],
    [429, { reason: "rateLimitExceeded" }, "youtube_server_error"],
    [429, { reason: "quotaExceeded" }, "youtube_quota_exceeded"],
    [500, {}, "youtube_server_error"],
    [503, { reason: "backendError" }, "youtube_server_error"],
    [404, {}, "youtube_upload_failed"],
  ];
  for (const [status, parsed, code] of cases) expect([status, parsed, mapYouTubeApiError(status, parsed).code]).toEqual([status, parsed, code]);
  expect(mapYouTubeApiError(403, { reason: "quotaExceeded" }).message).toBe("YouTube’s daily upload limit was reached. Try again tomorrow or upload directly in YouTube Studio.");
  expect(mapYouTubeApiError(403, { reason: "youtubeSignupRequired" }).message).toBe("This Google account doesn’t have a YouTube channel yet. Create a channel on YouTube, then try again.");
  expect(mapYouTubeApiError(403, {}).message).toBe("YouTube didn’t allow this upload. Check your channel permissions or reconnect in Settings.");
  expect(mapYouTubeApiError(400, { message: "title too long" }).message).toBe("YouTube rejected the video title. Check for unsupported characters or length limits and try again.");
  expect(mapYouTubeApiError(400, { reason: "invalidDescription" }).message).toBe("YouTube rejected the video description. Check for unsupported characters or length limits and try again.");
});

it("counts queued, rendering and uploading as running and nothing else", () => {
  expect((["queued", "rendering", "uploading"] as const).every(isUploadActive)).toBe(true);
  expect((["done", "failed", "cancelled"] as const).some(isUploadActive)).toBe(false);
});

it("keeps uploading when a linked editor cancels a shared export after restart", async () => {
  holdRender();
  const { ctx } = workspace;
  const owner = crypto.randomUUID();
  const save = ctx.renders.request({ projectId: project.id, version, kind: "full", range: null, quality: "delivery" },
    owner, { ticket: 7, name: "Export.mp4", deviceId: crypto.randomUUID() });
  const upload = publish();
  expect(upload.renderId).toBe(save.id);
  await vi.waitFor(() => expect(ctx.repos.renders.get(save.id)?.state).toBe("running"));
  const closing = ctx.close();
  openRender!();
  await closing;

  holdRender();
  workspace = createApp(ctx.options);
  workspace.ctx.renders.release(save.id, owner);
  openRender!();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, upload.id)).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(workspace.ctx.renders.exports()).toEqual([]);
});

it("renders a fresh upload after restart if the file disappeared before YouTube opened a session", async () => {
  await prerender();
  const init = onInit;
  onInit = async call => {
    await new Promise<void>(resolve => call.signal?.addEventListener("abort", () => resolve(), { once: true }));
    throw new DOMException("Aborted", "AbortError");
  };
  const upload = publish();
  expect(upload.reusedRender).toBe(true);
  await vi.waitFor(() => expect(inits()).toHaveLength(1), { timeout: 10_000 });
  const { ctx } = workspace;
  const file = join(ctx.paths.renders(project.id), ctx.repos.renders.get(upload.renderId!)!.path!);
  await ctx.close();
  rmSync(file);
  onInit = init;
  workspace = createApp(ctx.options);
  recoverYouTubeUploads(workspace.ctx, true);
  await settle();
  const finished = getYouTubeUpload(workspace.ctx, upload.id);
  expect(finished).toMatchObject({ phase: "done", reusedRender: false, videoId: "vid_123" });
  expect(finished?.renderId).not.toBe(upload.renderId);
  expect(probes()).toHaveLength(0);
  expect(rangeOf(chunks()[0]!)).toBe(`bytes 0-${CHUNK - 1}/${renderBytes}`);
});

/** Close the engine while the second chunk is in flight. Its size determines whether YouTube
 * could already have made the video. */
async function closeDuringSecondChunk(size: number) {
  renderBytes = size;
  await prerender();
  const secondChunk = Promise.withResolvers<void>();
  onChunk = async call => {
    if (chunks().length === 1) return youtubeChunk(call);
    secondChunk.resolve();
    await new Promise<void>(resolve => call.signal?.addEventListener("abort", () => resolve(), { once: true }));
    throw new DOMException("Aborted", "AbortError");
  };
  const job = publish();
  await secondChunk.promise;
  expect(chunks()).toHaveLength(2);
  const file = join(workspace.ctx.paths.renders(project.id), workspace.ctx.repos.renders.get(job.renderId!)!.path!);
  await workspace.ctx.close();
  onChunk = youtubeChunk;
  return { id: job.id, file };
}

function reopen() {
  workspace = createApp(workspace.ctx.options);
  recoverYouTubeUploads(workspace.ctx, true);
}

/** Reopen the same library after closing it part way, and answer the recovery probe. */
async function restartDuringSecondChunk(size: number, probe: Reply, beforeRestart?: (file: string) => void, legacy = false) {
  const { id, file } = await closeDuringSecondChunk(size);
  if (legacy) {
    const db = openDb(workspace.ctx.paths.db);
    try { db.exec("UPDATE youtube_uploads SET json = json_remove(json, '$.fileStamp')"); }
    finally { db.close(); }
  }
  beforeRestart?.(file);

  onProbe = probe;
  reopen();
  await settle();
  return getYouTubeUpload(workspace.ctx, id);
}

it("persists an in-flight upload on shutdown and resumes from its saved byte offset on restart without creating a duplicate", async () => {
  const finished = await restartDuringSecondChunk(2 * CHUNK + 1000, () =>
    new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK - 1}` } }));
  expect(finished).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(rangeOf(chunks()[2]!)).toBe(`bytes ${CHUNK}-${2 * CHUNK - 1}/${renderBytes}`);
  expect(inits()).toHaveLength(1);
});

it("resumes when the drive has another number after the restart, from a record an earlier version saved", async () => {
  const finished = await restartDuringSecondChunk(2 * CHUNK + 1000, holding(CHUNK), () => {
    const db = openDb(workspace.ctx.paths.db);
    try {
      const { json } = db.prepare("SELECT json FROM youtube_uploads").get() as { json: string };
      const upload = JSON.parse(json) as { fileStamp: string };
      // An earlier version put the drive's number first.
      upload.fileStamp = ["16777299", ...upload.fileStamp.split(":").slice(-4)].join(":");
      db.prepare("UPDATE youtube_uploads SET json = ?").run(JSON.stringify(upload));
    } finally { db.close(); }
  });
  expect(finished).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(rangeOf(chunks()[2]!)).toBe(`bytes ${CHUNK}-${2 * CHUNK - 1}/${renderBytes}`);
  expect(chunks()).toHaveLength(4);
  expect(inits()).toHaveLength(1);
});

it.each<[string, () => void]>([
  ["no connection", () => { onChannel = failing(3, dropped, onChannel); }],
  ["a channel check that never answers", () => { onChannel = failing(2, () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }, onChannel); }],
  ["YouTube failing the channel check", () => { onChannel = failing(2, unavailable, onChannel); }],
  ["Google failing to renew the sign-in", () => { signIn({ channel: { id: "first", title: "First" }, expiresAt: 0 }); onToken = failing(2, unavailable, onToken); }],
  ["YouTube failing to say what it holds", () => { onProbe = failing(5, unavailable, onProbe); }],
])("keeps a half-sent upload when Scarlet opens again to %s", async (_, trouble) => {
  signIn({ channel: { id: "first", title: "First" } });
  const { id } = await closeDuringSecondChunk(2 * CHUNK + 1000);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onProbe = holding(CHUNK);
  trouble();
  reopen();
  expect(await runOut(id, 1000)).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(inits()).toHaveLength(1);
  expect(rangeOf(chunks()[2]!)).toBe(`bytes ${CHUNK}-${2 * CHUNK - 1}/${renderBytes}`);
});

it("goes on at the next start when Scarlet closes while an upload waits for the connection", async () => {
  await prerender();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onChunk = call => (chunks().length === 1 ? youtubeChunk : dropped)(call);
  onProbe = dropped;
  const { id } = publish();
  await untilItWaits(id);
  vi.useRealTimers();
  await workspace.ctx.close();
  onChunk = youtubeChunk;
  onProbe = holding(CHUNK);
  reopen();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, id)).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(inits()).toHaveLength(1);
});

it("closes at once while a try asks YouTube whether it made the video, and finds it at the next start", async () => {
  signIn({ channel: { id: "first", title: "First" } });
  const id = await loseTheLastReply();
  let question: Call | undefined;
  onProbe = call => new Promise((_, reject) => { question = call; call.signal!.onabort = () => reject(call.signal!.reason); });
  await runClock(id, 1000, () => Boolean(question));
  vi.useRealTimers();
  await workspace.ctx.close();
  // Closing ended the question, not its time limit, and nothing more was asked.
  expect(question!.signal!.reason.name).toBe("AbortError");
  expect(calls.at(-1)).toBe(question);
  onProbe = () => json(200, { id: "vid_landed" });
  reopen();
  await settle();
  expect(getYouTubeUpload(workspace.ctx, id)).toMatchObject({ phase: "done", videoId: "vid_landed" });
});

it.each(["same size", "shorter", "unchanged", "no bytes"])("never resumes an unverified older upload (%s)", async which => {
  const size = 2 * CHUNK + 1000;
  const finished = await restartDuringSecondChunk(size, () => new Response(null, {
    status: 308, headers: which === "no bytes" ? {} : { Range: `bytes=0-${CHUNK - 1}` },
  }), file => {
    if (which === "shorter") truncateSync(file, size - 1);
    if (which === "same size") writeFileSync(file, Buffer.alloc(size, 8));
  }, true);
  expect(probes().map(rangeOf)).toEqual([`bytes */${size}`]);
  expect(chunks()).toHaveLength(2);
  expect(inits()).toHaveLength(1);
  expect(finished).toMatchObject({ phase: "failed", errorCode: "render_changed", error: expect.stringContaining("verify") });
  expect(await publishAndSettle()).toMatchObject({ phase: "done", reusedRender: false });
});

it("keeps a pending linked export intact when an older YouTube session cannot verify its video", async () => {
  const { ctx } = workspace;
  const owner = crypto.randomUUID();
  const saved = ctx.renders.request({ projectId: project.id, version, kind: "full", range: null, quality: "delivery" },
    owner, { ticket: 7, name: "Export.mp4", deviceId: crypto.randomUUID() });
  await settle();
  const original = ctx.repos.renders.get(saved.id)!;
  const upload = await restartDuringSecondChunk(renderBytes, () =>
    new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK - 1}` } }), undefined, true);
  expect(upload).toMatchObject({ phase: "failed", renderId: saved.id });
  const fresh = await publishAndSettle();
  expect(fresh).toMatchObject({ phase: "done", reusedRender: false });
  expect(fresh.renderId).not.toBe(saved.id);
  expect(workspace.ctx.renders.exports()).toMatchObject([{ id: saved.id, state: "done", path: original.path, export: { owner } }]);
});

it("recovers an older upload when YouTube already has it, even without the local video", async () => {
  const finished = await restartDuringSecondChunk(CHUNK + 500, () => json(200, { id: "vid_legacy" }), file => rmSync(file), true);
  expect(finished).toMatchObject({ phase: "done", videoId: "vid_legacy" });
  expect(chunks()).toHaveLength(2);
  expect(inits()).toHaveLength(1);
});

it("asks the editor to check YouTube if an older session expired after sending the final chunk", async () => {
  const finished = await restartDuringSecondChunk(CHUNK + 500, () => new Response(null, { status: 410 }), undefined, true);
  expect(finished).toMatchObject({ phase: "failed", errorCode: "youtube_session_expired", error: expect.stringContaining("YouTube Studio") });
  expect(chunks()).toHaveLength(2);
  expect(inits()).toHaveLength(1);
});

it.each(["before", "after"])("stops if the video changes %s the first chunk and makes a fresh render on retry", async when => {
  await prerender();
  const { ctx } = workspace;
  const render = ctx.repos.renders.select("project_id = ? AND state = 'done'", [project.id])[0]!;
  const file = join(ctx.paths.renders(project.id), render.path!);
  const replace = () => writeFileSync(file, Buffer.alloc(renderBytes, 8));
  const init = onInit;
  if (when === "before") onInit = call => { replace(); return init(call); };
  else onChunk = call => { replace(); return youtubeChunk(call); };
  expect(await publishAndSettle()).toMatchObject({ phase: "failed", errorCode: "render_changed" });
  expect(chunks()).toHaveLength(when === "before" ? 0 : 1);
  onInit = init;
  onChunk = youtubeChunk;
  expect(await publishAndSettle()).toMatchObject({ phase: "done", reusedRender: false });
  expect((chunks().at(-1)!.body as Uint8Array)[0]).toBe(7);
});

it("never appends a different video to the bytes already uploaded before restart", async () => {
  const finished = await restartDuringSecondChunk(2 * CHUNK + 1000, () =>
    new Response(null, { status: 308, headers: { Range: `bytes=0-${CHUNK - 1}` } }), file => {
    rmSync(file);
    writeFileSync(file, Buffer.alloc(renderBytes, 8));
  });
  expect(chunks()).toHaveLength(2);
  expect(finished).toMatchObject({ phase: "failed", errorCode: "render_changed" });
});

it("marks a resumed YouTube upload done without re-uploading when YouTube already finalized it before restart", async () => {
  const finished = await restartDuringSecondChunk(CHUNK + 500, () => json(200, { id: "vid_already_done" }));
  expect(finished).toMatchObject({ phase: "done", videoId: "vid_already_done" });
  expect(chunks()).toHaveLength(2);
  expect(inits()).toHaveLength(1);
});

it("recovers the finished YouTube link even when the local video disappeared during restart", async () => {
  const finished = await restartDuringSecondChunk(CHUNK + 500, () => json(200, { id: "vid_final" }), file => rmSync(file));
  expect(finished).toMatchObject({ phase: "done", videoId: "vid_final" });
  expect(chunks()).toHaveLength(2);
  expect(inits()).toHaveLength(1);
});

it("starts over when a saved session expired before the last chunk went out", async () => {
  const finished = await restartDuringSecondChunk(2 * CHUNK + 500, () => new Response(null, { status: 404 }));
  expect(finished).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(inits()).toHaveLength(2);
  expect(rangeOf(chunks()[2]!)).toBe(`bytes 0-${CHUNK - 1}/${renderBytes}`);
});

it("never starts a second upload when an expired session may already have made the video", async () => {
  const finished = await restartDuringSecondChunk(CHUNK + 500, () => new Response(null, { status: 410 }));
  expect(finished).toMatchObject({ phase: "failed", errorCode: "youtube_session_expired" });
  expect(inits()).toHaveLength(1);
  expect(chunks()).toHaveLength(2);
});

it("keeps the original upload error when the final confirmation probe fails", async () => {
  renderBytes = 1000;
  onChunk = () => json(200, {});
  onProbe = () => { throw new TypeError("fetch failed"); };
  expect(await publishAndSettle()).toMatchObject({ phase: "failed", errorCode: "youtube_missing_video_id" });
  expect(probes()).toHaveLength(1);
});

it("keeps uploading when the library can't save how far it got", async () => {
  await prerender();
  // The disk is full as YouTube takes the first chunk, and has room again by the second.
  onChunk = call => {
    workspace.ctx.db.exec(`PRAGMA query_only = ${chunks().length === 1 ? "ON" : "OFF"}`);
    return youtubeChunk(call);
  };
  expect(await publishAndSettle()).toMatchObject({ phase: "done", videoId: "vid_123" });
  expect(inits()).toHaveLength(1);
  expect(chunks()).toHaveLength(3);
});

it("keeps waiting for the export when the library can't save how far it got", async () => {
  const { ctx } = workspace;
  holdRender();
  const job = publish();
  const render = ctx.repos.renders.get(job.renderId!)!;
  ctx.db.exec("PRAGMA query_only = ON");
  try {
    expect(() => ctx.bus.publish({ type: "render.updated", projectId: project.id, render: { ...render, state: "running", progress: 0.25 } })).not.toThrow();
  } finally { ctx.db.exec("PRAGMA query_only = OFF"); }
  openRender!();
  await settle();
  expect(getYouTubeUpload(ctx, job.id)?.phase).toBe("done");
});

it("frees the project after an upload whose failure the library couldn't save", async () => {
  const { ctx } = workspace;
  await prerender();
  onChunk = () => { ctx.db.exec("PRAGMA query_only = ON"); return json(413, {}); };
  const { id, renderId } = publish();
  await settle();
  ctx.db.exec("PRAGMA query_only = OFF");
  expect(getYouTubeUpload(ctx, id)).toMatchObject({ phase: "failed", errorCode: "youtube_file_too_large" });

  onChunk = youtubeChunk;
  recoverYouTubeUploads(ctx);
  // Its export is let go too, so that it can be cleared.
  expect(ctx.repos.renders.get(renderId!)?.youtubeUploadId).toBeUndefined();
  expect((await publishAndSettle()).phase).toBe("done");
  expect(events).toContainEqual(expect.objectContaining({ id, phase: "failed" }));
});

it("writes down a finished upload once the library takes it, and lets its export go", async () => {
  const { ctx } = workspace;
  renderBytes = 1000;
  await prerender();
  onChunk = call => { ctx.db.exec("PRAGMA query_only = ON"); return youtubeChunk(call); };
  const { id, renderId } = publish();
  await settle();
  expect(getYouTubeUpload(ctx, id)).toMatchObject({ phase: "done", videoId: "vid_123" });
  const published = () => ctx.repos.activity.select("type = ?", ["youtube.published"]);
  const record = vi.spyOn(ctx.telemetry, "record");
  // The first round comes too early, and the third has nothing left to do.
  expect(() => recoverYouTubeUploads(ctx)).toThrow("readonly");
  expect(published()).toEqual([]);
  ctx.db.exec("PRAGMA query_only = OFF");
  recoverYouTubeUploads(ctx);
  recoverYouTubeUploads(ctx);
  expect(published()).toMatchObject([{ projectId: project.id, summary: "Uploaded to YouTube (private)", data: { videoId: "vid_123" } }]);
  expect(record.mock.calls.filter(([name]) => name === "youtube.upload_finished")).toHaveLength(1);
  expect(ctx.repos.renders.get(renderId!)?.youtubeUploadId).toBeUndefined();
  expect(events.at(-1)).toMatchObject({ id, phase: "done" });
  expect((await publishAndSettle()).phase).toBe("done");
});

it.each<[string, (id: string) => void, Record<string, unknown>]>([
  ["the editor cancels it", id => { cancelYouTubeUpload(workspace.ctx, id); }, { state: "cancelled" }],
  ["its project is in the trash", () => { workspace.ctx.repos.projects.softDelete(project.id); recoverYouTubeUploads(workspace.ctx); }, { state: "cancelled" }],
  ["its video can't be made again", id => {
    workspace.ctx.db.prepare("UPDATE youtube_uploads SET json = json_set(json_remove(json, '$.sessionUri', '$.job.renderId'), '$.job.version', 'ver_gone') WHERE id = ?").run(id);
    recoverYouTubeUploads(workspace.ctx);
  }, { state: "failed", failureCode: "other" }],
])("reports an upload an earlier engine left when %s", async (_, end, outcome) => {
  const { ctx } = workspace;
  const { id } = await publishAndSettle();
  // Only the library knows this one: the engine that ran it stopped without a word.
  ctx.db.prepare(`INSERT INTO youtube_uploads (id, project_id, state, worker_pid, json, created_at)
    SELECT 'ytup_left', project_id, 'uploading', NULL, json_set(json, '$.job.id', 'ytup_left', '$.job.phase', 'uploading'), created_at FROM youtube_uploads WHERE id = ?`).run(id);
  const record = vi.spyOn(ctx.telemetry, "record");
  end("ytup_left");
  expect(getYouTubeUpload(ctx, "ytup_left")?.phase).toBe(outcome.state);
  expect(record.mock.calls).toEqual([["youtube.upload_finished", { visibility: "private", reusedRender: false, ...outcome }]]);
});
