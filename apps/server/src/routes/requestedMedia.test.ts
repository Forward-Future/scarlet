import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createScarletMcpServer } from "@scarlet/mcp";
import { ATTEMPT_HEADER, ScarletClient, TASK_HEADER, type Task } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { createTask, saveTask } from "../services/tasks.js";

let root: string, downloads: string, app: ScarletApp, project: string, editor: ScarletClient, host: ScarletClient;
const sessions: Client[] = [];
const access = "/media-import-access";
const terms = ["B cam", "C cam", "wave file"];
const brief = "Find my B cam, C cam and wave file in Downloads and clean up the interview.";
const query = { folder: "Downloads", terms };
const recording = "Interview.WAV";
type Match = { matchId: string; name: string; terms: string[] };

beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-chat-media-")));
  const home = join(root, "home");
  downloads = join(home, "Downloads");
  mkdirSync(downloads, { recursive: true });
  app = createApp({ dataDir: join(root, "library"), skillsSeedDir: join(root, "empty"), env: { HOME: home }, log() {} });
  app.ctx.repos.settings.update({ transcription: { provider: "none" }, mediaStorage: "copy" });
  const connection = { baseUrl: "https://fixture.test", fetch: (input: string | URL | Request, init?: RequestInit) => Promise.resolve(app.app.request(input, init)) };
  editor = new ScarletClient({ ...connection, token: editorToken(app.ctx) });
  host = new ScarletClient({ ...connection, token: accessToken(app.ctx) });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=2", "-y", join(downloads, recording)]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const session of sessions.splice(0)) await session.close();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function claim(task: Task) {
  const startedAt = new Date(Math.max(Date.now(), Date.parse(task.startedAt ?? "") + 1 || 0)).toISOString();
  return saveTask(app.ctx, { ...task, state: "running", startedAt });
}
function request(instruction = brief, projectId = project, context: Task["context"] = {}) {
  return claim(createTask(app.ctx, { projectId, kind: "edit", agent: "codex", createdBy: { type: "human", name: "Editor" }, instruction, context }));
}
function post(task: Task | undefined, route: string, body: unknown, id = project, headers = {}, signal?: AbortSignal) {
  return app.app.request("/api/projects/" + id + "/media/" + route, {
    method: "POST", body: JSON.stringify(body), signal,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken(app.ctx),
      ...(task && { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: task.startedAt! }), ...headers },
  });
}
function permissions() {
  return editor.get<{ pending: { id: string; projectId: string; folder: string; search?: string[] }[]; grants: unknown[] }>(access);
}
async function pending() {
  return vi.waitFor(async () => {
    const [prompt] = (await permissions()).pending;
    expect(prompt).toBeDefined();
    return prompt!;
  }, { timeout: 3000, interval: 10 });
}
const decide = (id: string, decision = "once") => editor.post(access + "/requests/" + id, { decision });
async function approve<T>(result: Promise<T>) {
  await decide((await pending()).id);
  return result;
}
async function find(task: Task, body = query) {
  const response = await approve(post(task, "find-local", body));
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as { matches: Match[]; limited: boolean; unreadable: number };
}

async function session(task: Task) {
  const server = createScarletMcpServer(host, { projectId: project, taskId: task.id, task, agent: "codex",
    author: { type: "agent", name: "Fixture" }, capabilities: { files: true, images: true, audio: false } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fixture", version: "1" });
  await server.connect(a);
  await client.connect(b);
  sessions.push(client);
  return async (name: string, args: Record<string, unknown> = {}) => {
    const response = await client.callTool({ name, arguments: args }) as CallToolResult;
    const text = (response.content[0] as { text: string }).text;
    expect(response.isError, text).toBeFalsy();
    expect(text).not.toContain(root);
    return name === "task_question" ? text : JSON.parse(text);
  };
}

it("confirms a misspelled folder, resolves a take in chat, then imports two cameras and a wave file and edits the empty project", async () => {
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=2", "-c:v", "libx264", "-y", join(downloads, "B-Cam 1.mp4")]);
  for (const file of ["B-Cam 2.mp4", "C_CAM.mp4", "webcam.mp4", "unrelated.mp4"]) {
    copyFileSync(join(downloads, "B-Cam 1.mp4"), join(downloads, file));
  }
  const other = app.ctx.repos.projects.insert(createProject("Other")).id;
  const { task: submitted } = await editor.createTask(project, { kind: "edit", agent: "codex", instruction: brief.replace("Downloads", "Downlaods") });
  const first = claim(submitted);
  expect(JSON.stringify(await host.taskPrompt(first.id))).toContain("media_find");
  const ask = await session(first);
  expect((await ask("project_get")).media).toEqual([]);
  for (const folder of ["Downloads", "Downlaods"]) {
    const denied = await post(first, "find-local", { ...query, folder });
    expect(denied.ok).toBe(false);
    expect(await denied.text()).toContain("task_question");
  }
  expect((await permissions()).pending).toEqual([]);
  await ask("task_question", { text: "Where are the recordings?", choices: ["Downloads", "Another folder"] });
  const second = claim((await editor.answerTask(first.id, "Downloads")).task);
  const search = await session(second);
  const finding = search("media_find", query);
  const prompt = await pending();
  expect(prompt).toMatchObject({ projectId: project, folder: downloads, search: terms, files: [] });
  await decide(prompt.id);
  const result = await finding;
  expect(result.matches.map((m: Match) => m.name)).toEqual(["B-Cam 1.mp4", "B-Cam 2.mp4", "C_CAM.mp4", recording]);
  expect(result.matches[3]).toMatchObject({ terms: ["wave file"], size: expect.any(Number), modifiedAt: expect.any(String) });
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
  await search("task_question", { text: "Which B camera take?", choices: ["B-Cam 1.mp4", "B-Cam 2.mp4"] });
  expect(app.ctx.repos.tasks.get(first.id)?.questionChoices).toEqual(["B-Cam 1.mp4", "B-Cam 2.mp4"]);
  const third = claim((await editor.answerTask(second.id, "B-Cam 2.mp4")).task);
  const edit = await session(third);
  // A new session may have the answer without any of the previous tool results.
  const recalled = await edit("media_find");
  expect(recalled).toEqual(result);
  expect((await permissions()).pending).toEqual([]);
  const matchIds = recalled.matches.slice(1).map((m: Match) => m.matchId);
  expect((await post(second, "import-match", { matchId: matchIds[0] })).status).toBe(409);
  const { media } = await edit("media_import", { matchIds });
  expect(media).toMatchObject([
    { status: "ready", kind: "video", name: "B-Cam 2.mp4" }, { status: "ready", kind: "video", name: "C_CAM.mp4" },
    { status: "ready", kind: "audio", name: recording },
  ]);
  expect((await edit("media_import", { matchIds: [matchIds[0]] })).media[0].deduplicatedFrom).toBe(media[0].mediaId);
  const detail = await edit("project_get");
  expect(detail.media).toHaveLength(3);
  for (const file of detail.media) {
    expect(file.provenance).toMatchObject({ by: "human", taskId: first.id });
    expect(file.addedAfterThisRequest).toBeUndefined();
  }
  expect(app.ctx.repos.projects.header(project)?.settings).toMatchObject({ width: 320, height: 180, fps: 24 });
  // The same call session can immediately use the originals for the first edit, including the separate sound.
  const clip = (index: number, trackId: string, start: number, end: number) => ({
    op: "addClip", trackId, clip: { id: "take" + index, kind: "media", mediaId: media[index].mediaId, timelineIn: start, sourceIn: start, sourceOut: end },
  });
  await edit("timeline_propose", { intent: "requested", description: "Cut between the two cameras", reason: "Use the separate sound.",
    ops: [clip(0, "v1", 0, 1), clip(1, "v1", 1, 2), clip(2, "a1", 0, 2)] });
  const timeline = (await editor.timeline(project)).timeline;
  expect(timeline.tracks.flatMap(t => t.clips.map(c => c.kind === "media" && c.mediaId))).toEqual(media.map((m: { mediaId: string }) => m.mediaId));
  expect(app.ctx.repos.projects.listMedia(other)).toEqual([]);
  expect(await permissions()).toEqual({ pending: [], grants: [] });
});

it("keeps search permission separate from external grants and rejects chat relinks even after a denial", async () => {
  const path = join(downloads, recording);
  const original = join(downloads, "Original.wav");
  copyFileSync(path, original);
  const importing = host.importLocalMedia(project, original, AbortSignal.timeout(10_000));
  await decide((await pending()).id, "folder");
  const { media } = await importing;
  await Promise.allSettled([...app.ctx.pending]);
  const task = request();
  const prior = await find(task);
  const result = post(task, "find-local", query);
  const prompt = await pending();
  await expect(host.post(access + "/requests/" + prompt.id, { decision: "once" })).rejects.toMatchObject({ status: 403 });
  await expect(decide(prompt.id, "folder")).rejects.toMatchObject({ status: 403 });
  await decide(prompt.id, "deny");
  expect((await result).status).toBe(403);
  expect((await post(task, "find-local", {})).status).toBe(403);
  expect((await post(task, "import-match", { matchId: prior.matches[0]!.matchId })).status).toBe(403);
  const chat = host.forProject(project, { taskId: task.id, startedAt: task.startedAt });
  const probe = vi.spyOn(app.ctx.render, "probeMedia");
  await expect(chat.relinkMedia(project, media.id, path)).rejects.toMatchObject({ status: 403 });
  await expect(chat.importMedia(project, { path })).rejects.toMatchObject({ status: 403 });
  await expect(chat.importLocalMedia(project, path, AbortSignal.timeout(2000))).rejects.toMatchObject({ status: 403 });
  await expect(chat.expandMediaPaths([downloads])).rejects.toMatchObject({ status: 403 });
  await expect(chat.uploadAttachment(project, { path })).rejects.toMatchObject({ status: 403 });
  expect((await post(task, "import-frame", { path })).status).toBe(403);
  expect(probe).not.toHaveBeenCalled();
  expect(app.ctx.repos.projects.getMedia(media.id)?.path).toBe(media.path);
  expect((await permissions()).pending).toEqual([]);
  expect((await editor.relinkMedia(project, media.id, path)).media.path).toBe(path);
});

it("does not even probe a missing folder before permission, and removes cancelled requests", async () => {
  rmSync(downloads, { recursive: true });
  const task = request();
  const controller = new AbortController();
  const finding = post(task, "find-local", query, project, {}, controller.signal);
  const id = (await pending()).id;
  controller.abort();
  expect((await finding).status).toBe(403);
  await expect(decide(id)).rejects.toMatchObject({ status: 404 });
  const unavailable = await approve(post(task, "find-local", query));
  expect(unavailable.status).toBe(400);
  expect(await unavailable.text()).not.toContain(root);
  const stopped = post(task, "find-local", query);
  await pending();
  saveTask(app.ctx, { ...task, state: "cancelled" });
  expect((await stopped).status).toBe(403);
  expect(await permissions()).toEqual({ pending: [], grants: [] });
});

it("keeps paths, folders, filenames and matches scoped to the current editor request and project", async () => {
  const task = request();
  const other = app.ctx.repos.projects.insert(createProject("Elsewhere")).id;
  const hidden = join(root, ".private");
  for (const folder of ["~/Downloads/../Desktop", "//server/share", "https://example.com", hidden, app.ctx.paths.media(other)]) {
    const asking = request("Find WAV files in " + folder);
    expect((await post(asking, "find-local", { folder, terms: ["WAV"] })).ok).toBe(false);
  }
  for (const body of [{ ...query, folder: "Movies" }, { ...query, terms: ["secret"] }, { ...query, terms: ["*"] },
    { ...query, terms: [] }, { ...query, terms: ["../WAV"] }, { ...query, path: downloads }]) {
    expect((await post(task, "find-local", body)).ok).toBe(false);
  }
  const history = request(brief, project, { message: "Tighten my edit." });
  const quoted = request("What would that find?\n\nFrom Scarlet’s reply\n> " + brief);
  const remote = request(brief, project, { fromLinkedComputer: true });
  const spawned = request(brief, project, { spawnedFromTaskId: task.id });
  const local = request(brief, project, { dialogueOperation: "local-pauses" });
  const side = saveTask(app.ctx, { ...request(), kind: "hand_off" });
  for (const invalid of [undefined, history, quoted, remote, spawned, local, side, { ...task, startedAt: "2026-01-01T00:00:00Z" }]) {
    expect((await post(invalid, "find-local", query)).ok).toBe(false);
  }
  expect((await post(task, "find-local", query, project, { "x-scarlet-peer": "1" })).status).toBe(403);
  expect((await post(task, "find-local", query, other)).ok).toBe(false);
  expect(await permissions()).toEqual({ pending: [], grants: [] });
  const { matches } = await find(task);
  const { matchId } = matches[0]!;
  expect((await post(task, "import-match", { matchId, path: join(downloads, recording) })).status).toBe(400);
  expect((await post(task, "import-match", { matchId: crypto.randomUUID() })).status).toBe(403);
  expect((await post(request(), "import-match", { matchId })).status).toBe(403);
  expect((await post(request(), "find-local", {})).status).toBe(403);
  expect((await post(request(brief, other), "import-match", { matchId }, other)).status).toBe(403);
  expect((await post(task, "import-match", { matchId }, project, { "x-scarlet-peer": "1" })).status).toBe(403);
  saveTask(app.ctx, { ...task, context: { ...task.context, fromLinkedComputer: true } });
  expect((await post(task, "import-match", { matchId })).status).toBe(403);
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
  expect(app.ctx.repos.projects.listMedia(other)).toEqual([]);
});

// Windows keeps the Desktop in OneDrive while it backs it up, and Linux names it in the editor's language.
it.each(["Desktop", "Schreibtisch"])("finds a take on a Desktop the system keeps elsewhere, asked for as %s", async folder => {
  const desktop = join(root, "home", "OneDrive", "Schreibtisch");
  mkdirSync(desktop, { recursive: true });
  copyFileSync(join(downloads, recording), join(desktop, recording));
  app.ctx.options.env!.SCARLET_FOLDER_DESKTOP = desktop;
  const search = post(request(`Use the wave file on my ${folder}.`), "find-local", { folder, terms: ["wave file"] });
  await Promise.race([search, pending().then(prompt => {
    expect(prompt.folder).toBe(desktop);
    return decide(prompt.id);
  })]);
  const response = await search;
  expect(response.status, await response.clone().text()).toBe(200);
  expect(await response.json()).toMatchObject({ matches: [{ name: recording }] });
});

it("ignores hidden files, documents, subfolders, links and unrelated names, and detects replacements before import", async () => {
  const path = join(downloads, recording);
  mkdirSync(join(downloads, "nested"));
  for (const file of [".private.wav", "B-Cam.txt", "wave file.mp3", "nested/Other.wav"]) copyFileSync(path, join(downloads, file));
  const outside = join(root, "Outside.wav");
  copyFileSync(path, outside);
  linkSync(outside, join(downloads, "Hard link.wav"));
  if (process.platform !== "win32") symlinkSync(outside, join(downloads, "Link.wav"));
  const alias = join(root, "redirect");
  symlinkSync(downloads, alias, "junction");
  const redirect = request("Import WAV from " + alias);
  expect((await approve(post(redirect, "find-local", { folder: alias, terms: ["WAV"] }))).status).toBe(403);
  const task = request();
  const result = await find(task, { ...query, terms: ["WAV", "wave file"] });
  expect(result).toMatchObject({ limited: false, matches: [{ name: recording, terms: ["WAV", "wave file"] }] });
  expect(JSON.stringify(result)).not.toContain(root);
  const { matchId } = result.matches[0]!;
  rmSync(path);
  if (process.platform === "win32") copyFileSync(outside, path);
  else symlinkSync(outside, path);
  const result2 = await post(task, "import-match", { matchId });
  expect(result2.status).toBe(403);
  expect(await result2.text()).not.toContain(root);
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
});

it.skipIf(process.platform !== "darwin")("searches a folder and imports from it whichever way its accent is typed", async () => {
  // Mac apps store an accent apart from its letter. People and models type the two as one.
  const folder = join(root, "home", "Sesión".normalize("NFD")), name = "Canción 1.wav".normalize("NFD");
  mkdirSync(folder);
  copyFileSync(join(downloads, recording), join(folder, name));
  const typed = folder.normalize("NFC");
  const task = request("Import the WAV files from " + typed);
  const { matches } = await find(task, { folder: typed, terms: ["WAV"] });
  expect(matches).toMatchObject([{ name }]);
  expect((await post(task, "import-match", { matchId: matches[0]!.matchId })).status).toBe(201);
  expect(app.ctx.repos.projects.listMedia(project)).toMatchObject([{ name }]);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("respects file access at discovery and again before import", async () => {
  const task = request();
  const path = join(downloads, recording);
  chmodSync(path, 0);
  expect(await find(task)).toEqual({ limited: false, matches: [], unreadable: 1 });
  chmodSync(path, 0o600);
  const { matches } = await find(task);
  chmodSync(path, 0);
  expect((await post(task, "import-match", { matchId: matches[0]!.matchId })).ok).toBe(false);
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
});

it("keeps valid files in a mixed batch, hides decoder errors and deduplicates retries in link mode", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  writeFileSync(join(downloads, "broken.wav"), "not audio");
  const task = request();
  const { matches } = await find(task);
  const call = await session(task);
  const { media } = await call("media_import", { matchIds: matches.map(m => m.matchId) });
  expect(media).toMatchObject([{ status: "failed", reason: expect.stringContaining("readable") }, { name: recording, status: "ready" }]);
  const again = await call("media_import", { matchIds: [matches[1]!.matchId] });
  expect(again.media[0].deduplicatedFrom).toBe(media[1].mediaId);
  expect(app.ctx.repos.projects.listMedia(project)).toMatchObject([{ name: recording, storage: "linked" }]);
});

it("checks the live attempt inside the import and discards a private copy if the request stops", async () => {
  const task = request();
  const { matches } = await find(task);
  const probe = app.ctx.render.probeMedia.bind(app.ctx.render);
  vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    const result = await probe(...args);
    saveTask(app.ctx, { ...task, state: "cancelled" });
    return result;
  });
  const result = await post(task, "import-match", { matchId: matches[0]!.matchId });
  expect(result.status).toBe(409);
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
});

it("keeps a named file narrower than its folder or format and supports an explicit full filename", async () => {
  copyFileSync(join(downloads, recording), join(downloads, "Interview backup.wav"));
  const task = request("Import Interview.WAV from Downloads.");
  for (const term of [".wav", "wave file", "Interview"]) {
    expect((await post(task, "find-local", { ...query, terms: [term] })).status).toBe(403);
  }
  const other = request("Import wave files from Downloads.archive");
  expect((await post(other, "find-local", { ...query, terms: ["WAV"] })).status).toBe(403);
  expect((await permissions()).pending).toEqual([]);
  const exact = await find(task, { ...query, terms: [recording] });
  expect(exact.matches.map(m => m.name)).toEqual([recording]);
  const full = request("Add " + join(downloads, recording));
  const found = await find(full, { folder: downloads, terms: [recording] });
  expect(found.matches.map(m => m.name)).toEqual([recording]);
  expect((await post(full, "find-local", { folder: downloads, terms: ["wav"] })).status).toBe(403);
});

it("finds a named file with curly brackets in its name", async () => {
  const name = "teaser {final}.wav";
  copyFileSync(join(downloads, recording), join(downloads, name));
  const found = await find(request(`Import ${name} from Downloads.`), { ...query, terms: [name] });
  expect(found.matches.map(m => m.name)).toEqual([name]);
});

it("reports incomplete results and never lets an expired selection open a file", async () => {
  for (let i = 0; i < 51; i++) writeFileSync(join(downloads, "Take" + i + ".wav"), "");
  const task = request();
  const { matches, limited } = await find(task);
  expect(limited).toBe(true);
  expect(matches).toHaveLength(50);
  const probe = vi.spyOn(app.ctx.render, "probeMedia");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
  expect((await post(task, "import-match", { matchId: matches[0]!.matchId })).status).toBe(403);
  expect(probe).not.toHaveBeenCalled();
});

it("keeps paths out of a background preparation failure returned through media_wait", async () => {
  const task = request();
  const { matches } = await find(task);
  const call = await session(task);
  vi.spyOn(app.ctx.render, "hashFile").mockRejectedValueOnce(new Error("EACCES " + join(downloads, recording)));
  const { media } = await call("media_import", { matchIds: [matches[0]!.matchId], wait: "none" });
  const status = await call("media_wait", { mediaIds: [media[0].mediaId] });
  expect(status.media[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("permissions") });
});
