import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { TASK_HEADER } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";

let root: string, file: string, app: ScarletApp, project: string;
const open = () => createApp({ dataDir: join(root, "library"), env: {}, log: () => {} });
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-import-access-")));
  app = open();
  app.ctx.repos.settings.update({ transcription: { provider: "none" } });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  const folder = join(root, "گفتگو");
  mkdirSync(folder);
  file = join(folder, "Take 1.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.3", "-y", file]);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function call(path: string, method = "GET", body?: unknown, editor = true, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return app.app.request("/api" + path, {
    method, signal, body: JSON.stringify(body),
    headers: { Authorization: "Bearer " + (editor ? editorToken(app.ctx) : accessToken(app.ctx)), "Content-Type": "application/json", ...headers },
  });
}
const endpoint = "/media-import-access";
const add = (path: string, id = project, headers = {}, signal?: AbortSignal) =>
  call(`/projects/${id}/media/import-local`, "POST", { path }, false, headers, signal);
async function access() {
  const reply = await call(endpoint);
  expect(reply.status).toBe(200);
  return await reply.json() as { pending: { id: string; files: string[] }[]; grants: { id: string; projectId: string }[] };
}
async function requestId() {
  return await vi.waitFor(async () => {
    const request = (await access()).pending[0];
    expect(request).toBeDefined();
    return request!.id;
  }, { timeout: 2000, interval: 10 });
}
const respond = (id: string, decision: string, editor = true) =>
  call(`${endpoint}/requests/${id}`, "POST", { decision }, editor);

it("keeps approval local, one use at a time, and never lets a tool grant itself access", async () => {
  const first = add(file);
  const id = await requestId();
  expect((await access()).pending[0]).toMatchObject({ projectId: project, projectName: "Interview", files: ["Take 1.wav"], folder: join(root, "گفتگو") });
  expect((await call(endpoint, "GET", undefined, false)).status).toBe(403);
  expect((await call(endpoint, "GET", undefined, true, { "x-scarlet-peer": "1" })).status).toBe(403);
  expect((await respond(id, "folder", false)).status).toBe(403);
  expect((await respond(id, "once")).status).toBe(200);
  expect((await first).status).toBe(201);
  expect((await respond(id, "folder")).status).toBe(404);
  expect(await access()).toEqual({ grants: [], pending: [] });
  const again = add(file);
  await respond(await requestId(), "deny");
  expect((await again).status).toBe(403);
  expect(app.ctx.repos.projects.listMedia(project)).toHaveLength(1);
});

it("remembers exactly one project folder across restarts, deduplicates copies, and honors revocation", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "copy" });
  const first = add(file);
  await respond(await requestId(), "folder");
  const { media } = await (await first).json() as { media: { id: string; kind: string } };
  expect(media.kind).toBe("audio");
  await app.ctx.close();
  app = open();
  expect(await (await add(file)).json()).toMatchObject({ media: { id: media.id }, deduplicatedFrom: media.id });
  const next = join(root, "گفتگو", "Take 2.wav");
  copyFileSync(file, next);
  expect((await add(next)).status).toBe(201);
  const other = app.ctx.repos.projects.insert(createProject("Other")).id;
  const cross = add(file, other);
  await respond(await requestId(), "deny");
  expect((await cross).status).toBe(403);
  const nested = join(root, "گفتگو", "nested");
  mkdirSync(nested);
  const child = join(nested, "Take.wav");
  copyFileSync(file, child);
  const nestedRequest = add(child);
  await respond(await requestId(), "deny");
  expect((await nestedRequest).status).toBe(403);
  const query = `?transcriptions=1&mediaId=${media.id}&mediaId=unknown`;
  const selected = await (await call(`/projects/${project}/media` + query)).json() as { media: { id: string }[] };
  expect(selected.media.map(m => m.id)).toEqual([media.id]);
  expect(await (await call(`/projects/${other}/media` + query)).json()).toEqual({ media: [], transcriptions: {} });
  const [grant] = (await access()).grants;
  const target = endpoint + "/grants/" + grant!.id;
  expect((await call(target, "DELETE", undefined, false)).status).toBe(403);
  expect((await call(target, "DELETE")).status).toBe(200);
  const revoked = add(file);
  await respond(await requestId(), "deny");
  expect((await revoked).status).toBe(403);
  expect(app.ctx.repos.projects.listMedia(project)).toHaveLength(2);
});

it("refuses traversal, remote and task requests and removes a cancelled prompt", async () => {
  for (const path of ["../Take.wav", "/a/../b.wav", "https://example.org/test.wav", file + ".txt", file + "\u0000.wav"]) {
    expect((await add(path)).status).toBe(400);
  }
  expect((await add(file, project, { "x-scarlet-peer": "1" })).status).toBe(403);
  expect((await add(file, project, { [TASK_HEADER]: "test" })).status).toBe(403);
  const controller = new AbortController();
  const pending = add(file, project, {}, controller.signal);
  const id = await requestId();
  controller.abort();
  expect((await pending).status).toBe(403);
  expect((await respond(id, "folder")).status).toBe(404);
  expect(await access()).toEqual({ grants: [], pending: [] });
});

it("blocks a redirected folder or file even when the editor approved the displayed path", async () => {
  const alias = join(root, "redirect");
  symlinkSync(join(root, "گفتگو"), alias, "junction");
  const redirected = add(join(alias, "Take 1.wav"));
  await respond(await requestId(), "folder");
  expect((await redirected).status).toBe(403);
  expect((await access()).grants).toEqual([]);
  if (process.platform !== "win32") {
    symlinkSync(file, join(root, "alias.wav"));
    const linked = add(join(root, "alias.wav"));
    await respond(await requestId(), "once");
    expect((await linked).status).toBe(403);
  }
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
});

it.skipIf(process.platform !== "darwin")("imports an approved file whose accents or capitals are typed another way than the Mac stores them", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  // Mac apps store an accent apart from its letter. People and models type the two as one.
  const folder = join(root, "Sesión".normalize("NFD")), name = "Canción 1.wav".normalize("NFD"), stored = join(folder, name);
  mkdirSync(folder);
  copyFileSync(file, stored);
  const accents = add(stored.normalize("NFC"));
  await respond(await requestId(), "folder");
  const reply = await accents;
  expect(reply.status, await reply.clone().text()).toBe(201);
  expect(await reply.json()).toMatchObject({ media: { name, path: stored, storage: "linked" } });
  const capitals = add(join(root, "گفتگو", "TAKE 1.WAV"));
  await respond(await requestId(), "once");
  expect((await capitals).status).toBe(201);
  symlinkSync(file, join(folder, "Canción 2.wav".normalize("NFD")));
  expect((await add(join(folder, "Canción 2.wav").normalize("NFC"))).status).toBe(403);
  expect(app.ctx.repos.projects.listMedia(project)).toHaveLength(2);
});

it("keeps the desktop session on the approval route even with legacy path requests", async () => {
  publishDesktopSession(app.ctx, 41001);
  const { token } = JSON.parse(readFileSync(join(root, "library", "desktop-session.json"), "utf8"));
  for (const route of ["/media/import", "/media/import-frame", "/attachments"]) {
    const url = `/projects/${project}${route}`;
    expect((await call(url, "POST", { path: file }, false, { Authorization: "Bearer " + token })).status).toBe(403);
    expect((await app.app.request(`/api${url}?token=${token}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file }) })).status).toBe(403);
  }
  expect((await call("/media/expand-paths", "POST", { paths: [file] }, false, { Authorization: "Bearer " + token })).status).toBe(403);
  expect((await call(`/projects/${project}/media/import`, "POST", { path: file })).status).toBe(201);
});

it("makes one private copy in headless mode even if the desktop already linked that file", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  const first = add(file);
  await respond(await requestId(), "folder");
  expect((await first).status).toBe(201);
  const [linked] = app.ctx.repos.projects.listMedia(project);
  expect(linked?.storage).toBe("linked");
  await app.ctx.close();

  app = createApp({ dataDir: join(root, "library"), env: {}, log() {}, headless: { importDir: root } });
  expect((await add(file)).status).toBe(201);
  expect((await add(file)).status).toBe(200);
  const media = app.ctx.repos.projects.listMedia(project);
  expect(media).toHaveLength(2);
  const copy = media.find(m => m.id !== linked!.id)!;
  expect(copy.storage).not.toBe("linked");
  expect(readFileSync(join(app.ctx.paths.media(project), copy.path))).toEqual(readFileSync(file));
});

it("never hands back a previous take's metadata for a changed file with the same path", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "link" });
  const first = add(file);
  await respond(await requestId(), "folder");
  const { media } = await (await first).json() as { media: { id: string } };
  while (app.ctx.pending.size) await Promise.allSettled([...app.ctx.pending]);
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.7", "-y", file]);
  const next = await (await add(file)).json() as { media: { id: string; duration: number } };
  expect(next.media.id).not.toBe(media.id);
  expect(next.media.duration).toBeCloseTo(0.7);
});

it("discards a copy if the source changes during the probe", async () => {
  app.ctx.repos.settings.update({ mediaStorage: "copy" });
  const probe = app.ctx.render.probeMedia.bind(app.ctx.render);
  vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    const result = await probe(...args);
    await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.9", "-y", file]);
    return result;
  });
  const first = add(file);
  await respond(await requestId(), "once");
  expect((await first).status).toBe(403);
  expect(app.ctx.repos.projects.listMedia(project)).toEqual([]);
});

it("lets a retry finish when the first caller disconnects during the same import", async () => {
  const probe = app.ctx.render.probeMedia.bind(app.ctx.render);
  let resume!: () => void;
  const held = new Promise<void>(r => { resume = r; });
  let probing!: () => void;
  const started = new Promise<void>(r => { probing = r; });
  vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    probing();
    await held;
    return probe(...args);
  });
  const controller = new AbortController();
  const first = add(file, project, {}, controller.signal);
  await respond(await requestId(), "folder");
  await started;
  const retry = add(file);
  controller.abort();
  resume();
  expect((await first).status).toBe(408);
  expect((await retry).status).toBe(201);
  expect(app.ctx.repos.projects.listMedia(project)).toHaveLength(1);
});

it("needs the editor’s permission to point a standalone client at a new source and forgets the old retry key", async () => {
  const original = add(file);
  await respond(await requestId(), "folder");
  const { media } = await (await original).json() as { media: { id: string } };
  while (app.ctx.pending.size) await Promise.allSettled([...app.ctx.pending]);
  publishDesktopSession(app.ctx, 41001);
  const { token } = JSON.parse(readFileSync(join(root, "library", "desktop-session.json"), "utf8"));
  const path = join(root, "Moved.wav");
  copyFileSync(file, path);
  const move = () => call(`/projects/${project}/media/${media.id}/relink`, "PUT", { path }, false, { Authorization: "Bearer " + token });
  const denied = move();
  const id = await requestId();
  expect((await access()).pending[0]).toMatchObject({ relink: "Take 1.wav", files: ["Moved.wav"] });
  await respond(id, "deny");
  expect((await denied).status).toBe(403);
  const allowed = move();
  await respond(await requestId(), "once");
  expect((await allowed).status).toBe(200);
  const retry = await (await add(file)).json() as { media: { id: string } };
  expect(retry.media.id).not.toBe(media.id);
});

it("sets aside reversibly and binds permanent removal to one editor approval", async () => {
  const { ctx } = app;
  publishDesktopSession(ctx, 41001);
  const { token } = JSON.parse(readFileSync(join(root, "library", "desktop-session.json"), "utf8"));
  ctx.paths.ensureProject(project);
  ctx.repos.projects.putMedia(project, { id: "take", kind: "audio", path: file, storage: "linked", name: "Take.wav",
    importId: crypto.randomUUID(), provenance: { by: "agent", createdAt: new Date().toISOString() } }, "ready");
  const cleanup = (action: string) => call(`/projects/${project}/media/take/cleanup`, "POST", { action }, false, { Authorization: "Bearer " + token });
  expect((await cleanup("set_aside")).status).toBe(200);
  expect(ctx.repos.projects.getMedia("take")).toBeNull();
  await call(`/projects/${project}/media/take/organize`, "POST", { action: "restore" });
  const denied = cleanup("remove");
  const id = await requestId();
  expect((await respond(id, "folder")).status).toBe(403);
  await respond(id, "deny");
  expect((await denied).status).toBe(403);
  expect(ctx.repos.projects.getMedia("take")).toBeTruthy();
  const allowed = cleanup("remove");
  await respond(await requestId(), "once");
  expect((await allowed).status).toBe(200);
  expect(ctx.repos.projects.getMedia("take")).toBeNull();
  expect(readFileSync(file).length).toBeGreaterThan(0);
});
