import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocket, type WebSocketServer } from "ws";
import { createProject, type Project } from "@scarlet/timeline";
import { LIBRARY_PROJECT_ID, Render, WsEvent } from "@scarlet/shared";
import * as machine from "./services/machine.js";
import * as storage from "./services/storage.js";
import { PEER_HEADER } from "./devices/origin.js";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken, editorToken } from "./auth.js";
import { projectRows } from "./devices/projectSnapshot.js";
import { logActivity } from "./services/activity.js";
import { attachWebSocket } from "./ws.js";
import { elevenLabsSetup } from "./transcribe/elevenlabsSetup.js";

let directory: string;
let workspace: ScarletApp;
let server: Server;
let wss: WebSocketServer;
let port: number;
let project: Project;
let lines: string[];
const open: Array<WebSocket | Socket> = [];

beforeEach(async () => {
  // The heartbeat runs on an interval. Only intervals are faked: sockets keep real time.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  // Every test starts with a healthy host, independent of how busy the test runner is.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  vi.spyOn(storage, "libraryDisk").mockResolvedValue({ freeBytes: 16 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
  directory = mkdtempSync(join(tmpdir(), "scarlet-ws-test-"));
  // Each test reads its own engine's log: a client closed in teardown is logged a moment later.
  const said: string[] = lines = [];
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {}, log: line => said.push(line) });
  project = workspace.ctx.repos.projects.insert(createProject("Realtime"));
  server = createServer((_req, res) => res.end("ok"));
  wss = attachWebSocket(server, workspace.ctx);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const socket of open.splice(0)) "terminate" in socket ? socket.terminate() : socket.destroy();
  wss.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  vi.useRealTimers();
  await workspace.ctx.close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const ws = () => lines.filter(line => line.startsWith("[ws]"));

/** A connected client and everything the engine has sent it, in order. */
async function client(query = `?token=${accessToken(workspace.ctx)}`, headers?: Record<string, string>) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, { headers });
  open.push(socket);
  const received: Array<Record<string, unknown>> = [];
  socket.on("message", data => received.push(JSON.parse(data.toString())));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  const say = (message: unknown) => socket.send(typeof message === "string" ? message : JSON.stringify(message));
  /** Messages arrive in the order sent, so a pong marks everything before it as handled. */
  const settled = async () => {
    const pongs = received.filter(m => m.type === "pong").length;
    say({ type: "ping" });
    await vi.waitFor(() => expect(received.filter(m => m.type === "pong")).toHaveLength(pongs + 1));
  };
  return { socket, received, say, settled, events: () => received.filter(m => m.type !== "pong") };
}

/**
 * What the engine answers to a raw upgrade request, or "closed" when it only hangs up. `reset` cuts the connection off
 * as the answer comes, as the system does for a program that is ended.
 */
function upgrade(requestLine: string, headers: string[] = [], reset = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    open.push(socket);
    let answer = "";
    socket.on("data", chunk => {
      answer += chunk.toString();
      if (reset) socket.resetAndDestroy();
    });
    socket.on("close", () => resolve(answer.split("\r\n")[0] || "closed"));
    socket.on("error", reject);
    socket.write([requestLine, "Host: localhost", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...headers, "", ""].join("\r\n"));
  });
}

it("refuses a connection with no token or a wrong one, and says so in the log", async () => {
  expect(await upgrade("GET /ws HTTP/1.1")).toBe("HTTP/1.1 401 Unauthorized");
  expect(await upgrade("GET /ws?token=sct_wrong HTTP/1.1")).toBe("HTTP/1.1 401 Unauthorized");
  expect(await upgrade("GET /ws HTTP/1.1", ["Authorization: Bearer sct_wrong"])).toBe("HTTP/1.1 401 Unauthorized");
  // One line for the lot, and never what was sent as a token.
  expect(ws()).toEqual(["[ws] refused a connection: missing or invalid token"]);
});

it("refuses a stale workspace before opening a paid dictation session", async () => {
  const { ctx } = workspace;
  ctx.env.elevenLabsKey = "first-fixture";
  ctx.env.elevenLabsLiveModel = "fixture";
  ctx.repos.settings.update({ transcription: { provider: "elevenlabs", elevenLabs: { liveDictation: true } } });
  const revision = elevenLabsSetup(ctx, true).liveDictationRevision!;
  ctx.env.elevenLabsKey = "second-fixture";
  const request = `GET /ws/dictation?token=${editorToken(ctx)}&elevenLabsConnection=${encodeURIComponent(revision)} HTTP/1.1`;
  expect(await upgrade(request)).toBe("HTTP/1.1 409 Conflict");
});

it("allows live dictation only from the editor and only when enabled", async () => {
  expect(await upgrade(`GET /ws/dictation?token=${accessToken(workspace.ctx)} HTTP/1.1`)).toBe("HTTP/1.1 401 Unauthorized");
  const request = `GET /ws/dictation?token=${editorToken(workspace.ctx)} HTTP/1.1`;
  expect(await upgrade(request, [`${PEER_HEADER}: 1`])).toBe("HTTP/1.1 401 Unauthorized");
  expect(await upgrade(request)).toBe("HTTP/1.1 409 Conflict");
});

it("keeps serving when a dictation connection it refused is cut off", async () => {
  // What would have stopped the engine: cli.ts exits on it.
  const crashes: unknown[] = [];
  const crashed = (error: unknown) => { crashes.push(error); };
  process.on("uncaughtException", crashed);
  try {
    for (let i = 0; i < 5; i++) {
      expect(await upgrade("GET /ws/dictation HTTP/1.1", [], true)).toBe("HTTP/1.1 401 Unauthorized");
      expect(await upgrade(`GET /ws/dictation?token=${editorToken(workspace.ctx)} HTTP/1.1`, [], true)).toBe("HTTP/1.1 409 Conflict");
    }
    // The engine hears of the last one a moment after this end is gone.
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(crashes).toEqual([]);
  } finally {
    process.off("uncaughtException", crashed);
  }
  await (await client()).settled();
});

it("accepts the access token in the address or in an Authorization header", async () => {
  await client();
  await client("", { Authorization: `Bearer ${accessToken(workspace.ctx)}` });
  expect(ws()).toEqual(["[ws] a client connected (1 open)", "[ws] a client connected (2 open)"]);
});

it("hangs up on an address it can't read and keeps serving", async () => {
  // "//" is not a URL Node can parse against a base. A throw here would be uncaught and stop the engine.
  expect(await upgrade("GET // HTTP/1.1")).toBe("closed");
  expect(ws()).toEqual(["[ws] dropped a connection: Invalid URL"]);
  const after = await client();
  await after.settled();
});

it("closes unowned upgrades and continues accepting the realtime channel", async () => {
  expect(await upgrade("GET /other HTTP/1.1")).toBe("closed");
  expect(ws()).toEqual([]);
  await (await client()).settled();
});

it("hands a different upgrade path to its explicit owner when embedded", () => {
  const shared = createServer();
  const owner = vi.fn();
  const realtime = attachWebSocket(shared, workspace.ctx, owner);
  const socket = new PassThrough(), head = Buffer.alloc(0), req = { url: "/other" };
  try {
    shared.emit("upgrade", req, socket, head);
    expect(owner).toHaveBeenCalledWith(req, socket, head);
    expect(socket.destroyed).toBe(false);
  } finally { socket.destroy(); realtime.close(); }
});

it("follows a project that exists and says when one doesn't", async () => {
  const { say, settled, events } = await client();
  say({ type: "subscribe", projectId: project.id });
  say({ type: "subscribe", projectId: "prj_missing" });
  // Neither of these is a message the engine knows: both are ignored and the connection stays up.
  say("not json");
  say({ type: "subscribe" });
  await settled();
  expect(events()).toEqual([
    { type: "media.speakerProgress", projectId: project.id, active: {} },
    { type: "project.resources", projectId: project.id, resources: {} },
    { type: "project.subscribed", projectId: project.id, found: true },
    { type: "project.subscribed", projectId: "prj_missing", found: false },
  ]);
  expect(ws().slice(1)).toEqual([`[ws] a client follows ${project.id}`, "[ws] a client asked to follow an unknown project, prj_missing",
    // Said once a minute each, so a window and engine that disagree on a message can be seen.
    "[ws] ignored a client message that isn’t JSON", "[ws] ignored a client message the engine doesn’t understand: type=subscribe"]);
});

it("shares one resource reading with local and linked subscribers and clears it after recovery", async () => {
  const { ctx } = workspace;
  const other = await client(), local = await client(), peer = await client(undefined, { [PEER_HEADER]: "1" });
  const second = ctx.repos.projects.insert(createProject("Linked"));
  const pressure = (c: typeof local) => c.events().filter(event => event.type === "project.resources");
  const event = (id: string, resources: object) => ({ type: "project.resources", projectId: id, resources });
  const disk = { freeBytes: 2 * 1024 ** 3, criticalBytes: storage.CRITICAL_DISK_BYTES, level: "critical" };
  const sample = vi.mocked(storage.libraryDisk).mockResolvedValue({ freeBytes: disk.freeBytes, totalBytes: 32 * 1024 ** 3, low: true });
  const cleanup = vi.spyOn(storage, "relieveDiskSpaceIfLow");
  while (ctx.pending.size) await Promise.allSettled(ctx.pending);
  sample.mockClear();
  local.say({ type: "subscribe", projectId: project.id });
  await local.settled();
  await vi.waitFor(() => expect(pressure(local).at(-1)).toEqual(event(project.id, { disk })));
  peer.say({ type: "subscribe", projectId: second.id });
  await peer.settled();
  expect(pressure(peer)).toEqual([event(second.id, { disk })]);
  expect(WsEvent.parse(pressure(peer)[0])).toEqual(event(second.id, { disk }));
  expect(sample).toHaveBeenCalledOnce();
  expect(cleanup).not.toHaveBeenCalled();

  local.say({ type: "unsubscribe", projectId: project.id });
  await local.settled();
  const seen = pressure(local);
  sample.mockResolvedValue({ freeBytes: 12 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, low: false });
  ctx.renders.onMemoryChange();
  while (ctx.pending.size) await Promise.allSettled(ctx.pending);
  await Promise.all([local.settled(), peer.settled(), other.settled()]);
  expect(pressure(peer)).toEqual([event(second.id, { disk }), event(second.id, {})]);
  expect(pressure(other)).toEqual([]);
  expect(pressure(local)).toEqual(seen);
  peer.socket.close();
  await vi.waitFor(() => expect(ctx.bus.listenerCount("resources.changed")).toBe(0));
  sample.mockClear();
  ctx.renders.onMemoryChange();
  expect(sample).not.toHaveBeenCalled();
});

it("sends a project's events to the clients following it, and everything else to all", async () => {
  const follower = await client(), other = await client();
  follower.say({ type: "subscribe", projectId: project.id });
  await follower.settled();
  const publish = (event: unknown) => workspace.ctx.bus.publish(event as WsEvent);
  const scoped = { type: "media.previewReady", projectId: project.id, mediaId: "med_1" };
  const elsewhere = { type: "media.previewReady", projectId: "prj_other", mediaId: "med_2" };
  const everyone = [
    { type: "render.settings.updated" },
    { type: "activity.added", projectId: null, entry: { id: "act_1" } },
    // A notification names its project but is for the editor wherever they are.
    { type: "notification", title: "Change ready", projectId: "prj_other" },
  ];
  for (const event of [scoped, elsewhere, ...everyone]) publish(event);
  await Promise.all([follower.settled(), other.settled()]);
  expect(follower.events().slice(3)).toEqual([scoped, ...everyone]);
  expect(other.events()).toEqual(everyone);

  follower.say({ type: "unsubscribe", projectId: project.id });
  await follower.settled();
  publish(scoped);
  publish({ type: "render.settings.updated" });
  await follower.settled();
  expect(follower.events().slice(3 + 1 + everyone.length)).toEqual([{ type: "render.settings.updated" }]);
});

it("keeps channel updates and private video links with the native editor", async () => {
  const ctx = workspace.ctx;
  const host = await client(), editor = await client(`?token=${editorToken(ctx)}`);
  for (const c of [host, editor]) c.say({ type: "subscribe", projectId: project.id });
  await Promise.all([host.settled(), editor.settled()]);
  const connection = { type: "youtube.connection.updated", status: { authUrl: "https://google.test/consent" } };
  const upload = { type: "youtube.upload.updated", projectId: project.id, upload: { title: "Private draft" } };
  ctx.bus.publish(connection as WsEvent);
  ctx.bus.publish(upload as WsEvent);
  const entry = logActivity(ctx, { projectId: project.id, actor: { type: "scarlet", name: "Scarlet" },
    type: "youtube.published", summary: "Uploaded to YouTube (unlisted)", data: { videoId: "private-id", studioUrl: "https://studio.test/private-id" } });
  ctx.bus.publish({ type: "render.settings.updated" });
  await Promise.all([host.settled(), editor.settled()]);
  expect(editor.events().slice(3)).toEqual([connection, upload, { type: "activity.added", projectId: project.id, entry }, { type: "render.settings.updated" }]);
  expect(host.events().slice(3)).toEqual([{ type: "render.settings.updated" }]);

  const history = async (token: string) => (await workspace.app.request(`/api/projects/${project.id}/activity?type=youtube`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json();
  expect(await history(editorToken(ctx))).toEqual({ activity: [entry] });
  expect(await history(accessToken(ctx))).toEqual({ activity: [] });
  const rows = projectRows(ctx, project.id);
  expect(JSON.parse(String(rows.activity![0]!.json))).toMatchObject({ type: entry.type, summary: "Uploaded to YouTube", data: {} });
  expect(JSON.stringify(rows.activity)).not.toContain("private-id");
});

it("logs a client leaving, and stops sending to it", async () => {
  const leaving = await client(), staying = await client();
  leaving.socket.close(1000);
  await vi.waitFor(() => expect(ws().at(-1)).toBe("[ws] a client disconnected with code 1000 (1 open)"));
  workspace.ctx.bus.publish({ type: "render.settings.updated" });
  await staying.settled();
  expect(staying.events()).toEqual([{ type: "render.settings.updated" }]);
});

it("drops a client that stops answering the heartbeat, and keeps one that answers", async () => {
  const answering = await client();
  // A client that completes the handshake and then never answers a ping, as a frozen window doesn't.
  const silent = connect(port, "127.0.0.1");
  open.push(silent);
  const closed = new Promise<void>(resolve => silent.on("close", () => resolve()));
  let handshake = "";
  silent.on("data", chunk => { handshake += chunk.toString("latin1"); });
  silent.write(["GET /ws?token=" + accessToken(workspace.ctx) + " HTTP/1.1", "Host: localhost", "Connection: Upgrade", "Upgrade: websocket",
    "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"));
  await vi.waitFor(() => expect(handshake).toContain("101 Switching Protocols"));
  expect(ws().at(-1)).toBe("[ws] a client connected (2 open)");

  const pinged = new Promise<void>(resolve => answering.socket.once("ping", () => resolve()));
  vi.advanceTimersByTime(30_000);
  await pinged;
  await answering.settled(); // Its pong went out before this ping, so the engine has it.
  vi.advanceTimersByTime(30_000);
  await closed;
  expect(ws().at(-1)).toBe("[ws] a client stopped answering and was dropped (1 open)");
  await answering.settled();
});

it("sends linked footage paths only to local subscribers", async () => {
  const local = await client(), peer = await client(undefined, { [PEER_HEADER]: "1" });
  for (const c of [local, peer]) {
    c.say({ type: "subscribe", projectId: project.id });
    await c.settled();
  }
  const watch = { type: "watched_folders.updated" as const, projectId: project.id };
  workspace.ctx.bus.publish(watch);
  const media = { id: "med_camera", kind: "video" as const, name: "Camera.mov", storage: "linked" as const, path: "D:\\Private\\Camera.mov" };
  workspace.ctx.bus.publish({ type: "media.updated", projectId: project.id, media });
  workspace.ctx.bus.publish({ type: "project.updated", projectId: project.id, project: { ...project, media: [media] } });
  await Promise.all([local.settled(), peer.settled()]);
  expect(local.events()).toContainEqual(watch);
  expect(peer.events()).not.toContainEqual(watch);
  for (const c of [local, peer]) {
    const shown = { ...media, path: c === local ? media.path : "Camera.mov" };
    expect(c.events().slice(-2)).toMatchObject([{ media: shown }, { project: { media: [shown] } }]);
  }
});

it("tells another computer about an export, a run and a failure without this computer's folders", async () => {
  const local = await client(), peer = await client(undefined, { [PEER_HEADER]: "1" });
  for (const c of [local, peer]) {
    c.say({ type: "subscribe", projectId: project.id });
    await c.settled();
  }
  const { id: projectId } = project, file = "/Users/sam/Client X/take.mp4", failed = `EACCES: permission denied, open '${file}'`;
  const render = Render.parse({ id: "rnd_export", projectId, version: "head", kind: "export", key: "k", state: "failed", error: "Scarlet can’t find “Take”.", errorDetail: failed,
    export: { name: "Interview.mp4", ticket: 1, owner: "11111111-1111-4111-8111-111111111111", path: "D:\\Client X\\Interview.mp4" } });
  workspace.ctx.bus.publish({ type: "render.updated", projectId, render });
  workspace.ctx.bus.publish({ type: "task.event", projectId, taskId: "tsk_run", event: { type: "tool", text: `Read {"file_path":"${file}"}`, data: { input: { file_path: file } } } });
  const said = "He runs /usr/bin/git and/or stops, so the second take stays.";
  workspace.ctx.bus.publish({ type: "task.event", projectId, taskId: "tsk_run", event: { type: "log", text: said, data: { kind: "editor_progress" } } });
  logActivity(workspace.ctx, { projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "media.failed", summary: `“Take” couldn’t be read: ${failed}` });
  workspace.ctx.bus.publish({ type: "notification", title: "Agent task failed", body: failed, projectId, link: `/p/${projectId}?thread=tsk_run` });
  await Promise.all([local.settled(), peer.settled()]);
  expect(JSON.stringify(local.events().slice(-5)).match(/Client X/g)).toHaveLength(6);
  const sent = "EACCES: permission denied, open 'take.mp4'";
  expect(peer.events().slice(-5)).toMatchObject([
    { render: { error: render.error, export: { path: "Interview.mp4" } } },
    { event: { text: 'Read {"file_path":"take.mp4"}', data: { input: { file_path: "take.mp4" } } } },
    { event: { text: said } }, // A model's own words in the chat.
    { entry: { summary: `“Take” couldn’t be read: ${sent}` } },
    { body: sent, link: `/p/${projectId}?thread=tsk_run` },
  ]);
  expect(JSON.stringify(peer.events())).not.toContain("Client X");
});

it("lets a local host subscribe to the library scope without a project row, and refuses linked peers", async () => {
  const local = await client(), peer = await client(undefined, { [PEER_HEADER]: "1" });
  for (const c of [local, peer]) {
    c.say({ type: "subscribe", projectId: LIBRARY_PROJECT_ID });
    await c.settled();
  }
  expect(local.events()).toEqual([{ type: "project.subscribed", projectId: LIBRARY_PROJECT_ID, found: true }]);
  expect(workspace.ctx.bus.listenerCount("resources.changed")).toBe(0);
  expect(peer.events()).toEqual([{ type: "project.subscribed", projectId: LIBRARY_PROJECT_ID, found: false }]);
  workspace.ctx.bus.publish({
    type: "task.updated",
    projectId: LIBRARY_PROJECT_ID,
    task: {
      id: "tsk_lib", projectId: LIBRARY_PROJECT_ID, kind: "skill_edit", agent: "claude",
      instruction: "Tighten", state: "cancelled", context: {}, createdBy: { type: "human", name: "Editor" },
      hostId: null, changeIds: [], question: null, summary: null,
    },
  });
  await Promise.all([local.settled(), peer.settled()]);
  expect(local.events()).toContainEqual(expect.objectContaining({ type: "task.updated", projectId: LIBRARY_PROJECT_ID }));
  expect(peer.events()).toEqual([{ type: "project.subscribed", projectId: LIBRARY_PROJECT_ID, found: false }]);
});
