import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "./app.js";
import { accessToken } from "./auth.js";
import { sweepLeftovers } from "./services/leftovers.js";
import { purgeTrash } from "./services/trash.js";

let workspace: ScarletApp;
let root: string;
let id: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "scarlet-storage-test-"));
  workspace = createApp({ dataDir: root, log() {} });
  id = workspace.ctx.repos.projects.insert(createProject("Storage test")).id;
  workspace.ctx.paths.ensureProject(id);
  await Promise.all([...workspace.ctx.pending]);
});
// Folders a test made undeletable, made deletable again before cleanup.
const locked: string[] = [];
afterEach(async () => {
  for (const dir of locked.splice(0)) chmodSync(dir, 0o755);
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});
function api(method: string, path: string, body?: unknown) {
  return workspace.app.request("/api" + path, { method, headers: { Authorization: "Bearer " + accessToken(workspace.ctx), "Content-Type":"application/json" }, body: JSON.stringify(body) });
}
const settle = async () => { while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]); };
/** A folder holding a file that can't be deleted, as a file in use is on Windows. */
function undeletable(dir: string) {
  const inner = join(dir, "in-use");
  mkdirSync(inner, { recursive: true });
  writeFileSync(join(inner, "open.mp4"), "data");
  chmodSync(inner, 0o555);
  locked.push(inner);
}
const lockable = process.platform !== "win32" && process.getuid?.() !== 0;
const clear = () => api("POST", "/storage/cleanup", {kind:"cache",projects:[{id,deletedAt:null}]});
it("allows permanently deleting a trashed project with an unclaimed edit", async () => {
  const created = await api("POST", `/projects/${id}/tasks`, { kind: "edit", agent: "codex", instruction: "Trim the intro" });
  const { task } = await created.json();
  expect(task.state).toBe("queued");
  await api("DELETE", `/projects/${id}`);
  const { projects: [project] } = await (await api("GET", "/storage")).json();
  expect(project.busy).toBe(false);
  expect((await api("POST", "/storage/cleanup", { kind: "trash", projects: [{ id, deletedAt: project.deletedAt }] })).status).toBe(200);
  expect(workspace.ctx.repos.tasks.get(task.id)).toBeNull();
});
it("waits for work on a trashed project while allowing work on another project to continue", async () => {
  const ctx = workspace.ctx;
  const other = ctx.repos.projects.insert(createProject("Still editing")).id;
  let finishSelected!: () => void;
  let finishOther!: () => void;
  const selectedWork = ctx.track(new Promise<void>(resolve => { finishSelected = resolve; }), id);
  const otherWork = ctx.track(new Promise<void>(resolve => { finishOther = resolve; }), other);
  try {
    expect((await api("DELETE", `/projects/${id}`)).status).toBe(200);
    const { deletedAt } = ctx.repos.projects.listDeleted()[0]!;
    const emptyTrash = () => api("POST", "/storage/cleanup", { kind: "trash", projects: [{ id, deletedAt }] });
    const blocked = await emptyTrash();
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: "storage_busy" } });
    expect(purgeTrash(ctx, Date.parse(deletedAt) + 31 * 86_400_000)).toBe(0);
    expect(existsSync(ctx.paths.project(id))).toBe(true);

    finishSelected();
    await selectedWork;
    const { projects } = await (await api("GET", "/storage")).json();
    expect(projects).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, busy: false }),
      expect.objectContaining({ id: other, busy: true }),
    ]));
    expect((await emptyTrash()).status).toBe(200);
    expect(existsSync(ctx.paths.project(id))).toBe(false);
    expect(ctx.pending.has(otherWork)).toBe(true);
  } finally {
    finishSelected();
    finishOther();
  }
});
it("preserves the whole Trash selection while a source cache worker is active", async () => {
  const ctx = workspace.ctx;
  const other = ctx.repos.projects.insert(createProject("Caching a source")).id;
  ctx.paths.ensureProject(other);
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("source", other, "ready", JSON.stringify({ path: "source.mov" }), "now");
  ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES (?, ?)").run("source", process.pid);
  for (const projectId of [id, other]) ctx.repos.projects.softDelete(projectId);
  const trashed = ctx.repos.projects.listDeleted();
  const projects = [id, other].map(projectId => ({ id: projectId, deletedAt: trashed.find(project => project.id === projectId)!.deletedAt }));
  const emptyTrash = () => api("POST", "/storage/cleanup", { kind: "trash", projects });

  const blocked = await emptyTrash();
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ error: { code: "storage_busy" } });
  expect(ctx.repos.projects.listDeleted()).toEqual(trashed);
  expect(projects.every(project => existsSync(ctx.paths.project(project.id)))).toBe(true);

  ctx.db.prepare("UPDATE source_cache_requests SET worker_pid = NULL WHERE media_id = ?").run("source");
  expect((await emptyTrash()).status).toBe(200);
  expect(ctx.repos.projects.listDeleted()).toEqual([]);
  expect(projects.some(project => existsSync(ctx.paths.project(project.id)))).toBe(false);
});
it("says when a trashed project goes for good on the storage list, as the Trash's own list does", async () => {
  await api("DELETE", `/projects/${id}`);
  const { projects: [listed] } = await (await api("GET", "/trash")).json();
  const { projects: [stored] } = await (await api("GET", "/storage")).json();
  expect(stored.purgeAt).toBe(listed.purgeAt);
  expect(Date.parse(stored.purgeAt) - Date.parse(stored.deletedAt)).toBe(30 * 24 * 60 * 60 * 1000);
  // A project that isn't in the Trash has no such day.
  await api("POST", `/projects/${id}/restore`);
  expect((await (await api("GET", "/storage")).json()).projects[0]).not.toHaveProperty("purgeAt");
});
it("clears reusable segments, finished renders, proxies, and unused graphics while protecting active work", async () => {
  const ctx = workspace.ctx, paths = ctx.paths;
  const hash = "a".repeat(64);
  const generated = [hash + ".mp4", "mix-" + hash + ".m4a", "program-" + hash + ".m4a"];
  const clearableRender = "rnd_done001.mp4";
  const ownedRender = "rnd_saving001.mp4";
  const clearableProxy = "med_cam1.mp4";
  const clearableProxyDir = "source-" + hash;
  const protectedFiles = [
    join(paths.media(id), "source.mp4"),
    join(paths.renders(id), ownedRender),
    join(paths.renders(id), "custom.mp4"),
    join(paths.segments(id), "export.mp4"),
    join(paths.segments(id), hash + ".part.mp4"),
    join(paths.proxies(id), "cached-" + hash + ".mp4.part.mp4"),
  ];
  for (const file of [
    ...generated.map(f => join(paths.segments(id), f)),
    join(paths.renders(id), clearableRender),
    join(paths.proxies(id), clearableProxy),
    ...protectedFiles,
  ]) writeFileSync(file, "data");
  mkdirSync(join(paths.proxies(id), clearableProxyDir), { recursive: true });
  writeFileSync(join(paths.proxies(id), clearableProxyDir, "0.mp4"), "chunk");
  // Owned export waiting to be saved to disk stays protected.
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_saving001", id, "k_save", "v1", "export", "done", JSON.stringify({ id: "rnd_saving001", path: ownedRender, export: { owner: "win1", ticket: "t1" } }), "now");
  // Finished unowned render is clearable.
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_done001", id, "k_done", "v1", "export", "done", JSON.stringify({ id: "rnd_done001", path: clearableRender }), "now");

  // Unreferenced agent graphic draft vs referenced agent graphic.
  writeFileSync(join(paths.media(id), "med_draft.mov"), "draft");
  mkdirSync(join(paths.graphics(id), "gfx_draft"), { recursive: true });
  writeFileSync(join(paths.graphics(id), "gfx_draft", "index.html"), "<html></html>");
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("med_draft", id, "ready", JSON.stringify({ id: "med_draft", kind: "graphic", name: "Draft.mov", path: "med_draft.mov", graphic: { source: "graphics/gfx_draft/index.html" } }), "now");

  writeFileSync(join(paths.media(id), "med_used.mov"), "used");
  mkdirSync(join(paths.graphics(id), "gfx_used"), { recursive: true });
  writeFileSync(join(paths.graphics(id), "gfx_used", "index.html"), "<html></html>");
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("med_used", id, "ready", JSON.stringify({ id: "med_used", kind: "graphic", name: "Used.mov", path: "med_used.mov", graphic: { source: "graphics/gfx_used/index.html" } }), "now");
  ctx.db.prepare("INSERT INTO timeline_versions (version,project_id,json,created_at) VALUES (?,?,?,?)")
    .run("v1", id, JSON.stringify({ tracks: [{ clips: [{ kind: "media", mediaId: "med_used" }] }] }), "now");

  const snapshot = await (await api("GET", "/storage")).json();
  expect(snapshot.disk?.totalBytes).toBeGreaterThan(0);
  expect(snapshot.projects[0].segments.sort()).toEqual(generated.sort());
  expect(snapshot.projects[0].renders).toEqual([clearableRender]);
  expect(snapshot.projects[0].proxies.sort()).toEqual([clearableProxy, clearableProxyDir].sort());
  expect(snapshot.projects[0].unusedGraphics).toEqual([{ mediaId: "med_draft", mediaFile: "med_draft.mov", graphicDir: "gfx_draft" }]);

  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run("render", id, "key", "version", "full", "running", "{}", "now");
  expect((await clear()).status).toBe(409);
  expect(generated.every(f => existsSync(join(paths.segments(id), f)))).toBe(true);
  ctx.db.prepare("DELETE FROM renders WHERE id='render'").run();

  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("offline", id, "ready", JSON.stringify({ path: "offline.mov" }), "now");
  expect((await clear()).status).toBe(409);
  expect(generated.every(f => existsSync(join(paths.segments(id), f)))).toBe(true);
  writeFileSync(join(paths.media(id), "offline.mov"), "source");

  expect((await clear()).status).toBe(200);
  expect(generated.some(f => existsSync(join(paths.segments(id), f)))).toBe(false);
  expect(existsSync(join(paths.renders(id), clearableRender))).toBe(false);
  expect(existsSync(join(paths.proxies(id), clearableProxy))).toBe(false);
  expect(existsSync(join(paths.proxies(id), clearableProxyDir))).toBe(false);
  expect(existsSync(join(paths.media(id), "med_draft.mov"))).toBe(false);
  expect(existsSync(join(paths.graphics(id), "gfx_draft"))).toBe(false);
  expect(ctx.repos.projects.getMedia("med_draft")).toBeNull();
  expect(existsSync(join(paths.media(id), "med_used.mov"))).toBe(true);
  expect(existsSync(join(paths.graphics(id), "gfx_used"))).toBe(true);
  expect(protectedFiles.every(f => existsSync(f))).toBe(true);
});

it("allows clearing cache while a task is paused waiting for the editor to answer", async () => {
  const ctx = workspace.ctx, paths = ctx.paths;
  const seg = "e".repeat(64) + ".mp4";
  writeFileSync(join(paths.segments(id), seg), "data");
  // Graphic drawn by the waiting task stays protected until the task finishes.
  writeFileSync(join(paths.media(id), "med_pending_gfx.mov"), "pending");
  ctx.repos.tasks.put({
    id: "tsk_waiting",
    projectId: id,
    kind: "edit",
    state: "waiting_for_user",
    agent: "claude",
    instruction: "Draw a 4K scroll graphic",
    context: {},
    createdBy: { type: "human", id: "usr_1", name: "Editor" },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  ctx.db.prepare("INSERT INTO media (id,project_id,status,json,created_at) VALUES (?,?,?,?,?)")
    .run("med_pending_gfx", id, "ready", JSON.stringify({
      id: "med_pending_gfx", kind: "graphic", name: "Pending.mov", path: "med_pending_gfx.mov",
      graphic: { source: "graphics/gfx_p/index.html" }, provenance: { by: "agent", taskId: "tsk_waiting" },
    }), "now");

  const { projects: [project] } = await (await api("GET", "/storage")).json();
  expect(project.busy).toBe(false);
  expect(project.unusedGraphics).toEqual([]);
  expect((await clear()).status).toBe(200);
  expect(existsSync(join(paths.segments(id), seg))).toBe(false);
  expect(existsSync(join(paths.media(id), "med_pending_gfx.mov"))).toBe(true);
});
it("rejects stale Trash selections and retries interrupted file removal",async()=>{
  const ctx = workspace.ctx;
  ctx.repos.projects.softDelete(id);
  const {deletedAt} = ctx.repos.projects.listDeleted()[0]!;
  const purge = () => api("POST","/storage/cleanup",{kind:"trash", projects:[{id,deletedAt}]});
  ctx.repos.projects.restore(id);
  expect((await purge()).status).toBe(409);
  expect(existsSync(ctx.paths.project(id))).toBe(true);
  ctx.db.prepare("UPDATE projects SET deleted_at=? WHERE id=?").run(deletedAt,id);
  expect((await purge()).status).toBe(200);
  expect(ctx.repos.projects.listDeleted()).toEqual([]);
  expect(existsSync(ctx.paths.project(id))).toBe(false);
  const orphan = "prj_interrupted";
  mkdirSync(ctx.paths.project(orphan));
  ctx.db.prepare("INSERT INTO storage_purges VALUES (?)").run(orphan);
  purgeTrash(ctx);
  await settle();
  expect(existsSync(ctx.paths.project(orphan))).toBe(false);
});
it.skipIf(process.platform === "win32")("does not follow a linked segment directory",async()=>{
  const paths=workspace.ctx.paths, source=join(paths.media(id),"b".repeat(64)+".mp4");
  writeFileSync(source,"keep");
  rmSync(paths.segments(id),{recursive:true});
  symlinkSync(paths.media(id),paths.segments(id));
  expect((await clear()).status).toBe(200);
  expect(existsSync(source)).toBe(true);
});
it("logs what was cleared and what was removed for good, by project", async () => {
  const ctx = workspace.ctx;
  const lines: string[] = [];
  ctx.log = line => lines.push(line);
  const said = () => lines.filter(line => line.startsWith("[storage]") || line.startsWith("[trash]"));
  writeFileSync(join(ctx.paths.segments(id), "a".repeat(64) + ".mp4"), "data");
  expect((await clear()).status).toBe(200);
  expect(said()).toEqual([`[storage] cleared the cached renders of 1 project: ${id}`]);
  // A selection that was refused cleared nothing, and says nothing.
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run("render", id, "key", "version", "full", "running", "{}", "now");
  expect((await clear()).status).toBe(409);
  ctx.db.exec("DELETE FROM renders");
  expect(said()).toHaveLength(1);

  lines.length = 0;
  const other = ctx.repos.projects.insert(createProject("Second")).id;
  for (const project of [id, other]) ctx.repos.projects.softDelete(project);
  const trashed = ctx.repos.projects.listDeleted().map(p => ({ id: p.id, deletedAt: p.deletedAt }));
  expect((await api("POST", "/storage/cleanup", { kind: "trash", projects: trashed })).status).toBe(200);
  expect(said()).toEqual([`[trash] removed 2 projects for good: ${trashed.map(p => p.id).join(", ")}`, "[trash] purged count=2"]);
});
it.each(["move", "legacy link"] as const)("protects a source needed by a %s during manual, forced and automatic cleanup", async kind => {
  const { ctx } = workspace;
  const file = join(ctx.paths.media(id), "med_camera.mp4");
  writeFileSync(file, "original");
  if (kind === "move") {
    // Startup cleanup runs before DeviceLinks migrates the original schema, which had no worker column.
    ctx.db.exec("CREATE TABLE linked_outgoing (id TEXT PRIMARY KEY, project TEXT, peer TEXT, state TEXT)");
    ctx.db.prepare("INSERT INTO linked_outgoing VALUES ('move', ?, 'peer', 'finishing')").run(id);
  } else {
    const other = ctx.repos.projects.insert(createProject("Linked"));
    ctx.repos.projects.putMedia(other.id, { id: "med_linked", name: "Camera", kind: "video",
      storage: "linked", path: file, duration: 2 }, "ready");
  }
  ctx.repos.projects.softDelete(id);
  const { deletedAt } = ctx.repos.projects.listDeleted()[0]!;
  for (const force of [false, true]) {
    const res = await api("POST", "/storage/cleanup", { kind: "trash", projects: [{ id, deletedAt }], force });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "storage_protected" } });
  }
  const expired = Date.parse(deletedAt) + 31 * 86_400_000;
  expect(purgeTrash(ctx, expired)).toBe(0);
  await settle();
  expect(ctx.repos.projects.listDeleted()).toHaveLength(1);
  expect(existsSync(file)).toBe(true);
  // Even a previous engine that already removed the source's rows must leave its files alone.
  ctx.repos.projects.remove(id);
  ctx.db.prepare("INSERT INTO storage_purges VALUES (?)").run(id);
  // Startup clears leftovers before Trash recovery runs, when no media row is left to identify the original.
  await sweepLeftovers(ctx, expired);
  expect(existsSync(file)).toBe(true);
  purgeTrash(ctx, expired);
  await settle();
  expect(existsSync(file)).toBe(true);
  if (kind === "move") ctx.db.exec("DELETE FROM linked_outgoing");
  else ctx.db.exec("DELETE FROM media WHERE id = 'med_linked'");
  purgeTrash(ctx, expired);
  await settle();
  expect(existsSync(file)).toBe(false);
});

it("can empty Trash with a legacy source and its dependent together, but rolls back a stale batch", async () => {
  const { ctx } = workspace;
  const other = ctx.repos.projects.insert(createProject("Linked"));
  const path = join(ctx.paths.media(id), "camera.mp4");
  writeFileSync(path, "original");
  ctx.repos.projects.putMedia(other.id, { id: "med_linked", name: "Camera", kind: "video", storage: "linked", path }, "ready");
  ctx.repos.projects.softDelete(id);
  ctx.repos.projects.softDelete(other.id);
  const deleted = ctx.repos.projects.listDeleted();
  const owner = deleted.find(p => p.id === id)!;
  const linked = deleted.find(p => p.id === other.id)!;
  const empty = (projects: typeof deleted) => api("POST", "/storage/cleanup", { kind: "trash", projects });
  expect((await empty([owner])).status).toBe(409);
  expect((await empty([owner, { ...linked, deletedAt: "2000-01-01T00:00:00.000Z" }])).status).toBe(409);
  expect(ctx.repos.projects.listDeleted()).toHaveLength(2);
  expect(existsSync(path)).toBe(true);
  expect((await empty([owner, linked])).status).toBe(200);
  expect(ctx.repos.projects.listDeleted()).toHaveLength(0);
  expect(existsSync(path)).toBe(false);
});

it("removes a project that has been in the trash for 30 days, and logs that it did", async () => {
  const ctx = workspace.ctx;
  const lines: string[] = [];
  // A busy computer logs its own lines meanwhile, such as a stall.
  ctx.log = line => { if (line.startsWith("[trash]")) lines.push(line); };
  ctx.repos.projects.softDelete(id);
  const day = 24 * 60 * 60 * 1000;
  const deletedAt = Date.parse(ctx.repos.projects.listDeleted()[0]!.deletedAt);
  // Still restorable on the 30th day.
  expect(purgeTrash(ctx, deletedAt + 30 * day - 1000)).toBe(0);
  expect(existsSync(ctx.paths.project(id))).toBe(true);
  expect(lines).toEqual([]);
  expect(purgeTrash(ctx, deletedAt + 30 * day + 1000)).toBe(1);
  await settle();
  expect(existsSync(ctx.paths.project(id))).toBe(false);
  expect(ctx.repos.projects.listDeleted()).toEqual([]);
  // Then once its folder is gone too.
  expect(lines).toEqual([`[trash] removed 1 project for good after 30 days in the trash: ${id}`, "[trash] purged count=1"]);
  expect(purgeTrash(ctx, deletedAt + 31 * day)).toBe(0);
  await settle();
  expect(lines).toHaveLength(2);
});

it.runIf(lockable)("removes the other projects for good when one folder can't be deleted, and retries that one later", async () => {
  const ctx = workspace.ctx;
  const stuck = ctx.repos.projects.insert(createProject("In use")).id;
  ctx.paths.ensureProject(stuck);
  undeletable(ctx.paths.project(stuck));
  for (const project of [stuck, id]) ctx.repos.projects.softDelete(project);
  const trashed = ctx.repos.projects.listDeleted().map(p => ({ id: p.id, deletedAt: p.deletedAt }));
  expect((await api("POST", "/storage/cleanup", { kind: "trash", projects: trashed })).status).toBe(200);
  await settle();
  expect(ctx.repos.projects.listDeleted()).toEqual([]);
  expect(existsSync(ctx.paths.project(id))).toBe(false);
  expect(existsSync(ctx.paths.project(stuck))).toBe(true);
  // A later project still goes while the stuck one can't.
  const later = ctx.repos.projects.insert(createProject("Later")).id;
  ctx.paths.ensureProject(later);
  ctx.repos.projects.softDelete(later);
  const [again] = ctx.repos.projects.listDeleted();
  expect((await api("POST", "/storage/cleanup", { kind: "trash", projects: [{ id: later, deletedAt: again!.deletedAt }] })).status).toBe(200);
  await settle();
  expect(existsSync(ctx.paths.project(later))).toBe(false);
  expect(ctx.db.prepare("SELECT project_id FROM storage_purges").all()).toEqual([{ project_id: stuck }]);
  // Once the file is let go, the next sweep finishes it.
  for (const dir of locked.splice(0)) chmodSync(dir, 0o755);
  purgeTrash(ctx);
  await settle();
  expect(existsSync(ctx.paths.project(stuck))).toBe(false);
  expect(ctx.db.prepare("SELECT project_id FROM storage_purges").all()).toEqual([]);
});
it.runIf(lockable)("clears the other projects' cached renders when one project's files can't be deleted", async () => {
  const ctx = workspace.ctx;
  const stuck = ctx.repos.projects.insert(createProject("In use")).id;
  ctx.paths.ensureProject(stuck);
  const segment = "c".repeat(64) + ".mp4";
  for (const project of [stuck, id]) writeFileSync(join(ctx.paths.segments(project), segment), "data");
  chmodSync(ctx.paths.segments(stuck), 0o555);
  locked.push(ctx.paths.segments(stuck));
  const res = await api("POST", "/storage/cleanup", { kind: "cache", projects: [{ id: stuck, deletedAt: null }, { id, deletedAt: null }] });
  expect(res.status).toBe(200);
  expect(existsSync(join(ctx.paths.segments(id), segment))).toBe(false);
  expect(existsSync(join(ctx.paths.segments(stuck), segment))).toBe(true);
});
it("measures trashed project folder sizes on GET /trash?sizes=1 without following symlinks or double-counting hardlinks", async () => {
  const ctx = workspace.ctx;
  const mediaDir = ctx.paths.media(id);
  const clip = join(mediaDir, "clip.mp4");
  writeFileSync(clip, Buffer.alloc(4096, 1));
  // Hardlink inside the same project folder should count once; symlink outside must not be counted.
  linkSync(clip, join(mediaDir, "clip-hardlink.mp4"));
  const external = join(root, "external.bin");
  writeFileSync(external, Buffer.alloc(65_536, 2));
  symlinkSync(external, join(mediaDir, "linked.bin"));

  const emptyId = ctx.repos.projects.insert(createProject("Empty trashed")).id;
  await api("DELETE", `/projects/${id}`);
  await api("DELETE", `/projects/${emptyId}`);

  // Default /trash omits disk measurement so background refreshes do no filesystem walk.
  const quick = await (await api("GET", "/trash")).json() as { projects: Array<{ id: string; updatedAt?: string; bytes?: number }> };
  expect(quick.projects).toHaveLength(2);
  for (const p of quick.projects) {
    expect(p.updatedAt).toBeTruthy();
    expect(p.bytes).toBeUndefined();
  }

  // With ?sizes=1, each project reports its on-disk bytes safely.
  const measured = await (await api("GET", "/trash?sizes=1")).json() as { projects: Array<{ id: string; bytes?: number; estimated?: boolean }> };
  const byId = new Map(measured.projects.map(p => [p.id, p]));
  expect(byId.get(id)).toMatchObject({ bytes: 4096, estimated: true });
  expect(byId.get(emptyId)).toMatchObject({ bytes: 0, estimated: false });
});

it("deletes a busy project for good once a program that holds one of its files lets go", async () => {
  const ctx = workspace.ctx, folder = ctx.paths.project(id);
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_busy", id, "k_busy", "v1", "full", "running", JSON.stringify({ id: "rnd_busy", queuePid: process.pid }), "now");
  ctx.repos.projects.softDelete(id);
  const [{ deletedAt }] = ctx.repos.projects.listDeleted() as [{ deletedAt: string }];
  const remove = vi.spyOn(fs, "rm").mockRejectedValueOnce(Object.assign(new Error("EBUSY: held"), { code: "EBUSY" }));
  syncBuiltinESMExports();
  try {
    expect((await api("POST", "/storage/cleanup", { kind: "trash", force: true, projects: [{ id, deletedAt }] })).status).toBe(200);
    expect(existsSync(folder)).toBe(false);
    // Without Node's own tries: those start anew in every folder inside, over a minute and a half for a file in one of them.
    expect(remove.mock.calls).toEqual(Array(2).fill([folder, { recursive: true, force: true }]));
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
});

it("reports active jobs on GET /trash, ignores dead ingest_pid, and force-deletes busy trashed projects", async () => {
  const ctx = workspace.ctx;
  // Seed a dead ingest_pid on a second project to verify crashed ingests do not falsely report busy.
  const staleId = ctx.repos.projects.insert(createProject("Stale ingest")).id;
  ctx.paths.ensureProject(staleId);
  ctx.db.prepare("INSERT INTO media (id,project_id,status,ingest_pid,json,created_at) VALUES (?,?,?,?,?,?)")
    .run("med_stale", staleId, "ingesting", 999_999, JSON.stringify({ path: "stale.mov" }), "now");
  await api("DELETE", `/projects/${staleId}`);

  // Seed active work on `id`: a running transcription controller, an active render row, and tracked work tied to projectSignal.
  const signal = ctx.projectSignal(id);
  const transcriptController = new AbortController();
  ctx.transcriptions.set("tsk_transcribe_1", { controller: transcriptController, done: Promise.resolve(null) });
  ctx.repos.tasks.put({
    id: "tsk_transcribe_1",
    projectId: id,
    kind: "transcribe",
    state: "running",
    agent: "api",
    instruction: "Transcribe clip",
    context: {},
    createdBy: { type: "human", id: "usr_1", name: "Editor" },
    hostId: null,
    changeIds: [],
    question: null,
    summary: null,
    createdAt: new Date().toISOString(),
  });
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_busy", id, "k_busy", "v1", "full", "running", JSON.stringify({ id: "rnd_busy", queuePid: process.pid }), "now");

  // Keep a tracked promise that finishes as soon as `signal` aborts.
  const tracked = ctx.track(new Promise<void>(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  }), id);

  ctx.repos.projects.softDelete(id);
  const trashRes = await (await api("GET", "/trash")).json() as { projects: Array<{ id: string; deletedAt: string; busy?: boolean }> };
  const busyProject = trashRes.projects.find(p => p.id === id)!;
  const staleProject = trashRes.projects.find(p => p.id === staleId)!;
  expect(busyProject.busy).toBe(true);
  expect(staleProject.busy).toBe(false);

  // Non-forced Trash cleanup still refuses busy projects.
  const blocked = await api("POST", "/storage/cleanup", {
    kind: "trash",
    projects: [{ id, deletedAt: busyProject.deletedAt }],
  });
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ error: { code: "storage_busy" } });

  // Cache cleanup never honors force on active projects.
  const liveId = ctx.repos.projects.insert(createProject("Active render")).id;
  ctx.paths.ensureProject(liveId);
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_live", liveId, "k_live", "v1", "full", "running", "{}", "now");
  expect((await api("POST", "/storage/cleanup", {
    kind: "cache",
    projects: [{ id: liveId, deletedAt: null }],
    force: true,
  })).status).toBe(409);

  // Restored project is still rejected even with force: true.
  ctx.repos.projects.restore(staleId);
  const restored = await api("POST", "/storage/cleanup", {
    kind: "trash",
    projects: [{ id: staleId, deletedAt: staleProject.deletedAt }],
    force: true,
  });
  expect(restored.status).toBe(409);
  expect(await restored.json()).toMatchObject({ error: { code: "storage_changed" } });

  // Forced Trash cleanup stops active jobs and permanently deletes the project and folder.
  const forced = await api("POST", "/storage/cleanup", {
    kind: "trash",
    projects: [{ id, deletedAt: busyProject.deletedAt }],
    force: true,
  });
  expect(forced.status).toBe(200);
  expect(signal.aborted).toBe(true);
  expect(transcriptController.signal.aborted).toBe(true);
  await tracked;
  await settle();
  expect(ctx.repos.projects.listDeleted().find(p => p.id === id)).toBeUndefined();
  expect(ctx.repos.tasks.get("tsk_transcribe_1")).toBeNull();
  expect(existsSync(ctx.paths.project(id))).toBe(false);
});
