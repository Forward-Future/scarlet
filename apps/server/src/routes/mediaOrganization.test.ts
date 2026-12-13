import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, editorToken } from "../auth.js";
import { storeVersion } from "../services/timeline.js";

let app: ScarletApp, root: string, project: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-media-folders-"));
  app = createApp({ dataDir: root, skillsSeedDir: join(root, "empty"), env: {}, log() {} });
  project = app.ctx.repos.projects.insert(createProject("Interview")).id;
  app.ctx.paths.ensureProject(project);
});
afterEach(async () => {
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});
function call(method: string, suffix: string, body?: unknown, token = editorToken(app.ctx)) {
  return app.app.request("/api/projects/" + project + suffix, { method, body: JSON.stringify(body),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } });
}
const folder = (action: "create" | "remove", name: string) => call("PATCH", "", { mediaFolder: { action, folder: name } });
const change = (id: string, action: string, extra?: object) => call("POST", "/media/" + id + "/organize", { action, ...extra });

it("keeps empty folders alongside imported media and references, and refuses removal until the folder is empty", async () => {
  const { projects } = app.ctx.repos;
  expect((await folder("create", "Studio/Audio")).status).toBe(200);
  expect((await folder("create", "../Files")).status).toBe(400);
  expect((await folder("create", "/Volumes/Files")).status).toBe(400);
  expect((await folder("create", "C:\\Files")).status).toBe(400);
  expect((await folder("remove", "Studio")).status).toBe(409);
  projects.update(project, { referenceFiles: [{ id: "att_1", name: "notes.md", size: 8, folder: "Studio/Audio" }] });
  expect((await folder("remove", "Studio/Audio")).status).toBe(409);
  projects.update(project, { referenceFiles: [] });
  const media = projects.putMedia(project, { id: "take", kind: "audio", path: "take.wav", name: "take.wav" }, "ready");
  expect((await change(media.id, "move", { folder: "Studio/Audio" })).status).toBe(200);
  // A stale background update cannot move the file back to the root.
  expect(projects.putMedia(project, media, "ready").folder).toBe("Studio/Audio");
  expect((await folder("remove", "Studio/Audio")).status).toBe(409);
  expect((await change(media.id, "move", { folder: null })).status).toBe(200);
  expect(projects.getMedia(media.id)?.folder).toBeUndefined();
  expect((await folder("remove", "Studio/Audio")).status).toBe(200);
  expect(projects.get(project)?.mediaFolders).toEqual([]);
});

it.each(["linked", "library"] as const)("sets aside and restores %s media without touching the original", async storage => {
  const { ctx } = app;
  const path = storage === "linked" ? join(root, "voice.wav") : join(ctx.paths.media(project), "voice.wav");
  writeFileSync(path, "original");
  ctx.repos.projects.putMedia(project, { id: "take", kind: "audio", name: "voice.wav", folder: "Audio", storage,
    path: storage === "linked" ? path : "voice.wav" }, "ready");
  const body = { name: "voice.wav", action: "remove" };
  expect((await call("POST", "/media/take/organize", body, accessToken(ctx))).status).toBe(403);
  expect((await change("take", "remove", { name: "renamed.wav" })).status).toBe(409);
  expect((await change("take", "remove", body)).status).toBe(200);
  expect(ctx.repos.projects.getMedia("take")).toBeNull();
  expect(ctx.repos.projects.listMedia(project)).toEqual([]);
  expect(readFileSync(path, "utf8")).toBe("original");
  expect(await (await call("GET", "/removed-media")).json()).toEqual({ files: [{ id: "take", name: "voice.wav" }] });
  expect((await change("take", "restore")).status).toBe(200);
  expect(ctx.repos.projects.getMedia("take")).toMatchObject({ name: "voice.wav", folder: "Audio" });
  expect(readFileSync(path, "utf8")).toBe("original");
});

it("keeps footage used by the timeline and refuses untrusted folder changes", async () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(project, { id: "used", kind: "video", name: "take.mov", path: "take.mov" }, "ready");
  storeVersion(ctx, project, timelineFromKeepRanges(project, "used", [{ start: 0, end: 4 }]), { parent: null });
  expect((await change("used", "remove", { name: "take.mov" })).status).toBe(409);
  expect((await call("PATCH", "", { mediaFolder: { action: "create", folder: "Hidden" } }, accessToken(ctx))).status).toBe(403);
  expect((await call("GET", "/removed-media", undefined, accessToken(ctx))).status).toBe(403);
  expect(ctx.repos.projects.getMedia("used")).toBeTruthy();
});
