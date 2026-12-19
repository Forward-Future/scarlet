import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bestVideoFormat, createProject, type MediaAsset } from "@scarlet/timeline";
import type { ConnectorImport } from "@scarlet/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { snapshot } from "../devices/projectSnapshot.js";
import { markConnectorPeer } from "../devices/connectorAccess.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { filesOnTheWay } from "../services/filesOnTheWay.js";
import * as auth from "../services/googleDriveAuth.js";
import { sweepLeftovers } from "../services/leftovers.js";
import { claimTask } from "../services/taskQueue.js";
import { createTask } from "../services/tasks.js";

const base = "/api/connectors/google-drive";
const bytes = Buffer.from("private media fixture");
const checksum = createHash("sha256").update(bytes).digest("hex");
const first = { id: "test-file", name: "untrusted.mp4", resourceKey: "link-key", size: bytes.length, importId: randomUUID() };
let workspace: ScarletApp;
let projectId: string;
let folder: string;
let imports: string;
let signedIn: boolean;
let allowed: boolean;
let fetchGoogle: ReturnType<typeof vi.fn<typeof fetch>>;
const library = () => workspace.ctx.paths.media(projectId);
const part = () => join(library(), `.drive-${first.importId}.part`);
const open = (env: NodeJS.ProcessEnv = {}) => {
  workspace = createApp({ dataDir: folder, skillsSeedDir: join(folder, "empty"), env, log: () => {} });
  workspace.ctx.speakers.beside = false;
  vi.spyOn(workspace.ctx.render, "probeMedia").mockResolvedValue({ duration: 0, hasAudio: false, kind: "image" });
};
function call(path: string, body?: unknown, token = editorToken(workspace.ctx), extra = {}) {
  return workspace.app.request(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const list = async () => await (await call(imports)).json() as ConnectorImport[];
const select = () => call(imports, { files: [first] });
const change = (action: string) => call(imports + "/" + first.importId, { action });
const metadata = (id = first.id) => Response.json({
  id, name: id + ".png", size: String(bytes.length), mimeType: "image/png", sha256Checksum: checksum, capabilities: { canDownload: true },
});

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "scarlet-connector-test-"));
  signedIn = true;
  allowed = false;
  const status = () => ({ configured: true, connected: signedIn, connecting: false, allowLinked: allowed });
  vi.spyOn(auth, "googleDriveStatus").mockImplementation(status);
  vi.spyOn(auth, "googleDriveToken").mockResolvedValue("secret");
  vi.spyOn(auth, "disconnectGoogleDrive").mockImplementation(() => { signedIn = false; return status(); });
  vi.spyOn(auth, "setGoogleDriveLinked").mockImplementation((_ctx, allow) => { allowed = allow; return status(); });
  fetchGoogle = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unplanned request"));
  vi.stubGlobal("fetch", fetchGoogle);
  open();
  projectId = workspace.ctx.repos.projects.insert(createProject("Test")).id;
  imports = base + "/projects/" + projectId + "/imports";
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(folder, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("limits the entire connector, including status, to native editor actions", async () => {
  const token = accessToken(workspace.ctx);
  allowed = true;
  for (const headers of [{}, { "x-scarlet-peer": "1", "x-scarlet-connector-peer": "1" }]) {
    for (const route of ["/status", "/search", "/connect", "/linked", "/cancel", "/disconnect"]) {
      expect((await call(base + route, route === "/status" ? undefined : {}, token, headers)).status).toBe(403);
    }
    expect((await call(imports, { files: [first] }, token, headers)).status).toBe(403);
    expect((await call(imports, undefined, token, headers)).status).toBe(403);
  }
  expect((await call(base + "/status")).status).toBe(200);
  expect((await call("/api/connectors/other/status")).status).toBe(404);
  expect((await call(base + "/linked", { allow: false })).status).toBe(200);
  expect(allowed).toBe(false);
  expect(fetchGoogle).not.toHaveBeenCalled();
});

it("requires a connected account, valid IDs and an existing project", async () => {
  signedIn = false;
  expect((await select()).status).toBe(403);
  expect((await call(base + "/search", { query: "a" })).status).toBe(403);
  signedIn = true;
  expect((await call(imports, { files: [{ ...first, id: "../invalid" }] })).status).toBe(400);
  expect((await call(imports, { files: [{ ...first, importId: "../../secret" }] })).status).toBe(400);
  expect((await call(imports.replace(projectId, "prj_absent"), { files: [first] })).status).toBe(404);
  expect(fetchGoogle).not.toHaveBeenCalled();
});

it("queues once, holds editing, publishes the verified file and accepts a lost acknowledgement", async () => {
  let finish!: (response: Response) => void;
  const waiting = new Promise<Response>(done => { finish = done; });
  fetchGoogle.mockResolvedValueOnce(metadata()).mockReturnValueOnce(waiting);
  expect((await select()).status).toBe(202);
  expect((await select()).status).toBe(202);
  await vi.waitFor(() => expect(fetchGoogle).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  const progress = await list();
  expect(progress).toMatchObject([{ state: "downloading", name: "test-file.png" }]);
  expect(JSON.stringify(progress)).not.toContain("link-key");
  const files = filesOnTheWay(workspace.ctx, projectId);
  expect(files).toMatchObject([{ sent: 0, total: bytes.length }]);
  finish(new Response(bytes));
  await vi.waitFor(async () => expect(await list()).toEqual([]), { timeout: 10_000 });
  const media = workspace.ctx.repos.projects.listMedia(projectId);
  expect(media).toMatchObject([{ hash: checksum, importId: first.importId, chosenAt: files[0]!.since }]);
  expect(readFileSync(join(library(), media[0]!.path))).toEqual(bytes);
  expect(filesOnTheWay(workspace.ctx, projectId)).toEqual([]);
  expect((await select()).status).toBe(202);
  expect(fetchGoogle).toHaveBeenCalledTimes(2);
});

it("pauses a running job, protects its partial from cleanup, and resumes it after a restart", async () => {
  fetchGoogle.mockResolvedValueOnce(metadata()).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  await select();
  await vi.waitFor(() => expect(fetchGoogle).toHaveBeenCalledTimes(2), { timeout: 10_000 });
  expect((await change("pause")).status).toBe(200);
  expect(await list()).toMatchObject([{ state: "paused" }]);
  writeFileSync(part(), bytes.subarray(0, 4));
  utimesSync(part(), new Date(0), new Date(0));
  await sweepLeftovers(workspace.ctx);
  expect(existsSync(part())).toBe(true);
  await workspace.ctx.close();
  open();
  expect(await list()).toMatchObject([{ state: "paused" }]);
  fetchGoogle.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(bytes.subarray(4), {
    status: 206, headers: { "content-range": `bytes 4-${bytes.length - 1}/${bytes.length}` },
  }));
  await change("resume");
  await vi.waitFor(async () => expect(await list()).toEqual([]), { timeout: 10_000 });
  expect(new Headers(fetchGoogle.mock.calls.at(-1)![1]?.headers).get("Range")).toBe("bytes=4-");
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toMatchObject([{ hash: checksum }]);
});

it("does not grant a replacement ElevenLabs workspace access to a queued Drive import", async () => {
  await workspace.ctx.close();
  open({ ELEVENLABS_API_KEY: "previous", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" });
  workspace.ctx.repos.settings.update({ transcription: { provider: "elevenlabs" } });
  fetchGoogle.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await select();
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed" }]), { timeout: 10_000 });
  await workspace.ctx.close();
  open({ ELEVENLABS_API_KEY: "replacement", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" });
  fetchGoogle.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(bytes));
  await change("resume");
  await vi.waitFor(async () => expect(await list()).toEqual([]), { timeout: 10_000 });
  const [media] = workspace.ctx.repos.projects.listMedia(projectId);
  expect(media?.hash).toBe(checksum);
  expect(media?.transcriptionOnImport).toBeUndefined();
});

it("lets the next file finish after a permissions failure and retries the failed selection", async () => {
  const second = { ...first, id: "second", importId: randomUUID() };
  fetchGoogle.mockResolvedValueOnce(new Response("secret", { status: 403 }))
    .mockResolvedValueOnce(metadata("second")).mockResolvedValueOnce(new Response(bytes));
  await call(imports, { files: [first, second] });
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed" }]), { timeout: 10_000 });
  expect((await list())[0]!.error).not.toContain("secret");
  expect(filesOnTheWay(workspace.ctx, projectId)).toEqual([]);
  fetchGoogle.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(bytes));
  expect((await change("resume")).status).toBe(200);
  await vi.waitFor(async () => expect(await list()).toEqual([]), { timeout: 10_000 });
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toHaveLength(2);
});

it("downloads a failed file again when the editor selects it again, as its message asks", async () => {
  // The file was replaced in Google Drive during the download.
  fetchGoogle.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response("another media fixture"));
  await select();
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed", error: expect.stringContaining("Select the file again") }]), { timeout: 10_000 });
  // A new selection has an import ID of its own, and the name and size the file has now.
  const again = { ...first, name: "renamed.mp4", importId: randomUUID() };
  let finish!: (response: Response) => void;
  fetchGoogle.mockReturnValueOnce(new Promise<Response>(done => { finish = done; })).mockResolvedValueOnce(new Response(bytes));
  expect((await call(imports, { files: [again] })).status).toBe(202);
  expect(await list()).toMatchObject([{ state: "downloading", name: "renamed.mp4", error: null }]);
  finish(metadata());
  await vi.waitFor(async () => expect(await list()).toEqual([]), { timeout: 10_000 });
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toMatchObject([{ hash: checksum }]);
});

/** A real video of this size, made for the test. */
async function makeVideo(name: string, size: string) {
  const file = join(folder, name + ".mp4");
  await ffmpeg(["-f", "lavfi", "-i", `color=blue:size=${size}:d=1`, "-c:v", "libx264", "-y", file]);
  return file;
}
/**
 * Put real videos of these sizes in Drive. One without a size never finishes downloading, one of size "" can't be
 * opened, and one that is held arrives once its wait is over.
 */
async function fillDrive(sizes: Record<string, string | undefined>, held: Record<string, Promise<void>> = {}) {
  vi.mocked(workspace.ctx.render.probeMedia).mockRestore();
  const videos = new Map<string, Buffer>();
  for (const [id, size] of Object.entries(sizes)) if (size) videos.set(id, readFileSync(await makeVideo(id, size)));
  fetchGoogle.mockImplementation(async (input, init) => {
    const url = new URL(String(input)), id = url.pathname.split("/").pop()!, video = videos.get(id);
    if (sizes[id] === "") return new Response(null, { status: 403 });
    if (url.searchParams.get("alt") !== "media") {
      return Response.json({ id, name: id + ".mp4", size: String(video?.length ?? 1), mimeType: "video/mp4", capabilities: { canDownload: true } });
    }
    const stopped = new Promise<never>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    if (!video) return stopped;
    await Promise.race([held[id], stopped]);
    return new Response(new Uint8Array(video));
  });
}
/** Choose these videos in Drive for the project, in this order. */
async function selectVideos(...ids: string[]) {
  const files = ids.map(id => ({ id, name: id + ".mp4", size: 1, importId: randomUUID() }));
  expect((await call(imports, { files })).status).toBe(202);
  return files;
}
const arrived = (count: number) => vi.waitFor(() => expect(workspace.ctx.repos.projects.listMedia(projectId)).toHaveLength(count), { timeout: 20_000 });
const allEnded = () => vi.waitFor(() => expect(filesOnTheWay(workspace.ctx, projectId)).toEqual([]), { timeout: 20_000 });
const projectFormat = () => workspace.ctx.repos.projects.header(projectId)!.settings;
const ask = () => createTask(workspace.ctx, { projectId, kind: "edit", agent: "claude", instruction: "Make a first cut", context: {},
  createdBy: { type: "human", name: "Editor" } }).id;
/** The request Scarlet starts on next, if one can start. */
function startNext() {
  const host = workspace.ctx.repos.hosts.put({ id: "host", name: "Mac", userId: "user", platform: "darwin", online: true,
    agents: [{ id: "claude", installed: true }], lastSeenAt: new Date().toISOString() });
  return claimTask(workspace.ctx, host, undefined, ["claude"], undefined, [])?.id;
}
const changeProject = (body: unknown) => workspace.app.request("/api/projects/" + projectId, { method: "PATCH", body: JSON.stringify(body),
  headers: { authorization: "Bearer " + editorToken(workspace.ctx), "content-type": "application/json" } });

it.each([["arrives", "180x320"], ["can't be downloaded", ""], ["is cancelled", undefined]])(
  "gives a new project the best format among its videos once the last one %s", async (_end, last) => {
    await fillDrive({ screen: "294x192", camera: "320x180", last });
    const files = await selectVideos("screen", "camera", "last");
    await vi.waitFor(() => expect(workspace.ctx.repos.projects.listMedia(projectId).length).toBeGreaterThan(1), { timeout: 20_000 });
    if (last === undefined) expect((await call(imports + "/" + files[2]!.importId, { action: "cancel" })).status).toBe(200);
    await allEnded();
    expect(projectFormat()).toMatchObject({ width: 320, height: 180, aspect: "16:9" });
  });

it("gives a new project the format of the videos that are in when a request starts without the rest", async () => {
  await fillDrive({ screen: "294x192", camera: "320x180", last: undefined });
  await selectVideos("screen", "camera", "last");
  await arrived(2);
  const id = ask();
  expect(startNext()).toBeUndefined();
  expect((await call(`/api/tasks/${id}/start-now`, {})).status).toBe(200);
  expect(startNext()).toBe(id);
  expect(projectFormat()).toMatchObject({ width: 320, height: 180, aspect: "16:9" });
});

it("gives a request the format of the videos it waited for, which stands when ones chosen after it arrive", async () => {
  const phone = Promise.withResolvers<void>(), camera = Promise.withResolvers<void>();
  await fillDrive({ phone: "180x320", camera: "320x180" }, { phone: phone.promise, camera: camera.promise });
  await selectVideos("phone");
  const id = ask();
  await new Promise(resolve => setTimeout(resolve, 5));
  await selectVideos("camera");
  expect(startNext()).toBeUndefined();
  phone.resolve();
  await vi.waitFor(() => expect(startNext()).toBe(id), { timeout: 20_000 });
  expect(projectFormat()).toMatchObject({ width: 180, height: 320, aspect: "9:16" });
  camera.resolve();
  await allEnded();
  expect(projectFormat()).toMatchObject({ width: 180, height: 320, aspect: "9:16" });
});

it("gives a new project the format of its first video while a request is already at work", async () => {
  const id = ask();
  expect(startNext()).toBe(id);
  await fillDrive({ phone: "180x320", later: undefined });
  await selectVideos("phone", "later");
  await arrived(1);
  expect(projectFormat()).toMatchObject({ width: 180, height: 320, aspect: "9:16" });
});

/** Copy a video of this size in from this computer, as the window does with each of a new project's first files. */
async function copyIn(name: string, size: string) {
  const res = await call(`/api/projects/${projectId}/media/import`, { path: await makeVideo(name, size), importId: randomUUID(), deferFormat: true });
  expect(res.status).toBe(201);
  return (await res.json() as { media: MediaAsset }).media;
}

it.each([["the best is on this computer", "180x320", "320x180"], ["the best came from Drive", "320x180", "180x320"]])(
  "counts a new project's videos from this computer and from Drive towards its format when %s", async (_where, drive, last) => {
    const { settings, head } = workspace.ctx.repos.projects.header(projectId)!;
    await fillDrive({ drive });
    const screen = await copyIn("screen", "294x192");
    await selectVideos("drive");
    await allEnded();
    // With the last of its own files in, the window asks for the best format among them.
    const files = [screen, await copyIn("last", last)];
    expect((await changeProject({ settings: bestVideoFormat(files), expectedFormat: { settings, head } })).status).toBe(200);
    expect(projectFormat()).toMatchObject({ width: 320, height: 180, aspect: "16:9" });
  });

it("keeps the format the editor chose after videos from Drive gave the project theirs", async () => {
  const { settings, head } = workspace.ctx.repos.projects.header(projectId)!;
  await fillDrive({ phone: "180x320" });
  await selectVideos("phone");
  await allEnded();
  expect(projectFormat()).toMatchObject({ width: 180, height: 320, aspect: "9:16" });
  await changeProject({ settings: { aspect: "1:1" } });
  const chosen = projectFormat();
  await changeProject({ settings: bestVideoFormat([await copyIn("camera", "320x180")]), expectedFormat: { settings, head } });
  expect(chosen.aspect).toBe("1:1");
  expect(projectFormat()).toEqual(chosen);
});

it.each(["cancel", "disconnect"])("clears waiting files and partials on %s", async action => {
  fetchGoogle.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  await select();
  workspace.ctx.paths.ensureProject(projectId);
  writeFileSync(part(), bytes.subarray(0, 4));
  const result = action === "cancel" ? await change(action) : await call(base + "/disconnect", {});
  expect(result.status).toBe(200);
  expect(existsSync(part())).toBe(false);
  expect(await list()).toEqual([]);
  expect(signedIn).toBe(action === "cancel");
  expect(filesOnTheWay(workspace.ctx, projectId)).toEqual([]);
});

it("keeps unfinished downloads on the project computer when moving a project", async () => {
  fetchGoogle.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await select();
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed" }]), { timeout: 10_000 });
  workspace.ctx.paths.ensureProject(projectId);
  writeFileSync(part(), bytes.subarray(0, 4));
  await expect(snapshot(workspace.ctx, projectId)).rejects.toMatchObject({ code: "project_busy" });
  expect((await change("cancel")).status).toBe(200);
  // A stopped engine or failed unlink can leave a partial without its job.
  writeFileSync(part(), bytes.subarray(0, 4));
  const { manifest, files } = await snapshot(workspace.ctx, projectId);
  expect(files.some(file => file.file === part())).toBe(false);
  expect(JSON.stringify(manifest)).not.toContain(first.importId);
});

it("stops a linked download when access is revoked and keeps the local selection", async () => {
  allowed = true;
  const peer = { "x-scarlet-peer": "1" };
  markConnectorPeer(peer);
  const local = { ...first, id: "local", importId: randomUUID() };
  let stop: AbortSignal | undefined;
  fetchGoogle.mockResolvedValueOnce(metadata()).mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    stop = init!.signal!;
    stop.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })).mockResolvedValueOnce(metadata(local.id)).mockResolvedValueOnce(new Response(bytes));
  expect((await call(imports, { files: [first] }, accessToken(workspace.ctx), peer)).status).toBe(202);
  await vi.waitFor(() => expect(stop).toBeDefined(), { timeout: 10_000 });
  writeFileSync(part(), bytes.subarray(0, 4));
  expect((await call(imports, { files: [local] })).status).toBe(202);
  expect((await call(base + "/linked", { allow: false })).status).toBe(200);
  expect(stop?.aborted).toBe(true);
  expect(existsSync(part())).toBe(false);
  await vi.waitFor(async () => expect(await list()).toEqual([]), { timeout: 10_000 });
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toMatchObject([{ importId: local.importId }]);
});
