import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seekableGraphicsSupported } from "@scarlet/render";
import type { Task } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { pcmWavHeader } from "../transcribe/wordAlign.js";
import * as diskSpace from "./diskSpace.js";
import { editorFirst } from "./editorFirst.js";
import { projectRows } from "../devices/projectSnapshot.js";
import { pictureReader, type VideoMedia } from "./pictureReading.js";
import { notePlayed } from "./playedFiles.js";
import { fullProxyVariants, previewIdentity } from "./previewPictures.js";
import { recordingWav } from "./recordingAudio.js";
import { removeTrashed } from "./trash.js";
import { claimProjectCache, clearClaimedCache, missingSource, projectBusy, pruneCaches, segmentFiles, storageProjects, trimAfterEdit, trimForLowDisk, trimSupersededFullPreviews } from "./storage.js";

let workspace: ScarletApp;
let root: string;
let id: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-storage-claim-test-"));
  workspace = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log() {} });
  id = workspace.ctx.repos.projects.insert(createProject("Storage claim")).id;
  workspace.ctx.paths.ensureProject(id);
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("counts packed graphics without restoring them and clears only unreferenced drafts", async () => {
  const { ctx } = workspace;
  const media = ctx.paths.media(id);
  for (const key of ["draft", "used", "both"]) {
    ctx.repos.projects.putMedia(id, {
      id: "med_" + key, name: key, kind: "graphic", path: `med_${key}.mov`, hash: "a".repeat(64),
      provenance: { by: "agent" }, graphic: { source: `graphics/gfx_${key}/index.html` },
    }, "ready");
    writeFileSync(join(media, `med_${key}.mov.zst`), "packed");
  }
  writeFileSync(join(media, "med_both.mov"), "restored");
  ctx.db.prepare("INSERT INTO timeline_versions (version,project_id,json,created_at) VALUES (?,?,?,?)")
    .run("v_old", id, JSON.stringify({ tracks: [{ clips: [{ mediaId: "med_used" }] }] }), "now");
  writeFileSync(join(ctx.paths.renders(id), "rnd_old.mp4"), "preview");
  const [listed] = await storageProjects(ctx);
  expect(listed?.missingSource).toBe(!seekableGraphicsSupported());
  expect(listed?.unusedGraphics).toEqual([{ mediaId: "med_draft", mediaFile: "med_draft.mov.zst" }]);
  ctx.repos.projects.putMedia(id, { id: "med_other", name: "Other", kind: "video", path: "med_draft.mov.zst" }, "ready");
  expect((await storageProjects(ctx))[0]?.unusedGraphics).toEqual([]);
  ctx.repos.projects.removeMedia("med_other");
  const paths = ctx.db.transaction(() => claimProjectCache(ctx, id, ["unusedGraphics"]), "immediate")();
  expect(await clearClaimedCache(ctx, id, paths)).toEqual({ removed: 1, bytes: 6 });
  expect(ctx.repos.projects.getMedia("med_draft")).toBeNull();
  expect(readdirSync(media).sort()).toEqual(["med_both.mov", "med_both.mov.zst", "med_used.mov.zst"]);

  writeFileSync(join(media, "med_used.mov.zst"), "");
  expect(await missingSource(ctx, id)).toBe(true);
  writeFileSync(join(media, "med_used.mov.zst"), "packed");
  ctx.repos.projects.putMedia(id, { id: "med_camera", name: "Camera", kind: "video", path: "med_camera.mov" }, "ready");
  writeFileSync(join(media, "med_camera.mov.zst"), "unrelated");
  expect(await missingSource(ctx, id)).toBe(true);
});

it("keeps storage results in name order across batches of active and trashed projects", async () => {
  const { ctx } = workspace;
  const expected = [];
  for (let i = 10; i >= 0; i--) {
    const name = (i % 2 ? "episode " : "Episode ") + String(i).padStart(2, "0");
    const project = ctx.repos.projects.insert(createProject(name));
    ctx.paths.ensureProject(project.id);
    const render = "rnd_" + i + ".mp4";
    writeFileSync(join(ctx.paths.renders(project.id), render), "preview");
    ctx.repos.projects.putMedia(project.id, { id: "camera" + i, name: "Camera", path: "camera.mp4", kind: "video" }, "ready");
    const trashed = i % 3 === 1;
    if (trashed) ctx.repos.projects.softDelete(project.id);
    expected.unshift({ name, renders: trashed ? [] : [render], missingSource: !trashed });
  }
  const listed = await storageProjects(ctx);
  expect(listed.map(({ name, renders, missingSource }) => ({ name, renders, missingSource })))
    .toEqual([...expected, { name: "Storage claim", renders: [], missingSource: false }]);
});

it("keeps a cached render made after the clear was decided, and deletes only the ones it claimed", async () => {
  const dir = workspace.ctx.paths.segments(id);
  const segment = "b".repeat(64) + ".mp4";
  writeFileSync(join(dir, segment), "old");
  const files = segmentFiles(workspace.ctx, id);
  // Claimed under another name at once, so a render starting now doesn't find it and reuse it.
  expect(existsSync(join(dir, segment))).toBe(false);
  // A render between the claim and the delete makes its segment again under the same name.
  writeFileSync(join(dir, segment), "new");
  await clearClaimedCache(workspace.ctx, id, files);
  expect(readFileSync(join(dir, segment), "utf8")).toBe("new");
  expect(readdirSync(dir)).toEqual([segment]);
});

it("deletes a claimed render an earlier clear left behind", async () => {
  const dir = workspace.ctx.paths.segments(id);
  writeFileSync(join(dir, ".clearing-" + "c".repeat(64) + ".mp4"), "left");
  writeFileSync(join(dir, "export.mp4"), "not a cached render");
  await clearClaimedCache(workspace.ctx, id, segmentFiles(workspace.ctx, id));
  expect(readdirSync(dir)).toEqual(["export.mp4"]);
});

it("clears the other files when a claimed file's directory is no longer accessible", async () => {
  const { ctx } = workspace;
  const dir = ctx.paths.segments(id);
  const changed = join(dir, "changed");
  const other = join(dir, ".clearing-other");
  writeFileSync(changed, "now a file");
  writeFileSync(other, "cache");
  const result = await clearClaimedCache(ctx, id, [join(changed, "file"), other]);
  expect(result).toEqual({ removed: 1, bytes: 5 });
  expect(existsSync(other)).toBe(false);
  expect(readFileSync(changed, "utf8")).toBe("now a file");
});

it("counts and clears the playback copy kept beside a section with the section", async () => {
  const dir = workspace.ctx.paths.segments(id);
  const segment = "d".repeat(64) + ".mp4";
  writeFileSync(join(dir, segment), "section");
  writeFileSync(join(dir, segment + ".flac-192000.mp4"), "playback copy");
  // A copy still being written is the leftover sweep's, not the clear's.
  writeFileSync(join(dir, segment + ".flac-192000.mp4.0b5c3c1e-1111-4222-8333-444455556666.part.mp4"), "half");
  const listed = (await storageProjects(workspace.ctx)).find(project => project.id === id)!;
  expect(listed.segments.sort()).toEqual([segment, segment + ".flac-192000.mp4"]);
  await clearClaimedCache(workspace.ctx, id, segmentFiles(workspace.ctx, id));
  expect(readdirSync(dir)).toEqual([segment + ".flac-192000.mp4.0b5c3c1e-1111-4222-8333-444455556666.part.mp4"]);
});

it("counts and clears a section's own sound, the copy made with it, an encoded part of a soundtrack, and the loudness measured for the whole video", async () => {
  const dir = workspace.ctx.paths.segments(id);
  const section = "f".repeat(64);
  const names = [`${section}.mp4`, `section-${section}.m4a`, `${section}.mp4.flac-96000.section-${section}.mp4`,
    `${section}.mp4.flac-48000-144000.section-${section}.mp4`, `loudness-${section}.json`, `part-${section}.m4a`];
  for (const name of names) writeFileSync(join(dir, name), "cached");
  const listed = (await storageProjects(workspace.ctx)).find(project => project.id === id)!;
  expect(listed.segments.sort()).toEqual([...names].sort());
  await clearClaimedCache(workspace.ctx, id, segmentFiles(workspace.ctx, id));
  expect(readdirSync(dir)).toEqual([]);
});

it("auto-prunes stale previews, old exports, and old unused graphics while keeping the current head preview and active exports", async () => {
  const ctx = workspace.ctx;
  const nowMs = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  ctx.db.prepare("UPDATE projects SET head = 'v2' WHERE id = ?").run(id);

  // Latest head full preview (even if >3d old) stays warm.
  const headFile = join(ctx.paths.renders(id), "rnd_head.mp4");
  writeFileSync(headFile, "head-preview");
  utimesSync(headFile, new Date(nowMs - 10 * DAY), new Date(nowMs - 10 * DAY));
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_head", id, "k_head", "v2", "full", "done", JSON.stringify({ id: "rnd_head", quality: "preview", path: "rnd_head.mp4" }), new Date(nowMs - 10 * DAY).toISOString());

  // Older preview (5d old) is pruned.
  const oldPreview = join(ctx.paths.renders(id), "rnd_oldprev.mp4");
  writeFileSync(oldPreview, "old-preview");
  utimesSync(oldPreview, new Date(nowMs - 5 * DAY), new Date(nowMs - 5 * DAY));
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_oldprev", id, "k_oldprev", "v1", "full", "done", JSON.stringify({ id: "rnd_oldprev", quality: "preview", path: "rnd_oldprev.mp4" }), new Date(nowMs - 5 * DAY).toISOString());

  // Recent preview (1d old) stays.
  const freshPreview = join(ctx.paths.renders(id), "rnd_fresh.mp4");
  writeFileSync(freshPreview, "fresh");
  utimesSync(freshPreview, new Date(nowMs - 1 * DAY), new Date(nowMs - 1 * DAY));

  // Pending export with owner stays even if >7d old.
  const ownedExport = join(ctx.paths.renders(id), "rnd_owned.mp4");
  writeFileSync(ownedExport, "owned-export");
  utimesSync(ownedExport, new Date(nowMs - 10 * DAY), new Date(nowMs - 10 * DAY));
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_owned", id, "k_owned", "v2", "export", "done", JSON.stringify({ id: "rnd_owned", quality: "delivery", path: "rnd_owned.mp4", export: { owner: "w1", ticket: "t1" } }), new Date(nowMs - 10 * DAY).toISOString());

  // Superseded saved export (2d old) is pruned, while newest saved export (2d old) stays until 7d.
  const newerExport = join(ctx.paths.renders(id), "rnd_expnew.mp4");
  const olderExport = join(ctx.paths.renders(id), "rnd_expold.mp4");
  writeFileSync(newerExport, "new-export");
  writeFileSync(olderExport, "old-export");
  utimesSync(newerExport, new Date(nowMs - 2 * DAY), new Date(nowMs - 2 * DAY));
  utimesSync(olderExport, new Date(nowMs - 2 * DAY), new Date(nowMs - 2 * DAY));
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_expnew", id, "k_en", "v2", "export", "done", JSON.stringify({ id: "rnd_expnew", quality: "delivery", path: "rnd_expnew.mp4" }), new Date(nowMs - 2 * DAY).toISOString());
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_expold", id, "k_eo", "v1", "export", "done", JSON.stringify({ id: "rnd_expold", quality: "delivery", path: "rnd_expold.mp4" }), new Date(nowMs - 3 * DAY).toISOString());

  // Unreferenced graphic draft > 1h old is pruned; one created 10m ago stays.
  writeFileSync(join(ctx.paths.media(id), "med_old_gfx.mov"), "old-draft");
  mkdirSync(join(ctx.paths.graphics(id), "gfx_old1"), { recursive: true });
  writeFileSync(join(ctx.paths.graphics(id), "gfx_old1", "index.html"), "<html></html>");
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("med_old_gfx", id, "ready", JSON.stringify({ id: "med_old_gfx", kind: "graphic", name: "Old.mov", path: "med_old_gfx.mov", graphic: { source: "graphics/gfx_old1/index.html" } }), new Date(nowMs - 2 * 3600_000).toISOString());

  writeFileSync(join(ctx.paths.media(id), "med_new_gfx.mov"), "new-draft");
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("med_new_gfx", id, "ready", JSON.stringify({ id: "med_new_gfx", kind: "graphic", name: "New.mov", path: "med_new_gfx.mov", graphic: { source: "graphics/gfx_new1/index.html" } }), new Date(nowMs - 10 * 60_000).toISOString());

  const res = await pruneCaches(ctx, { nowMs, freeBytes: 50 * 1024 ** 3 });
  expect(res.removed).toBeGreaterThanOrEqual(4);
  expect(existsSync(headFile)).toBe(true);
  expect(existsSync(freshPreview)).toBe(true);
  expect(existsSync(ownedExport)).toBe(true);
  expect(existsSync(newerExport)).toBe(true);
  expect(existsSync(oldPreview)).toBe(false);
  expect(existsSync(olderExport)).toBe(false);
  expect(existsSync(join(ctx.paths.media(id), "med_old_gfx.mov"))).toBe(false);
  expect(existsSync(join(ctx.paths.graphics(id), "gfx_old1"))).toBe(false);
  expect(existsSync(join(ctx.paths.media(id), "med_new_gfx.mov"))).toBe(true);
});

it("keeps a graphic for as long as the request it was drawn for goes on, also as another run after a restart", async () => {
  const { ctx } = workspace;
  const at = new Date(Date.now() - 2 * 3600_000).toISOString();
  const run = (task: Partial<Task>) => ctx.repos.tasks.put({ projectId: id, kind: "edit", agent: "codex", instruction: "Add a title", createdAt: at,
    createdBy: { type: "human", name: "Editor" }, context: {}, hostId: null, changeIds: [], question: null, summary: null, ...task } as Task);
  const drawn = (key: string, taskId: string) => {
    writeFileSync(join(ctx.paths.media(id), key + ".mov"), "title");
    ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)").run(key, id, "ready", JSON.stringify({ id: key, kind: "graphic",
      name: key, path: key + ".mov", provenance: { by: "agent", taskId }, graphic: { source: "graphics/gfx_1/index.html" } }), at);
  };
  // Scarlet was closed twice. The run that carries on names the first one, and asked the editor a question.
  run({ id: "tsk_first", state: "failed", interrupted: true, retryTaskId: "tsk_second" });
  run({ id: "tsk_second", state: "failed", interrupted: true, resumeRootId: "tsk_first", retryTaskId: "tsk_third" });
  const asking = run({ id: "tsk_third", state: "waiting_for_user", resumeRootId: "tsk_first", question: "Which title?" });
  run({ id: "tsk_other", state: "failed" });
  drawn("med_first", "tsk_first");
  drawn("med_second", "tsk_second");
  drawn("med_other", "tsk_other");
  // Another model drew one for it, and is done.
  run({ id: "tsk_helper", kind: "hand_off", state: "done", context: { checksTaskId: "tsk_second" } });
  drawn("med_helper", "tsk_helper");
  await pruneCaches(ctx);
  expect(readdirSync(ctx.paths.media(id)).sort()).toEqual(["med_first.mov", "med_helper.mov", "med_second.mov"]);
  run({ ...asking, state: "done" });
  await pruneCaches(ctx);
  expect(readdirSync(ctx.paths.media(id))).toEqual([]);
});

it("leaves a project on its way to another computer the graphics it doesn't use, which the move has listed", async () => {
  const { ctx } = workspace;
  writeFileSync(join(ctx.paths.media(id), "med_draft.mov"), "title");
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)").run("med_draft", id, "ready", JSON.stringify({ id: "med_draft",
    kind: "graphic", name: "Draft", path: "med_draft.mov", graphic: { source: "graphics/gfx_1/index.html" } }), new Date(Date.now() - 2 * 3600_000).toISOString());
  ctx.db.exec("CREATE TABLE IF NOT EXISTS linked_outgoing (id TEXT PRIMARY KEY, project TEXT NOT NULL, peer TEXT NOT NULL, state TEXT NOT NULL)");
  ctx.db.prepare("INSERT INTO linked_outgoing (id, project, peer, state) VALUES ('move', ?, 'laptop', 'copying')").run(id);
  await pruneCaches(ctx);
  await pruneCaches(ctx, { freeBytes: 1, minFreeBytes: 2 });
  expect(readdirSync(ctx.paths.media(id))).toEqual(["med_draft.mov"]);
  ctx.db.prepare("DELETE FROM linked_outgoing").run();
  await pruneCaches(ctx);
  expect(readdirSync(ctx.paths.media(id))).toEqual([]);
});

it("doesn't wait for the file of a clip the editor removed, only for those the project still has", async () => {
  const { ctx } = workspace;
  const preview = join(ctx.paths.renders(id), "rnd_previous.mp4");
  writeFileSync(preview, "preview");
  utimesSync(preview, new Date(0), new Date(0));
  ctx.repos.projects.putMedia(id, { id: "med_take", name: "Wrong take", kind: "video", storage: "linked", path: join(root, "take.mov") }, "ready");
  const clear = async () => (await workspace.app.request("/api/storage/cleanup", { method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}` },
    body: JSON.stringify({ kind: "cache", projects: [{ id, deletedAt: null }], scopes: ["segments"] }) })).status;
  expect(await clear()).toBe(409);
  await pruneCaches(ctx);
  expect(existsSync(preview)).toBe(true);
  ctx.db.prepare("UPDATE media SET removed_at = 'now' WHERE id = 'med_take'").run();
  expect(await clear()).toBe(200);
  await pruneCaches(ctx);
  expect(existsSync(preview)).toBe(false);
});

it("keeps old previews while the originals are offline and can prune them once the drive is back", async () => {
  const { ctx } = workspace;
  const source = join(root, "external-camera.mov");
  ctx.repos.projects.putMedia(id, { id: "camera", name: "Camera", kind: "video", storage: "linked", path: source }, "ready");
  const preview = join(ctx.paths.renders(id), "rnd_previous.mp4");
  writeFileSync(preview, "only available preview");
  utimesSync(preview, new Date(0), new Date(0));

  await pruneCaches(ctx);
  expect(existsSync(preview)).toBe(true);
  await pruneCaches(ctx, { freeBytes: 0, activeProjectId: id });
  expect(existsSync(preview)).toBe(true);

  writeFileSync(source, "original footage");
  await pruneCaches(ctx);
  expect(existsSync(preview)).toBe(false);
});

it("can retry a failed scheduled cleanup without leaving a second rejected promise", async () => {
  const { ctx } = workspace;
  const failure = vi.spyOn(ctx.db, "prepare").mockImplementation(() => { throw new Error("database is busy"); });
  try {
    await expect(pruneCaches(ctx)).rejects.toThrow("database is busy");
  } finally { failure.mockRestore(); }
  await expect(pruneCaches(ctx)).resolves.toMatchObject({ removed: 0 });
});

it("can free space for a queued export without touching its output or a running encoder's cache", async () => {
  const { ctx } = workspace;
  const part = join(ctx.paths.segments(id), "c".repeat(64) + ".mp4");
  const output = join(ctx.paths.renders(id), "rnd_held.mp4");
  writeFileSync(part, Buffer.alloc(8192));
  writeFileSync(output, "owned");
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run("rnd_held", id, "key", "v1", "export", "running",
    JSON.stringify({ export: { owner: "saving" } }), new Date().toISOString());
  const opts = { activeProjectId: id, freeBytes: 0, minFreeBytes: 4096, reason: "low_disk" as const };
  expect((await pruneCaches(ctx, opts)).removed).toBe(0);
  expect(existsSync(part)).toBe(true);
  ctx.db.prepare("UPDATE renders SET state='queued' WHERE id='rnd_held'").run();
  expect(projectBusy(ctx, id)).toBe(true); // Routine cleanup and project deletion stay guarded.
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 1, reclaimedBytes: 8192 });
  expect(existsSync(part)).toBe(false);
  expect(readFileSync(output, "utf8")).toBe("owned");
});

it("evicts least-recently-used idle project caches when disk space is critically low", async () => {
  const ctx = workspace.ctx;
  const oldProj = ctx.repos.projects.insert(createProject("Old idle project")).id;
  ctx.paths.ensureProject(oldProj);
  ctx.db.prepare("UPDATE projects SET updated_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(oldProj);
  const oldSeg = join(ctx.paths.segments(oldProj), "a".repeat(64) + ".mp4");
  const oldProxy = join(ctx.paths.proxies(oldProj), "med_old1.mp4");
  const activeProxy = join(ctx.paths.proxies(id), "med_active1.mp4");
  writeFileSync(oldSeg, Buffer.alloc(1024, 1));
  writeFileSync(oldProxy, Buffer.alloc(2048, 2));
  writeFileSync(activeProxy, Buffer.alloc(2048, 3));

  // Low disk: 100 bytes free, target 2000 bytes free. Old idle project segments + proxies should be evicted, active proxy preserved.
  const res = await pruneCaches(ctx, { activeProjectId: id, freeBytes: 100, minFreeBytes: 2000, reason: "low_disk" });
  expect(res.reclaimedBytes).toBeGreaterThanOrEqual(3072);
  expect(existsSync(oldSeg)).toBe(false);
  expect(existsSync(oldProxy)).toBe(false);
  expect(existsSync(activeProxy)).toBe(true);
});

const HOUR = 3600_000;

function agedFile(dir: string, name: string, hours: number, bytes = 10) {
  const path = join(dir, name);
  writeFileSync(path, Buffer.alloc(bytes, 1));
  const used = new Date(Date.now() - hours * HOUR);
  utimesSync(path, used, used);
  return path;
}

it("trims old playback files toward 80% only after the whole library exceeds its budget", async () => {
  const { ctx } = workspace;
  const oldId = ctx.repos.projects.insert(createProject("Previous project")).id;
  ctx.paths.ensureProject(oldId);
  ctx.db.prepare("UPDATE projects SET updated_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(oldId);
  const old = agedFile(ctx.paths.segments(oldId), "c".repeat(64) + ".mp4", 3);
  const older = agedFile(ctx.paths.segments(oldId), "d".repeat(64) + ".mp4", 6, 11);
  const latest = agedFile(ctx.paths.segments(oldId), "a".repeat(64) + ".mp4", 2, 19);
  const reusable = agedFile(ctx.paths.proxies(oldId), "med_old.mp4", 48, 20);
  const other = agedFile(ctx.paths.segments(id), "b".repeat(64) + ".mp4", 20, 40);
  const opts = { freeBytes: 100 * 1024 ** 3, playbackBudgetBytes: 100 };
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 0, reclaimedBytes: 0 });
  const extra = agedFile(ctx.paths.segments(id), "f".repeat(64) + ".mp4", 0, 1);
  // A byte over budget: the least recently edited project gives up its oldest sections first.
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 2, reclaimedBytes: 21 });
  for (const file of [old, older]) expect(existsSync(file)).toBe(false);
  for (const file of [latest, reusable, other, extra]) expect(existsSync(file)).toBe(true);
});

it("gives back what a low drive is short of, the longest unused first, however far under its budget the library is", async () => {
  const { ctx } = workspace;
  const oldId = ctx.repos.projects.insert(createProject("Previous project")).id;
  ctx.paths.ensureProject(oldId);
  ctx.db.prepare("UPDATE projects SET updated_at = '2025-01-01T00:00:00.000Z' WHERE id = ?").run(oldId);
  const old = agedFile(ctx.paths.segments(oldId), "c".repeat(64) + ".mp4", 6, 20);
  const kept = [agedFile(ctx.paths.segments(oldId), "d".repeat(64) + ".mp4", 3, 20), agedFile(ctx.paths.segments(id), "b".repeat(64) + ".mp4", 20, 20)];
  const recent = agedFile(ctx.paths.segments(id), "a".repeat(64) + ".mp4", 0.5, 20);
  const enough = 10 * 1024 ** 3;
  expect(await pruneCaches(ctx, { freeBytes: enough })).toEqual({ removed: 0, reclaimedBytes: 0 });
  expect(await pruneCaches(ctx, { freeBytes: enough - 15 })).toEqual({ removed: 1, reclaimedBytes: 20 });
  expect(existsSync(old)).toBe(false);
  for (const file of [...kept, recent]) expect(existsSync(file)).toBe(true);
  // What was used in the last while stays, even when that leaves the drive low.
  expect(await pruneCaches(ctx, { freeBytes: 5 * 1024 ** 3 })).toEqual({ removed: 2, reclaimedBytes: 40 });
  expect(existsSync(recent)).toBe(true);
});

it("trims for a low drive at most every half hour, and never while the editor plays", async () => {
  const { ctx } = workspace;
  const playing = vi.spyOn(editorFirst, "editorActive").mockReturnValue(true);
  const now = Date.now();
  const cached = (letter: string) => agedFile(ctx.paths.segments(id), letter.repeat(64) + ".mp4", 6);
  const trim = async (at: number) => {
    trimForLowDisk(ctx, 9 * 1024 ** 3, at);
    await Promise.allSettled([...ctx.pending]);
  };
  try {
    const first = cached("a");
    await trim(now);
    expect(existsSync(first)).toBe(true);
    playing.mockReturnValue(false);
    await trim(now);
    expect(existsSync(first)).toBe(false);
    const second = cached("b");
    await trim(now + 29 * 60_000);
    expect(existsSync(second)).toBe(true);
    await trim(now + 31 * 60_000);
    expect(existsSync(second)).toBe(false);
  } finally { playing.mockRestore(); }
});

it("includes completed playback renders but leaves the current preview, exports, uploads and recent files alone", async () => {
  const { ctx } = workspace;
  ctx.db.prepare("UPDATE projects SET head = 'v2' WHERE id = ?").run(id);
  const render = (name: string, kind: string, extra: Record<string, unknown> = {}, path = name + ".mp4") => {
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run(name, id, name, "v2", kind, "done",
      JSON.stringify({ id: name, path, quality: "preview", ...extra }), new Date().toISOString());
    return agedFile(ctx.paths.renders(id), path, 2);
  };
  const preview = render("rnd_play", "playback");
  const keep = [
    render("rnd_head", "full"), render("rnd_export", "export"),
    render("rnd_owner", "segment", { export: { owner: "saving" } }),
    render("rnd_upload", "segment", { youtubeUploadId: "upload" }),
    render("rnd_shared", "segment"), render("rnd_saved", "export", {}, "rnd_shared.mp4"),
    agedFile(ctx.paths.segments(id), "a".repeat(64) + ".mp4", 0.5),
    agedFile(ctx.paths.proxies(id), "med_new.mp4", 20),
    agedFile(ctx.paths.proxies(id), "med_incomplete.part.mp4", 2),
    agedFile(ctx.paths.media(id), "camera.mp4", 72),
  ];
  const recentlyRead = agedFile(ctx.paths.segments(id), "b".repeat(64) + ".mp4", 4);
  utimesSync(recentlyRead, new Date(), new Date(Date.now() - 4 * HOUR));
  keep.push(recentlyRead);
  const proxy = agedFile(ctx.paths.proxies(id), "med_old.mp4", 25);
  expect(await pruneCaches(ctx, { playbackBudgetBytes: 1, freeBytes: 100 * 1024 ** 3 }))
    .toEqual({ removed: 2, reclaimedBytes: 20 });
  expect(existsSync(preview)).toBe(false);
  expect(existsSync(proxy)).toBe(false);
  for (const file of keep) expect(existsSync(file)).toBe(true);
});

it("lists and clears a recording's decoded sound with its playback copies, by the same budget", async () => {
  const { ctx } = workspace;
  const source = join(ctx.paths.media(id), "camera.mov");
  writeFileSync(source, "footage");
  truncateSync(source, 1_000_000);
  ctx.repos.projects.putMedia(id, { id: "med_camera", name: "Camera", kind: "video", path: "camera.mov", duration: 1 }, "ready");
  const space = vi.spyOn(diskSpace, "freeDiskBytes").mockResolvedValue(undefined);
  const decode = vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, target) => writeFileSync(target, Buffer.concat([pcmWavHeader(32_000), Buffer.alloc(32_000)])));
  const listen = async () => {
    const sound = await recordingWav(ctx, id, "med_camera", source, ctx.shutdown);
    sound.release();
    return sound.wav;
  };
  try {
    const sound = await listen();
    expect((await storageProjects(ctx)).find(p => p.id === id)?.proxies).toEqual([basename(sound)]);
    const claimed = ctx.db.transaction(() => claimProjectCache(ctx, id, ["proxies"]), "immediate")();
    expect(await clearClaimedCache(ctx, id, claimed)).toEqual({ removed: 1, bytes: 32_044 });
    // It comes back with the next listen, and goes again once it is the oldest thing over the budget.
    expect(await listen()).toBe(sound);
    const opts = { playbackBudgetBytes: 1, freeBytes: 100 * 1024 ** 3 };
    expect(await pruneCaches(ctx, opts)).toEqual({ removed: 0, reclaimedBytes: 0 });
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(sound, old, old);
    // Listening to it is a use of it.
    expect(await listen()).toBe(sound);
    expect(await pruneCaches(ctx, opts)).toEqual({ removed: 0, reclaimedBytes: 0 });
    utimesSync(sound, old, old);
    expect(await pruneCaches(ctx, opts)).toEqual({ removed: 1, reclaimedBytes: 32_044 });
    expect(decode).toHaveBeenCalledTimes(2);
  } finally { space.mockRestore(); decode.mockRestore(); }
});

it("keeps what the editor just watched, though the system doesn't note that a file was read, and leaves the file as it was", async () => {
  const { ctx } = workspace;
  // What the system says of a file's last read stands however often it is read again.
  const madeAndRead = (dir: string, name: string, made: number, read: number) => {
    const file = agedFile(dir, name, made);
    utimesSync(file, new Date(Date.now() - read * HOUR), statSync(file).mtime);
    return file;
  };
  const camera = { id: "med_camera", name: "Camera", kind: "video" as const, path: "camera.mov", duration: 90, fps: 30, width: 1920, height: 1080 };
  writeFileSync(join(ctx.paths.media(id), camera.path), "original");
  ctx.repos.projects.putMedia(id, camera, "ready");
  const part = (name: string) => {
    const row = { id: name, projectId: id, key: name, version: "v1", kind: "playback", quality: "preview", range: { start: 0, end: 10 }, state: "done",
      progress: 1, path: name + ".mp4", createdAt: new Date().toISOString() };
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run(name, id, name, row.version, row.kind, row.state, JSON.stringify(row), row.createdAt);
    return madeAndRead(ctx.paths.renders(id), row.path, 4, 2);
  };
  const { local } = await previewIdentity(ctx.paths.media(id), camera);
  const [whole, smaller] = fullProxyVariants(ctx.paths.proxies(id), [local], camera.height, camera.width).reverse().map(v => v.file);
  const copy = (file: string) => madeAndRead(ctx.paths.proxies(id), basename(file), 72, 30);
  const watched = [part("rnd_watched"), copy(whole!)];
  const unwatched = [part("rnd_unwatched"), copy(smaller!)];
  // On a drive without clones a part is one file with the section it was made of.
  linkSync(watched[0]!, join(ctx.paths.segments(id), "a".repeat(64) + ".mp4"));
  const times = () => watched.map(file => { const { mtimeNs, ctimeNs } = statSync(file, { bigint: true }); return { mtimeNs, ctimeNs }; });
  const before = times(), withoutWaiting = vi.spyOn(ctx.db, "unsynced");
  for (const path of ["renders/rnd_watched/file?wait=1", `media/med_camera/playback-cache/file?fileKey=${basename(whole!)}`]) {
    const response = await workspace.app.request("/api/" + path, { headers: { Authorization: "Bearer " + accessToken(ctx) } });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
  }
  // Scarlet knows a file it has probed or measured by these. A change to them would have it do so again.
  expect(times()).toEqual(before);

  // Scarlet is opened again, and clears up two minutes later.
  await ctx.close();
  // A busy drive holds up nothing else while the video plays.
  expect(withoutWaiting).toHaveBeenCalledTimes(2);
  workspace = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log() {} });
  const opts = { playbackBudgetBytes: 1, freeBytes: 100 * 1024 ** 3 };
  expect(await pruneCaches(workspace.ctx, opts)).toEqual({ removed: 2, reclaimedBytes: 20 });
  expect(unwatched.filter(existsSync)).toEqual([]);
  expect(watched.filter(existsSync)).toEqual(watched);
  expect(readdirSync(ctx.paths.segments(id))).toHaveLength(1);
  // Left alone for two days, they go like the rest.
  expect(await pruneCaches(workspace.ctx, { ...opts, nowMs: Date.now() + 48 * HOUR })).toEqual({ removed: 3, reclaimedBytes: 20 });
});

it("still makes room on a full drive, where even clearing old notes of what was played can fail", async () => {
  const { ctx } = workspace;
  const segment = agedFile(ctx.paths.segments(id), "a".repeat(64) + ".mp4", 4);
  ctx.db.prepare("INSERT INTO played_files (file, played_at) VALUES ('1-1', 0)").run();
  ctx.db.exec("CREATE TRIGGER full_drive BEFORE DELETE ON played_files BEGIN SELECT RAISE(FAIL, 'database or disk is full'); END");
  expect(await pruneCaches(ctx, { freeBytes: 0, minFreeBytes: 1024 })).toEqual({ removed: 1, reclaimedBytes: 10 });
  expect(existsSync(segment)).toBe(false);
});

it("keeps the only playable preview of an older recording out of the playback budget", async () => {
  const { ctx } = workspace;
  const dir = ctx.paths.proxies(id);
  const camera = { id: "med_camera", name: "Camera", kind: "video" as const, path: "camera.mxf", duration: 90 };
  writeFileSync(join(ctx.paths.media(id), camera.path), "original");
  ctx.repos.projects.putMedia(id, camera, "ready");
  const legacy = agedFile(dir, camera.id + ".mp4", 72, 100);
  const cached = agedFile(dir, "cached-" + "a".repeat(64) + ".mp4", 48, 10);
  const opts = { freeBytes: 100 * 1024 ** 3, playbackBudgetBytes: 10 };

  // A protected preview must not cause eviction of other files.
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 0, reclaimedBytes: 0 });
  expect(await pruneCaches(ctx, { ...opts, playbackBudgetBytes: 1 })).toEqual({ removed: 1, reclaimedBytes: 10 });
  expect(existsSync(cached)).toBe(false);
  // The same scheduled run can move on to low-disk relief.
  expect(await pruneCaches(ctx, { freeBytes: 0 })).toEqual({ removed: 0, reclaimedBytes: 0 });
  expect(existsSync(legacy)).toBe(true);

  ctx.repos.projects.putMedia(id, { ...camera, previewMode: "on-demand" }, "ready");
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 1, reclaimedBytes: 100 });
  expect(existsSync(legacy)).toBe(false);
});

it("defers budget cleanup during playback, active work and offline media, then retries", async () => {
  const { ctx } = workspace;
  const segment = agedFile(ctx.paths.segments(id), "a".repeat(64) + ".mp4", 4);
  const opts = { playbackBudgetBytes: 1, freeBytes: 100 * 1024 ** 3 };
  const playing = vi.spyOn(editorFirst, "editorActive").mockReturnValue(true);
  try {
    await pruneCaches(ctx, opts);
    expect(existsSync(segment)).toBe(true);
  } finally { playing.mockRestore(); }
  await pruneCaches(ctx, { ...opts, activeProjectId: id });
  expect(existsSync(segment)).toBe(true);
  const busy = vi.spyOn(ctx, "projectWorkPending").mockReturnValue(true);
  try {
    await pruneCaches(ctx, opts);
    expect(existsSync(segment)).toBe(true);
  } finally { busy.mockRestore(); }
  const source = join(root, "drive", "camera.mov");
  ctx.repos.projects.putMedia(id, { id: "cam", name: "Camera", kind: "video", storage: "linked", path: source }, "ready");
  await pruneCaches(ctx, opts);
  expect(existsSync(segment)).toBe(true);
  mkdirSync(join(root, "drive"));
  writeFileSync(source, "original");
  await pruneCaches(ctx, opts);
  expect(existsSync(segment)).toBe(false);
  expect(readFileSync(source, "utf8")).toBe("original");
});

it("stops between batches when a project starts work and resumes only for the remaining excess", async () => {
  const { ctx } = workspace;
  for (let i = 0; i < 100; i++) agedFile(ctx.paths.segments(id), i.toString(16).padStart(64, "0") + ".mp4", 3);
  const opts = { playbackBudgetBytes: 100, freeBytes: 100 * 1024 ** 3 };
  const pending = vi.spyOn(ctx, "projectWorkPending").mockImplementation(() => readdirSync(ctx.paths.segments(id)).length < 100);
  try {
    const first = await pruneCaches(ctx, opts);
    expect(first.removed).toBeGreaterThan(0);
    expect(first.removed).toBeLessThan(92);
  } finally { pending.mockRestore(); }
  await pruneCaches(ctx, opts);
  expect(readdirSync(ctx.paths.segments(id))).toHaveLength(8);
});

it("takes a project whose footage is read before anyone asked for it as free to move and clear, until a request waits for that reading", async () => {
  const { ctx } = workspace;
  writeFileSync(join(ctx.paths.media(id), "cam.mp4"), "footage");
  ctx.repos.projects.putMedia(id, { id: "cam", name: "Camera", kind: "video", path: "cam.mp4", duration: 180 }, "ready");
  const cam = { ...ctx.repos.projects.getMedia("cam")!, projectId: id } as VideoMedia, reading = new Map<number, () => void>();
  const reader = pictureReader<string>({ name: "test", window: 60, identity: () => "v1",
    read: (_ctx, _media, _file, { index }, signal) => new Promise((resolve, reject) => {
      reading.set(index, () => resolve(`window ${index}`));
      signal.addEventListener("abort", () => reject(signal.reason));
    }) });
  const free = () => { expect(projectBusy(ctx, id)).toBe(false); expect(projectRows(ctx, id).media).toHaveLength(1); };
  const ahead = reader.read(ctx, cam, { to: 60 }, { ahead: true });
  await vi.waitFor(() => expect(reading.has(0)).toBe(true));
  free();
  const asked = reader.read(ctx, cam, { to: 60 });
  await vi.waitFor(() => expect(projectBusy(ctx, id)).toBe(true));
  expect(() => projectRows(ctx, id)).toThrow("Wait for the current edit");
  reading.get(0)!();
  await Promise.all([ahead, asked]);
  // The rest of the recording, which that request didn't ask for.
  await vi.waitFor(() => expect(reading.has(1)).toBe(true));
  free();
  reading.get(1)!();
  await vi.waitFor(() => expect(reading.has(2)).toBe(true));
  reading.get(2)!();
});

it.each([true, false])("waits for a reading nobody asked for to let go of its file before a project's folder is deleted (forced: %s)", async force => {
  const { ctx } = workspace, folder = ctx.paths.project(id);
  let letGo!: () => void;
  void ctx.track(new Promise<void>(resolve => { letGo = resolve; }), id, "unasked");
  ctx.repos.projects.softDelete(id);
  const { deletedAt } = ctx.repos.projects.listDeleted()[0]!;
  const removed = removeTrashed(ctx, [{ id, deletedAt }], false, { force });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(existsSync(folder)).toBe(true);
  letGo();
  await removed;
  expect(existsSync(folder)).toBe(false);
});

it("counts a hard-linked playback copy once when measuring and trimming the budget", async () => {
  const { ctx } = workspace;
  const segment = agedFile(ctx.paths.segments(id), "a".repeat(64) + ".mp4", 3, 20);
  const copy = join(ctx.paths.renders(id), "rnd_copy.mp4");
  linkSync(segment, copy);
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run("rnd_copy", id, "key", "v1", "playback", "done",
    JSON.stringify({ path: "rnd_copy.mp4", quality: "preview" }), new Date().toISOString());
  const opts = { playbackBudgetBytes: 20, freeBytes: 100 * 1024 ** 3 };
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 0, reclaimedBytes: 0 });
  expect(await pruneCaches(ctx, { ...opts, playbackBudgetBytes: 19 })).toEqual({ removed: 2, reclaimedBytes: 20 });
  expect(existsSync(segment)).toBe(false);
  expect(existsSync(copy)).toBe(false);
});

it("checks only pending renders for busy projects and still works without the index", () => {
  const { ctx } = workspace;
  const queries = vi.spyOn(ctx.db, "indexed");
  try {
    expect(projectBusy(ctx, id)).toBe(false);
    const query = queries.mock.calls.find(([sql]) => sql.includes("FROM renders"))![0];
    const plan = ctx.db.prepare("EXPLAIN QUERY PLAN " + query).all(id, id) as { detail: string }[];
    expect(plan.some(row => row.detail.includes("USING INDEX renders_pending"))).toBe(true);
    ctx.db.exec("DROP INDEX renders_pending");
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
      .run("rnd_active", id, "key", "v1", "full", "queued", "{}", new Date().toISOString());
    expect(projectBusy(ctx, id)).toBe(true);
  } finally { queries.mockRestore(); }
});

it("cleans up after thousands of finished previews without reading their records, and still works without the indexes", async () => {
  const { ctx } = workspace;
  const add = (name: string, kind: string, json: object) => {
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
      .run(name, id, "key_" + name, "v1", kind, "done", JSON.stringify({ path: name + ".mp4", ...json }), new Date().toISOString());
    return agedFile(ctx.paths.renders(id), name + ".mp4", 3);
  };
  const upload = "00000000-0000-4000-8000-000000000001";
  const kept = [add("rnd_owned", "full", { quality: "preview", export: { owner: upload } }), add("rnd_upload", "full", { quality: "preview", youtubeUploadId: "ytu_1" }),
    add("rnd_export", "export", {}), add("rnd_full", "full", { quality: "delivery" })];
  const previews = ["rnd_a", "rnd_z"].map(name => add(name, "playback", { quality: "preview" }));
  // More than are listed at a time, all between the two whose files are here.
  ctx.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 4500)
    INSERT INTO renders SELECT 'rnd_m' || i, ?, 'key_m' || i, 'v1', 'playback', 'done',
      json_object('path', 'rnd_m' || i || '.mp4', 'quality', 'preview'), ? FROM n`).run(id, new Date().toISOString());
  const queries = vi.spyOn(ctx.db, "indexed");
  const prune = () => pruneCaches(ctx, { playbackBudgetBytes: 0, freeBytes: 100 * 1024 ** 3 });
  try {
    expect(await prune()).toEqual({ removed: 2, reclaimedBytes: 20 });
    expect([...kept, ...previews].map(file => existsSync(file))).toEqual([true, true, true, true, false, false]);
    const reads = [...new Set(queries.mock.calls.map(([sql]) => sql))].filter(sql => sql.includes("$.path"));
    const plans = reads.map(sql => (ctx.db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map(row => row.detail).join("; "));
    expect(plans.sort()).toEqual([expect.stringContaining("USING INDEX renders_owed (project_id=?)"), expect.stringContaining("USING INDEX renders_files (project_id=? AND <expr>>?)")]);
    ctx.db.exec("DROP INDEX renders_owed; DROP INDEX renders_files");
    for (const name of ["rnd_a", "rnd_z"]) agedFile(ctx.paths.renders(id), name + ".mp4", 3);
    expect(await prune()).toEqual({ removed: 2, reclaimedBytes: 20 });
    expect(kept.every(file => existsSync(file))).toBe(true);
  } finally { queries.mockRestore(); }
});

it("checks render ownership only when the inventory finds an output", async () => {
  const { ctx } = workspace;
  const dir = ctx.paths.renders(id);
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_owned", id, "key", "v1", "export", "done", JSON.stringify({ export: { owner: "window" } }), "now");
  writeFileSync(join(dir, "unrelated.mp4"), "original");
  const queries = vi.spyOn(ctx.db, "prepare");
  const checkedOwners = () => queries.mock.calls.some(([sql]) => sql.includes("$.export.owner"));
  try {
    expect((await storageProjects(ctx))[0]?.renders).toEqual([]);
    expect(checkedOwners()).toBe(false);
    writeFileSync(join(dir, "rnd_owned.mp4"), "saving");
    writeFileSync(join(dir, "rnd_finished.mp4"), "preview");
    expect((await storageProjects(ctx))[0]?.renders).toEqual(["rnd_finished.mp4"]);
    expect(checkedOwners()).toBe(true);
  } finally { queries.mockRestore(); }
});

it("skips timeline history when the edits already account for every graphic", async () => {
  const { ctx } = workspace;
  const ids = Array.from({ length: 100 }, (_, n) => "med_graphic" + n);
  const insert = ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)");
  for (const key of ids) {
    insert.run(key, id, "ready", JSON.stringify({ path: key + ".mov", graphic: { source: "graphics/gfx_1/index.html" } }), "2020-01-01");
    writeFileSync(join(ctx.paths.media(id), key + ".mov"), "graphic");
  }
  ctx.db.prepare("INSERT INTO changes (id,project_id,state,json,created_at) VALUES (?,?,?,?,?)")
    .run("ch_graphics", id, "approved", JSON.stringify({ mediaIds: ids }), "2020-01-01");
  const queries = vi.spyOn(ctx.db, "prepare");
  try {
    expect(await pruneCaches(ctx, { freeBytes: 10 * 1024 ** 3 })).toEqual({ removed: 0, reclaimedBytes: 0 });
    expect(queries.mock.calls.some(([sql]) => sql.includes("FROM timeline_versions"))).toBe(false);
    expect(readdirSync(ctx.paths.media(id))).toHaveLength(ids.length);
  } finally { queries.mockRestore(); }
});

it("rechecks owners and file age between cleanup batches and stops for new work", async () => {
  const { ctx } = workspace;
  const dir = ctx.paths.renders(id);
  for (let n = 0; n < 140; n++) agedFile(dir, "rnd_" + n + ".mp4", 240);
  let protectedName = "", refreshedName = "", claims = 0;
  const pending = vi.spyOn(ctx, "projectWorkPending").mockImplementation(() => {
    if (!ctx.db.inTransaction) return false;
    if (++claims === 1) return false;
    if (claims > 2) return true;
    // Any files still here after the first batch may have changed while its deletions ran.
    [protectedName, refreshedName] = readdirSync(dir) as [string, string];
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run("rnd_owned", id, "key", "v1", "export", "done",
      JSON.stringify({ path: protectedName, export: { owner: "saving" } }), new Date().toISOString());
    writeFileSync(join(dir, refreshedName), "new");
    return false;
  });
  const options = { freeBytes: 10 * 1024 ** 3, reason: "schedule" as const };
  try {
    const first = await pruneCaches(ctx, options);
    expect(first.removed).toBeGreaterThan(0);
    expect(first.removed).toBeLessThan(138);
    expect(claims).toBe(3);
    expect(existsSync(join(dir, protectedName))).toBe(true);
    expect(readFileSync(join(dir, refreshedName), "utf8")).toBe("new");
  } finally { pending.mockRestore(); }
  await pruneCaches(ctx, options);
  expect(readdirSync(dir).sort()).toEqual([protectedName, refreshedName].sort());
});

function draftHistory(count: number) {
  const { ctx } = workspace;
  const insert = ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)");
  for (let n = 0; n < count; n++) {
    const key = "med_g" + n;
    insert.run(key, id, "ready", JSON.stringify({ path: key + ".mov", graphic: { source: "graphics/gfx_1/index.html" } }), "2020-01-01");
    writeFileSync(join(ctx.paths.media(id), key + ".mov"), "graphic");
  }
  const version = ctx.db.prepare("INSERT INTO timeline_versions (version,project_id,json,created_at) VALUES (?,?,?,?)");
  for (let n = 0; n < 40; n++) {
    const mediaId = [0, 16, 39].includes(n) ? "med_g" + n : "camera";
    version.run(String(n).padStart(2, "0"), id, JSON.stringify({ mediaId }), "2020-01-01");
  }
}

it("lists storage in one paged pass for all drafts and yields between pages", async () => {
  const { ctx } = workspace;
  draftHistory(80);
  const prepare = ctx.db.prepare.bind(ctx.db);
  let pages = 0, yielded = false;
  const queries = vi.spyOn(ctx.db, "prepare").mockImplementation(sql => {
    if (sql.includes("FROM timeline_versions")) {
      if (++pages === 1) setImmediate(() => { yielded = true; });
      else expect(yielded).toBe(true);
    }
    return prepare(sql);
  });
  try {
    const [project] = await storageProjects(ctx);
    const drafts = project!.unusedGraphics.map(d => d.mediaId);
    expect(drafts).toHaveLength(77);
    for (const n of [0, 16, 39]) expect(drafts).not.toContain("med_g" + n);
    expect(pages).toBe(3);
    expect(readdirSync(ctx.paths.media(id))).toHaveLength(80);
  } finally { queries.mockRestore(); }
});

it.each([
  ["clearing the cache", async () => {
    const { ctx } = workspace;
    await clearClaimedCache(ctx, id, ctx.db.transaction(() => claimProjectCache(ctx, id), "immediate")());
  }],
  ["the automatic cleanup", () => pruneCaches(workspace.ctx, { freeBytes: 50 * 1024 ** 3 })],
])("keeps an unused graphic from %s while another project links to its file", async (_what, clean) => {
  const { ctx } = workspace;
  const movie = join(ctx.paths.media(id), "med_lent.mov"), page = join(ctx.paths.graphics(id), "gfx_lent");
  writeFileSync(movie, "drawn");
  mkdirSync(page, { recursive: true });
  writeFileSync(join(page, "index.html"), "<html></html>");
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("med_lent", id, "ready", JSON.stringify({ id: "med_lent", kind: "graphic", name: "Lent.mov", path: "med_lent.mov", graphic: { source: "graphics/gfx_lent/index.html" } }), new Date(Date.now() - 2 * 3600_000).toISOString());
  const other = ctx.repos.projects.insert(createProject("Other video")).id;
  ctx.repos.projects.putMedia(other, { id: "med_borrowed", name: "Lent.mov", kind: "video", storage: "linked", path: realpathSync.native(movie) }, "ready");
  const kept = () => [existsSync(movie), existsSync(page), !!ctx.repos.projects.getMedia("med_lent")];

  await clean();
  expect(kept()).toEqual([true, true, true]);
  // Once the other project lets go of it, nothing uses it.
  ctx.repos.projects.removeMedia("med_borrowed");
  await clean();
  expect(kept()).toEqual([false, false, false]);
});

it("reads the files that projects link to once for all drafts", async () => {
  const { ctx } = workspace;
  draftHistory(80);
  const other = ctx.repos.projects.insert(createProject("Other video")).id;
  const lent = realpathSync.native(join(ctx.paths.media(id), "med_g7.mov"));
  ctx.repos.projects.putMedia(other, { id: "med_borrowed", name: "Lent.mov", kind: "video", storage: "linked", path: lent }, "ready");
  const queries = vi.spyOn(ctx.db, "prepare");
  try {
    const listed = (await storageProjects(ctx)).find(project => project.id === id)!;
    const drafts = listed.unusedGraphics.map(d => d.mediaId);
    expect(drafts).toHaveLength(76);
    expect(drafts).not.toContain("med_g7");
    expect(queries.mock.calls.filter(([sql]) => sql.includes("'$.storage') = 'linked'"))).toHaveLength(1);
  } finally { queries.mockRestore(); }
});

it("checks the saved versions in small pages once for all drafts, outside the write lock", async () => {
  const { ctx } = workspace;
  draftHistory(80);
  const prepare = ctx.db.prepare.bind(ctx.db);
  const reads: boolean[] = [];
  const queries = vi.spyOn(ctx.db, "prepare").mockImplementation(sql => {
    if (sql.includes("FROM timeline_versions")) reads.push(ctx.db.inTransaction);
    return prepare(sql);
  });
  try {
    const result = await pruneCaches(ctx, { freeBytes: 10 * 1024 ** 3 });
    expect(result.removed).toBe(77);
    expect(reads).toEqual([false, false, false]);
    expect(readdirSync(ctx.paths.media(id)).sort()).toEqual(["med_g0.mov", "med_g16.mov", "med_g39.mov"]);
  } finally { queries.mockRestore(); }
});

it("leaves drafts in place if another edit landed after checking history", async () => {
  const { ctx } = workspace;
  draftHistory(2);
  const pending = vi.spyOn(ctx, "projectWorkPending").mockImplementation(() => {
    if (ctx.db.inTransaction) {
      ctx.db.prepare("INSERT INTO timeline_versions (version,project_id,json,created_at) VALUES (?,?,?,?)")
        .run("late", id, JSON.stringify({ mediaId: "med_g1" }), "2020-01-01");
    }
    return false;
  });
  try {
    expect((await pruneCaches(ctx, { freeBytes: 10 * 1024 ** 3 })).removed).toBe(0);
    expect(readdirSync(ctx.paths.media(id)).sort()).toEqual(["med_g0.mov", "med_g1.mov"]);
  } finally { pending.mockRestore(); }
});

it("trims superseded full previews during an active edit while keeping head, HDR, one prior preview, and exports", async () => {
  const { ctx } = workspace;
  const nowMs = Date.now();
  ctx.db.prepare("UPDATE projects SET head = 'v4' WHERE id = ?").run(id);
  // Active edit task makes projectBusy true; superseded full previews still get trimmed safely.
  ctx.db.prepare("INSERT INTO tasks (id, project_id, kind, agent, state, json, created_at) VALUES (?,?,?,?,?,?,?)")
    .run("tsk_active", id, "edit", "codex", "running", JSON.stringify({ id: "tsk_active", projectId: id, kind: "edit", agent: "codex", state: "running", instruction: "Edit", context: {}, hostId: null, changeIds: [], question: null, summary: null, createdBy: { type: "human", name: "Editor" }, createdAt: new Date(nowMs).toISOString() }), new Date(nowMs).toISOString());
  expect(projectBusy(ctx, id)).toBe(true);
  const add = (renderId: string, version: string, minsAgo: number, extra: Record<string, unknown> = {}, bytes = 100) => {
    const file = join(ctx.paths.renders(id), `${renderId}.mp4`);
    writeFileSync(file, Buffer.alloc(bytes, 1));
    const at = new Date(nowMs - minsAgo * 60_000);
    utimesSync(file, at, at);
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
      .run(renderId, id, `k_${renderId}`, version, extra.kind ?? "full", extra.state ?? "done",
        JSON.stringify({ id: renderId, path: `${renderId}.mp4`, quality: "preview", ...extra }),
        at.toISOString());
    return file;
  };
  const v1 = add("rnd_v1", "v1", 40, {}, 120);
  const v2 = add("rnd_v2", "v2", 30, {}, 130);
  const vFresh = add("rnd_vfresh", "v2b", 1, {}, 110); // Freshly written superseded preview stays during grace window.
  const v3 = add("rnd_v3", "v3", 0.5); // Newest superseded preview stays warm for quick undo.
  const v4Sdr = add("rnd_v4sdr", "v4", 0.2);
  const v4Hdr = add("rnd_v4hdr", "v4", 0.1, { hdrPreview: true });
  const exp = add("rnd_exp", "v1", 50, { kind: "export", quality: "delivery" });

  // While a backup is pending, nothing is removed.
  const backup = vi.spyOn(ctx, "projectWorkPending").mockReturnValue(true);
  try {
    expect(await trimSupersededFullPreviews(ctx, id, nowMs)).toEqual({ removed: 0, reclaimedBytes: 0 });
  } finally { backup.mockRestore(); }

  expect(await trimSupersededFullPreviews(ctx, id, nowMs)).toEqual({ removed: 2, reclaimedBytes: 250 });
  expect([v1, v2].some(existsSync)).toBe(false);
  expect([vFresh, v3, v4Sdr, v4Hdr, exp].every(existsSync)).toBe(true);

  // trimAfterEdit skips while busy, then runs once idle and throttles repeated calls within 30 minutes.
  const oldSeg = agedFile(ctx.paths.segments(id), "e".repeat(64) + ".mp4", 3, 20);
  const stale = agedFile(ctx.paths.renders(id), "rnd_stale.mp4", 240, 15);
  trimAfterEdit(ctx, id, nowMs);
  await Promise.allSettled([...ctx.pending]);
  expect(existsSync(stale)).toBe(true);
  ctx.db.prepare("UPDATE tasks SET state = 'done' WHERE id = 'tsk_active'").run();
  trimAfterEdit(ctx, id, nowMs);
  await Promise.allSettled([...ctx.pending]);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(oldSeg)).toBe(true); // Still under the 20 GB playback budget.
  const stale2 = agedFile(ctx.paths.renders(id), "rnd_stale2.mp4", 240, 15);
  trimAfterEdit(ctx, id, nowMs + 10 * 60_000);
  await Promise.allSettled([...ctx.pending]);
  expect(existsSync(stale2)).toBe(true);
});

describe("previews a cleanup may take", () => {
  let dir: string;
  const HOUR = 3600_000, now = Date.now();
  /** A finished preview of `version`, written `hours` ago. */
  const preview = (version: string, hours: number, extra: Record<string, unknown> = {}) => {
    const name = `rnd_${version}${extra.hdrPreview ? "hdr" : ""}`, at = new Date(now - hours * HOUR);
    const file = join(dir, name + ".mp4");
    writeFileSync(file, Buffer.alloc(100, 1));
    utimesSync(file, at, at);
    workspace.ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run(name, id, "k_" + name, version, "full", "done",
      JSON.stringify({ id: name, projectId: id, key: "k_" + name, version, kind: "full", state: "done", path: name + ".mp4", quality: "preview", ...extra }), at.toISOString());
    return file;
  };
  /** Mixes A and C stand where they were left, and the editor works on B. */
  const mixes = (...heads: [string, string][]) => {
    const { db } = workspace.ctx;
    for (const [name, head] of heads) db.prepare("INSERT INTO cut_branches (project_id, name, head) VALUES (?,?,?)").run(id, name, head);
    db.prepare("UPDATE projects SET branch = 'B', head = 'b3' WHERE id = ?").run(id);
  };
  beforeEach(() => { dir = workspace.ctx.paths.renders(id); });

  it("keeps the current preview of every mix when newer previews of one of them finish", async () => {
    const { ctx } = workspace;
    mixes(["A", "a2"], ["B", "b3"], ["C", "c1"]);
    const kept = [preview("a2", 5), preview("a2", 5, { hdrPreview: true }), preview("c1", 6), preview("b2", 0.5), preview("b3", 0)];
    const old = [preview("a1", 7), preview("b1", 2)];
    const queries = vi.spyOn(ctx.db, "prepare");
    try {
      expect(await trimSupersededFullPreviews(ctx, id, now)).toEqual({ removed: 2, reclaimedBytes: 200 });
      // Once for the scan and once for the claim, however many mixes there are.
      expect(queries.mock.calls.filter(([sql]) => sql.includes("$.hdrPreview"))).toHaveLength(2);
    } finally { queries.mockRestore(); }
    expect(old.some(file => existsSync(file))).toBe(false);
    expect(kept.every(file => existsSync(file))).toBe(true);
    // A player holding a link to a cleared file asks whether it is gone, and plays the version's sections then.
    const asks = async (name: string) => (await workspace.app.request(`/api/renders/${name}/file`, { method: "HEAD", headers: { Authorization: "Bearer " + accessToken(ctx) } })).status;
    expect([await asks("rnd_a1"), await asks("rnd_a2")]).toEqual([404, 200]);
  });

  it("keeps the preview of a mix whose head moved onto it after the scan", async () => {
    const { ctx } = workspace;
    mixes(["A", "a2"], ["B", "b3"]);
    const [a1, a2] = [preview("a1", 5), preview("a2", 5)];
    preview("b2", 0.5);
    preview("b3", 0);
    const transaction = ctx.db.transaction.bind(ctx.db);
    const claims = vi.spyOn(ctx.db, "transaction").mockImplementation((...args: Parameters<typeof transaction>) => {
      ctx.db.prepare("UPDATE cut_branches SET head = 'a1' WHERE project_id = ? AND name = 'A'").run(id);
      return transaction(...args);
    });
    try { await trimSupersededFullPreviews(ctx, id, now); } finally { claims.mockRestore(); }
    expect(existsSync(a1)).toBe(true);
    // It was the mix's own at the scan, so this pass never considered it.
    expect(existsSync(a2)).toBe(true);
  });

  it("keeps a file that is being played, though what plays on and on is noted only now and then", async () => {
    const { ctx } = workspace;
    mixes(["B", "b3"]);
    const [watched, left] = [preview("b1", 5), preview("b0", 6)];
    preview("b2", 0.5);
    preview("b3", 0);
    let clock = now - 10.1 * 60_000;
    const time = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const played = async (file: string) => { notePlayed(ctx, file); await Promise.allSettled([...ctx.pending]); };
    try {
      await played(watched);
      ctx.db.prepare("INSERT INTO played_files (file, played_at) SELECT ?, ?")
        .run(`${statSync(left, { bigint: true }).ino}-100`, now - HOUR);
      // Watched on, up to a second before the note would be renewed: the only note is 10 minutes old by the trim.
      clock += 10 * 60_000 - 1000;
      await played(watched);
      await trimSupersededFullPreviews(ctx, id, now);
    } finally { time.mockRestore(); }
    expect([watched, left].map(file => existsSync(file))).toEqual([true, false]);
  });
});
