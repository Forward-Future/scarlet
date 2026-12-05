import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject, type MediaAsset } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { askedFrom } from "./devices/origin.js";
import { libraryMedia } from "./services/libraryMedia.js";

let workspace: ScarletApp;
let root: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "scarlet-library-media-test-"));
  workspace = createApp({ dataDir: root, log() {} });
  await Promise.all([...workspace.ctx.pending]);
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function addMedia(projectId: string, asset: Partial<MediaAsset> & Pick<MediaAsset, "id" | "name" | "kind" | "path">, bytes?: string) {
  workspace.ctx.paths.ensureProject(projectId);
  if (bytes !== undefined) writeFileSync(join(workspace.ctx.paths.media(projectId), asset.path), bytes);
  workspace.ctx.repos.projects.putMedia(projectId, asset as MediaAsset, "ready");
}

it("lists every project's own files with their size, and leaves out what Scarlet made", async () => {
  const ctx = workspace.ctx;
  const interview = ctx.repos.projects.insert(createProject("Interview")).id;
  const empty = ctx.repos.projects.insert(createProject("Empty")).id;
  addMedia(interview, { id: "med_a", name: "A-cam.mov", kind: "video", path: "med_a.mov", duration: 12 }, "12345");
  addMedia(interview, { id: "med_b", name: "Gone.wav", kind: "audio", path: "med_b.wav", duration: 3 });
  addMedia(interview, { id: "med_g", name: "Title", kind: "graphic", path: "med_g.png" }, "png");
  addMedia(interview, { id: "med_s", name: "Whoosh.wav", kind: "audio", path: "med_s.wav", provenance: { by: "scarlet" } }, "sfx");

  const response = await workspace.app.request("/api/storage/media", { headers: { Authorization: "Bearer " + accessToken(ctx) } });
  expect(response.status).toBe(200);
  const { projects } = await response.json();
  expect(projects.map((p: { id: string }) => p.id).sort()).toEqual([empty, interview].sort());
  const files = projects.find((p: { id: string }) => p.id === interview).files;
  expect(files.map((f: { name: string }) => f.name)).toEqual(["A-cam.mov", "Gone.wav"]);
  expect(files[0]).toMatchObject({ kind: "video", duration: 12, size: 5, storage: "library", file: realpathSync.native(join(ctx.paths.media(interview), "med_a.mov")) });
  expect(files[0].missing).toBeUndefined();
  expect(files[1]).toMatchObject({ missing: true });
  expect(files[1].size).toBeUndefined();
  expect(projects.find((p: { id: string }) => p.id === empty).files).toEqual([]);
});

it("keeps where a file is on this computer when another computer asks", async () => {
  const id = workspace.ctx.repos.projects.insert(createProject("Shared")).id;
  addMedia(id, { id: "med_a", name: "A-cam.mov", kind: "video", path: "med_a.mov", hash: "abc123" }, "1");
  writeFileSync(join(workspace.ctx.paths.media(id), "med_bad.mov"), "x");
  workspace.ctx.repos.projects.putMedia(id, { id: "med_bad", name: "Broken.mov", kind: "video", path: "med_bad.mov" }, "failed", "unreadable");
  const [project] = await askedFrom(true, () => libraryMedia(workspace.ctx));
  expect(project!.files[0]).toMatchObject({ name: "A-cam.mov", size: 1, hash: "abc123" });
  expect(project!.files[0]!.file).toBeUndefined();
  expect(project!.files[0]!.failed).toBeUndefined();
  expect(project!.files[1]).toMatchObject({ name: "Broken.mov", failed: true });
  expect(project!.files[1]!.file).toBeUndefined();
});
