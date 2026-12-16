import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import type { ConnectorImport } from "@scarlet/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { snapshot } from "../devices/projectSnapshot.js";
import { markConnectorPeer } from "../devices/connectorAccess.js";
import { filesOnTheWay } from "../services/filesOnTheWay.js";
import * as auth from "../services/googleDriveAuth.js";
import { sweepLeftovers } from "../services/leftovers.js";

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
  await vi.waitFor(() => expect(fetchGoogle).toHaveBeenCalledTimes(2));
  const progress = await list();
  expect(progress).toMatchObject([{ state: "downloading", name: "test-file.png" }]);
  expect(JSON.stringify(progress)).not.toContain("link-key");
  const files = filesOnTheWay(workspace.ctx, projectId);
  expect(files).toMatchObject([{ sent: 0, total: bytes.length }]);
  finish(new Response(bytes));
  await vi.waitFor(async () => expect(await list()).toEqual([]));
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
  await vi.waitFor(() => expect(fetchGoogle).toHaveBeenCalledTimes(2));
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
  await vi.waitFor(async () => expect(await list()).toEqual([]));
  expect(new Headers(fetchGoogle.mock.calls.at(-1)![1]?.headers).get("Range")).toBe("bytes=4-");
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toMatchObject([{ hash: checksum }]);
});

it("does not grant a replacement ElevenLabs workspace access to a queued Drive import", async () => {
  await workspace.ctx.close();
  open({ ELEVENLABS_API_KEY: "previous", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" });
  workspace.ctx.repos.settings.update({ transcription: { provider: "elevenlabs" } });
  fetchGoogle.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await select();
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed" }]));
  await workspace.ctx.close();
  open({ ELEVENLABS_API_KEY: "replacement", ELEVENLABS_TRANSCRIPTION_MODEL: "recording" });
  fetchGoogle.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(bytes));
  await change("resume");
  await vi.waitFor(async () => expect(await list()).toEqual([]));
  const [media] = workspace.ctx.repos.projects.listMedia(projectId);
  expect(media?.hash).toBe(checksum);
  expect(media?.transcriptionOnImport).toBeUndefined();
});

it("lets the next file finish after a permissions failure and retries the failed selection", async () => {
  const second = { ...first, id: "second", importId: randomUUID() };
  fetchGoogle.mockResolvedValueOnce(new Response("secret", { status: 403 }))
    .mockResolvedValueOnce(metadata("second")).mockResolvedValueOnce(new Response(bytes));
  await call(imports, { files: [first, second] });
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed" }]));
  expect((await list())[0]!.error).not.toContain("secret");
  expect(filesOnTheWay(workspace.ctx, projectId)).toEqual([]);
  fetchGoogle.mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(bytes));
  expect((await change("resume")).status).toBe(200);
  await vi.waitFor(async () => expect(await list()).toEqual([]));
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toHaveLength(2);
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
  await vi.waitFor(async () => expect(await list()).toMatchObject([{ state: "failed" }]));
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
  await vi.waitFor(() => expect(stop).toBeDefined());
  writeFileSync(part(), bytes.subarray(0, 4));
  expect((await call(imports, { files: [local] })).status).toBe(202);
  expect((await call(base + "/linked", { allow: false })).status).toBe(200);
  expect(stop?.aborted).toBe(true);
  expect(existsSync(part())).toBe(false);
  await vi.waitFor(async () => expect(await list()).toEqual([]));
  expect(workspace.ctx.repos.projects.listMedia(projectId)).toMatchObject([{ importId: local.importId }]);
});
