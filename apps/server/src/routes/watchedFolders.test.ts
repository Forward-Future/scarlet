import { appendFileSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TASK_HEADER, type WatchedFolder } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken, publishDesktopSession } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { watchedFolders } from "../services/watchedFolders.js";

// Model two NTFS files created in the same clock tick with adjacent 64-bit file IDs.
const fileIds = vi.hoisted(() => new Map<string, bigint>());
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, lstat: async (...args: Parameters<typeof fs.lstat>) => {
    const info = await fs.lstat(...args);
    const id = fileIds.get(String(args[0]));
    if (id !== undefined) Object.assign(info, typeof info.ino === "bigint"
      ? { ino: id, birthtimeNs: 1000000n, birthtimeMs: 1n }
      : { ino: Number(id), birthtimeMs: 1 });
    return info;
  } };
});

let app: ScarletApp, root: string, folder: string, project: string, fixture: string, desktop: string, clock: number;
const endpoint = (id = project) => `/projects/${id}/watched-folders`;
const open = () => {
  const dataDir = join(root, "library");
  app = createApp({ dataDir, skillsSeedDir: join(root, "empty"), env: {}, log() {} });
  publishDesktopSession(app.ctx, 41001);
  desktop = JSON.parse(readFileSync(join(dataDir, "desktop-session.json"), "utf8")).token;
};
beforeEach(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-watches-")));
  folder = join(root, "Audio drops");
  mkdirSync(folder);
  open();
  clock = Date.now();
  app.ctx.repos.settings.update({ transcription: { provider: "none" }, mediaStorage: "copy" });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  fixture = join(root, "fixture.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.3", "-y", fixture]);
});
afterEach(async () => {
  fileIds.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});
function call(path: string, method = "GET", body?: unknown, token = editorToken(app.ctx), headers = {}) {
  return app.app.request("/api" + path, { method, body: JSON.stringify(body),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", ...headers } });
}
async function add(id = project) {
  const reply = await call(endpoint(id), "POST", { folder });
  expect(reply.status, await reply.clone().text()).toBe(200);
  return ((await reply.json()) as { watch: WatchedFolder }).watch;
}
async function list(id = project, token = editorToken(app.ctx)) {
  const reply = await call(endpoint(id), "GET", undefined, token);
  expect(reply.status).toBe(200);
  return ((await reply.json()) as { folders: WatchedFolder[] }).folders;
}
const scan = (advance = 5_000) => watchedFolders(app.ctx).scan(clock += advance);
const media = (id = project) => app.ctx.repos.projects.listMedia(id);
const drop = (name: string) => copyFileSync(fixture, join(folder, name));
const stop = (id: string) => call(endpoint() + "/" + id, "DELETE");

it("only lets the local editor opt in or stop, and hides paths from standalone results without granting folder access", async () => {
  const watch = await add();
  expect(watch).toEqual({ id: expect.any(String), name: "Audio drops", folder, results: [] });
  expect((await add()).id).toBe(watch.id);
  expect(await list()).toEqual([watch]);
  expect(await list(project, desktop)).toEqual([{ id: watch.id, name: "Audio drops", results: [] }]);
  for (const [token, headers] of [[desktop, {}], [accessToken(app.ctx), {}],
    [editorToken(app.ctx), { "x-scarlet-peer": "1" }], [editorToken(app.ctx), { [TASK_HEADER]: "task" }]] as const) {
    expect((await call(endpoint(), "POST", { folder }, token, headers)).status).toBe(403);
    expect((await call(endpoint() + "/" + watch.id, "DELETE", undefined, token, headers)).status).toBe(403);
  }
  expect((await call(endpoint(), "GET", undefined, accessToken(app.ctx))).status).toBe(403);
  for (const headers of [{ "x-scarlet-peer": "1" }, { [TASK_HEADER]: "task" }]) {
    expect((await call(endpoint(), "GET", undefined, desktop, headers)).status).toBe(403);
  }
  const other = app.ctx.repos.projects.insert(createProject("Other")).id;
  expect(await list(other)).toEqual([]);
  expect((await call(endpoint(other) + "/" + watch.id, "DELETE")).status).toBe(404);
  expect(await (await call("/media-import-access")).json()).toEqual({ grants: [], pending: [] });
  expect((await stop(watch.id)).status).toBe(200);
  expect(await list()).toEqual([]);
});

it("ignores pre-existing, partial, hidden, nested and changing files until the new recording finishes copying", async () => {
  drop("existing.wav");
  const events: string[] = [];
  app.ctx.bus.on("ws", event => { if (event.type === "watched_folders.updated") events.push(event.projectId); });
  const watch = await add();
  drop("take.part.wav");
  drop("take.wav.partial");
  drop("take.tmp.wav");
  drop(".hidden.wav");
  drop("notes.txt");
  mkdirSync(join(folder, "subfolder"));
  copyFileSync(fixture, join(folder, "subfolder", "other.wav"));
  const source = join(folder, "new.WAV");
  writeFileSync(source, "starting");
  await scan();
  appendFileSync(source, "more data");
  await scan();
  copyFileSync(fixture, source);
  await scan();
  await scan(4_999);
  expect(media()).toHaveLength(0);
  await scan(1);
  expect(media().map(m => m.name)).toEqual(["new.WAV"]);
  const id = media()[0]!.id;
  expect((await list(project, desktop))[0]?.results).toEqual([{ name: "new.WAV", at: expect.any(Number), mediaId: id }]);
  expect(events).toEqual([project, project]);
  await vi.waitFor(() => expect(app.ctx.db.prepare("SELECT 1 FROM activity WHERE project_id = ? AND type = 'media.added'").get(project)).toBeTruthy());
  await stop(watch.id);
  drop("after.wav");
  await scan();
  await scan();
  expect(media().map(m => m.id)).toEqual([id]);
});

it("recovers arrivals while closed, deduplicates approved imports per project, and never resurrects removed media", async () => {
  const other = app.ctx.repos.projects.insert(createProject("Other")).id;
  await add();
  await add(other);
  drop("shared.wav");
  const path = join(folder, "shared.wav");
  const first = call(`/projects/${project}/media/import-local`, "POST", { path }, desktop);
  const prompt = await vi.waitFor(async () => {
    const body = await (await call("/media-import-access")).json() as { pending: { id: string }[] };
    expect(body.pending).toHaveLength(1);
    return body.pending[0]!;
  });
  await call("/media-import-access/requests/" + prompt.id, "POST", { decision: "once" });
  const id = (await (await first).json() as { media: { id: string } }).media.id;
  await app.ctx.close();
  drop("offline.wav");
  open();
  await scan();
  await scan();
  expect(media()).toHaveLength(2);
  expect(media(other)).toHaveLength(2);
  expect((await list())[0]?.results.find(r => r.name === "shared.wav")?.mediaId).toBe(id);
  expect(media(other).some(m => m.id === id)).toBe(false);
  await vi.waitFor(() => expect(media().every(m => m.status === "ready")).toBe(true));
  app.ctx.repos.projects.removeMedia(id);
  await app.ctx.close();
  open();
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["offline.wav"]);
  expect((await list())[0]?.results).toHaveLength(2);
});

it.each(["current", "older"])("imports the original watched recording after Locate in a %s build points its item at another take", async build => {
  await add();
  drop("first.wav");
  await scan();
  await scan();
  // Both imports return before the background job fingerprints the audio.
  await Promise.all(app.ctx.pending);
  const first = media()[0]!;
  expect(first).toMatchObject({ status: "ready", hash: expect.any(String) });
  const other = join(root, "other.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=f=880:d=0.3", "-y", other]);
  const moved = await call(`/projects/${project}/media/${first.id}/relink`, "PUT", { path: other });
  expect(moved.status, await moved.clone().text()).toBe(200);
  expect(media()[0]!.hash).not.toEqual(first.hash);
  expect(media()[0]!.importId).not.toBe(first.importId);
  if (build === "older") app.ctx.repos.projects.putMedia(project, { ...media()[0]!, importId: first.importId }, "ready");
  const original = () => call(`/projects/${project}/media/import-local`, "POST", { path: join(folder, "first.wav") }, desktop);
  const importing = original();
  const prompt = await vi.waitFor(async () => {
    const body = await (await call("/media-import-access")).json() as { pending: { id: string }[] };
    expect(body.pending).toHaveLength(1);
    return body.pending[0]!;
  });
  await call("/media-import-access/requests/" + prompt.id, "POST", { decision: "folder" });
  const result = await importing;
  expect(result.status).toBe(201);
  const added = (await result.json()).media;
  expect(added.id).not.toBe(first.id);
  await Promise.all(app.ctx.pending);
  expect(app.ctx.repos.projects.getMedia(added.id)).toMatchObject({ status: "ready", hash: first.hash });
  expect((await (await original()).json()).media.id).toBe(added.id);
  expect(media()).toHaveLength(2);
});

it.skipIf(process.platform === "win32")("refuses redirected folders and ignores links, including a swap after the first observation", async () => {
  const alias = join(root, "alias");
  symlinkSync(folder, alias, "dir");
  for (const path of [alias, app.ctx.paths.root, "/", folder + "/../Audio drops"]) {
    expect((await call(endpoint(), "POST", { folder: path })).ok).toBe(false);
  }
  await add();
  symlinkSync(fixture, join(folder, "link.wav"));
  linkSync(fixture, join(folder, "hard.wav"));
  drop("swap.wav");
  await scan();
  rmSync(join(folder, "swap.wav"));
  symlinkSync(fixture, join(folder, "swap.wav"));
  await scan();
  await scan();
  expect(media()).toEqual([]);
  expect((await list())[0]?.results).toEqual([]);
});

it("pauses for an offline or replaced folder, media pause and Trash, then resumes the original folder", async () => {
  await add();
  const moved = join(root, "original");
  renameSync(folder, moved);
  await scan();
  expect((await list())[0]?.error).toMatch(/drive/);
  mkdirSync(folder);
  drop("wrong.wav");
  await scan(30_000);
  expect((await list())[0]?.error).toMatch(/changed/);
  rmSync(folder, { recursive: true });
  renameSync(moved, folder);
  drop("right.wav");
  app.ctx.repos.projects.update(project, { mediaPaused: true });
  await scan(30_000);
  await scan();
  app.ctx.repos.projects.update(project, { mediaPaused: false });
  app.ctx.repos.projects.softDelete(project);
  await scan();
  await scan();
  expect(media()).toEqual([]);
  app.ctx.repos.projects.restore(project);
  await scan();
  await scan();
  expect((await list())[0]?.error).toBeUndefined();
  expect(media().map(m => m.name)).toEqual(["right.wav"]);
});

it("cancels an in-flight import when the editor removes its watch", async () => {
  const watch = await add();
  drop("revoked.wav");
  await scan();
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (_path, signal) => {
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("aborted");
  });
  const importing = scan();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  await stop(watch.id);
  await importing;
  expect(media()).toEqual([]);
  expect(await list()).toEqual([]);
});

it("distinguishes a new arrival from an existing file even when their 64-bit IDs round to the same number", async () => {
  fileIds.set(join(folder, "before.wav"), 2n ** 54n);
  fileIds.set(join(folder, "after.wav"), 2n ** 54n + 1n);
  drop("before.wav");
  await add();
  drop("after.wav");
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["after.wav"]);
  await app.ctx.close();
  open();
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["after.wav"]);
});

it("records safe, bounded failures once per version and rechecks a file changed during the probe", async () => {
  const watch = await add();
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementation(async () => { throw new Error(root + "/private decoder detail"); });
  for (let i = 0; i < 52; i++) writeFileSync(join(folder, `bad-${i}.wav`), "broken");
  await scan();
  for (let i = 0; i < 14; i++) await scan();
  const results = (await list(project, desktop))[0]!.results;
  expect(results).toHaveLength(50);
  expect(results.every(r => r.error && !r.mediaId)).toBe(true);
  expect(JSON.stringify(results)).not.toContain(root);
  expect(app.ctx.db.prepare("SELECT COUNT(*) AS n FROM watched_files WHERE watch_id = ?").get(watch.id)).toEqual({ n: 52 });
  await scan(65_000);
  await scan();
  expect(probe).toHaveBeenCalledTimes(52);
  probe.mockRestore();
  drop("changing.wav");
  const original = app.ctx.render.probeMedia;
  vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    appendFileSync(join(folder, "changing.wav"), "changed");
    return result;
  });
  await scan();
  await scan();
  expect(media()).toEqual([]);
  expect((await list())[0]?.results.some(r => r.name === "changing.wav")).toBe(false);
});

it("reports a later preparation failure without exposing decoder details", async () => {
  await add();
  drop("recording.wav");
  await scan();
  await scan();
  const source = media()[0]!;
  expect((await list(project, desktop))[0]?.results[0]?.mediaId).toBe(source.id);
  app.ctx.bus.publish({ type: "media.updated", projectId: project,
    media: { ...source, status: "failed", error: root + "/private decoder detail" } });
  const result = (await list(project, desktop))[0]?.results[0];
  expect(result?.error).toMatch(/import/);
  expect(result?.mediaId).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain(root);
});

it("retries only a changed file after a late failure, even across a restart", async () => {
  await add();
  drop("later.wav");
  await scan();
  await scan();
  await vi.waitFor(() => expect(media()[0]?.status).toBe("ready"));
  const first = media()[0]!;
  await app.ctx.close();
  open();
  const failed = app.ctx.repos.projects.putMedia(project, first, "failed");
  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: failed });
  expect((await list())[0]?.results[0]?.error).toMatch(/import/);
  await scan(65_000);
  await scan();
  expect((await list())[0]?.results).toHaveLength(1);
  const path = join(folder, "later.wav");
  const before = statSync(path, { bigint: true });
  const corrected = join(root, "corrected.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=f=990:d=0.6", "-y", corrected]);
  writeFileSync(path, readFileSync(corrected));
  expect(statSync(path, { bigint: true }).ino).toBe(before.ino);
  await scan(65_000);
  expect(media()).toHaveLength(1);
  await scan();
  await vi.waitFor(() => expect(media().find(m => m.id !== first.id)).toMatchObject({ status: "ready", duration: 0.6 }));
  await scan(65_000);
  await scan();
  expect((await list())[0]?.results).toHaveLength(2);
  expect(media()).toHaveLength(2);
});

it("shuts down during a probe and retries the unfinished arrival on restart", async () => {
  await add();
  drop("interrupted.wav");
  await scan();
  const probe = vi.spyOn(app.ctx.render, "probeMedia").mockImplementationOnce(async (_path, signal) => {
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    throw new Error("aborted");
  });
  const importing = scan();
  await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
  await app.ctx.close();
  await importing;
  probe.mockRestore();
  open();
  expect((await list())[0]?.results).toEqual([]);
  await scan();
  await scan();
  expect(media().map(m => m.name)).toEqual(["interrupted.wav"]);
});

it("preserves nested paths on opt-in, including new files inside an unchanged parent, without following links", async () => {
  const nested = join(folder, "Day one", "Audio");
  mkdirSync(nested, { recursive: true });
  copyFileSync(fixture, join(nested, "old.wav"));
  const reply = await call(endpoint(), "POST", { folder, recursive: true, mediaFolder: "Incoming" });
  expect(reply.status).toBe(200);
  expect(await list()).toMatchObject([{ recursive: true, mediaFolder: "Incoming" }]);
  await scan();
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere);
  copyFileSync(fixture, join(elsewhere, "outside.wav"));
  symlinkSync(elsewhere, join(nested, "link"), "junction");
  copyFileSync(fixture, join(nested, "new.wav"));
  await scan();
  await scan();
  expect(media().map(({ name, folder }) => ({ name, folder }))).toEqual([{ name: "new.wav", folder: "Incoming/Day one/Audio" }]);
  expect((await list())[0]?.results[0]?.name).toBe("new.wav");
  expect((await call(endpoint(), "POST", { folder, mediaFolder: "../bad" })).status).toBe(400);
});
