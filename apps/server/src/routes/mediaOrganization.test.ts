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

const place = (id: string, timelineIn: number) => ({ op: "addClip", trackId: "v1",
  clip: { id: "clip_" + id, kind: "media", mediaId: id, timelineIn, sourceIn: 0, sourceOut: 4 } });
const save = (...ops: object[]) => call("POST", "/changes", { description: "Placed footage", ops, autoApprove: true, skipRender: true });

it("refuses an edit that places a removed file until it is restored", async () => {
  for (const id of ["talk", "extra"]) app.ctx.repos.projects.putMedia(project, { id, kind: "video", name: id + ".mov", path: id + ".mov", duration: 8 }, "ready");
  expect((await save(place("talk", 0))).status).toBe(201);
  expect((await change("extra", "remove", { name: "extra.mov" })).status).toBe(200);
  const { head } = app.ctx.repos.projects.header(project)!;
  const refused = await save(place("extra", 4));
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { code: "media_removed", message: "This file was removed. Restore it in Media to use it again." } });
  expect(app.ctx.repos.projects.header(project)!.head).toBe(head);
  // An id that was never a file here still reads as unknown.
  expect(await (await save(place("nowhere", 4))).json()).toMatchObject({ error: { code: "unknown_media" } });
  expect((await change("extra", "restore")).status).toBe(200);
  expect((await save(place("extra", 4))).status).toBe(201);
});

it("goes on editing a video that already plays a removed file", async () => {
  const { ctx } = app;
  for (const id of ["talk", "extra"]) ctx.repos.projects.putMedia(project, { id, kind: "video", name: id + ".mov", path: id + ".mov", duration: 8 }, "ready");
  expect((await save(place("talk", 0), place("extra", 4))).status).toBe(201);
  // As a save made before removed files were refused could leave it.
  ctx.db.prepare("UPDATE media SET removed_at = ? WHERE id = 'extra'").run(new Date().toISOString());
  expect((await save({ op: "updateClip", clipId: "clip_talk", patch: { volume: 0.5 } })).status).toBe(201);
  expect((await save({ op: "splitClip", clipId: "clip_extra", at: 6, newClipId: "rest" })).status).toBe(201);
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
