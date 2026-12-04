import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import {
  AUTO_CACHE_FALLBACK_BYTES,
  AUTO_CACHE_MAX_BYTES,
  AUTO_CACHE_MIN_BYTES,
  cacheLimits,
  checkCacheAfterViewing,
  libraryDisk,
  clearClaimedCache,
  clearSegments,
  pruneCaches,
  resolveCacheLimitBytes,
  segmentFiles,
  storageProjects,
} from "./storage.js";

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

it("keeps a cached render made after the clear was decided, and deletes only the ones it claimed", async () => {
  const dir = workspace.ctx.paths.segments(id);
  const segment = "b".repeat(64) + ".mp4";
  writeFileSync(join(dir, segment), "old");
  const files = segmentFiles(workspace.ctx, id);
  // Claimed under another name at once, so a render starting now doesn't find it and reuse it.
  expect(existsSync(join(dir, segment))).toBe(false);
  // A render between the claim and the delete makes its segment again under the same name.
  writeFileSync(join(dir, segment), "new");
  await clearSegments(workspace.ctx, id, files);
  expect(readFileSync(join(dir, segment), "utf8")).toBe("new");
  expect(readdirSync(dir)).toEqual([segment]);
});

it("deletes a claimed render an earlier clear left behind", async () => {
  const dir = workspace.ctx.paths.segments(id);
  writeFileSync(join(dir, ".clearing-" + "c".repeat(64) + ".mp4"), "left");
  writeFileSync(join(dir, "export.mp4"), "not a cached render");
  await clearSegments(workspace.ctx, id, segmentFiles(workspace.ctx, id));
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
  await clearSegments(workspace.ctx, id, segmentFiles(workspace.ctx, id));
  expect(readdirSync(dir)).toEqual([segment + ".flac-192000.mp4.0b5c3c1e-1111-4222-8333-444455556666.part.mp4"]);
});

it("counts and clears a section's own sound, the copy made with it, and the loudness measured for the whole video", async () => {
  const dir = workspace.ctx.paths.segments(id);
  const section = "f".repeat(64);
  const names = [`${section}.mp4`, `section-${section}.m4a`, `${section}.mp4.flac-96000.section-${section}.mp4`, `loudness-${section}.json`];
  for (const name of names) writeFileSync(join(dir, name), "cached");
  const listed = (await storageProjects(workspace.ctx)).find(project => project.id === id)!;
  expect(listed.segments.sort()).toEqual([...names].sort());
  await clearSegments(workspace.ctx, id, segmentFiles(workspace.ctx, id));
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

it("resolves automatic, numeric, and unlimited cache budgets across drive sizes", () => {
  const GB = 1024 ** 3;
  expect(resolveCacheLimitBytes("unlimited", { totalBytes: 500 * GB })).toBeNull();
  expect(resolveCacheLimitBytes(10, { totalBytes: 500 * GB })).toBe(10 * GB);
  expect(resolveCacheLimitBytes(50)).toBe(50 * GB);
  expect(resolveCacheLimitBytes("auto", { totalBytes: 20 * GB })).toBe(AUTO_CACHE_MIN_BYTES);
  expect(resolveCacheLimitBytes("auto", { totalBytes: 200 * GB })).toBe(20 * GB);
  expect(resolveCacheLimitBytes("auto", { totalBytes: 2000 * GB })).toBe(AUTO_CACHE_MAX_BYTES);
  expect(resolveCacheLimitBytes("auto")).toBe(AUTO_CACHE_FALLBACK_BYTES);
});

it("auto-prunes old segments, lossless playback copies, ephemeral playback renders, stale proxies, and archived caches", async () => {
  const ctx = workspace.ctx;
  const nowMs = Date.now();
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const setAge = (path: string, ageMs: number) => utimesSync(path, new Date(nowMs - ageMs), new Date(nowMs - ageMs));
  ctx.db.prepare("UPDATE projects SET head = 'v2' WHERE id = ?").run(id);

  // Active project segments: lossless FLAC & ALAC mixes prune at 7d, ordinary video segments at 14d.
  const segDir = ctx.paths.segments(id);
  const oldFlac = join(segDir, "a".repeat(64) + ".mp4.flac-192000.mp4");
  const freshFlac = join(segDir, "b".repeat(64) + ".mp4.flac-192000.mp4");
  const oldMix = join(segDir, "mix-" + "c".repeat(64) + ".m4a");
  const midVideoSeg = join(segDir, "d".repeat(64) + ".mp4");
  const oldVideoSeg = join(segDir, "e".repeat(64) + ".mp4");
  for (const [file, age] of [
    [oldFlac, 8 * DAY],
    [freshFlac, 6 * DAY],
    [oldMix, 8 * DAY],
    [midVideoSeg, 10 * DAY],
    [oldVideoSeg, 15 * DAY],
  ] as const) {
    writeFileSync(file, "seg");
    setAge(file, age);
  }

  // Active project ephemeral playback renders: non-head prunes at 2h, head prunes at 24h.
  const renDir = ctx.paths.renders(id);
  const oldPlayback = join(renDir, "rnd_playold.mp4");
  const freshHeadPlayback = join(renDir, "rnd_playhead.mp4");
  const staleHeadPlayback = join(renDir, "rnd_playheadold.mp4");
  for (const [file, rid, ver, age] of [
    [oldPlayback, "rnd_playold", "v1", 3 * HOUR],
    [freshHeadPlayback, "rnd_playhead", "v2", 3 * HOUR],
    [staleHeadPlayback, "rnd_playheadold", "v2", 25 * HOUR],
  ] as const) {
    writeFileSync(file, "pb");
    setAge(file, age);
    ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
      .run(rid, id, "k_" + rid, ver, "playback", "done", JSON.stringify({ id: rid, quality: "preview", path: rid + ".mp4" }), new Date(nowMs - age).toISOString());
  }

  // Active project proxies: source-* chunks prune at 3d, full proxies at 30d, orphaned parts-v1-* at 1d,
  // and unused older sibling resolution variants of the same key prune at 1d.
  const prxDir = ctx.paths.proxies(id);
  const oldChunks = join(prxDir, "source-" + "1".repeat(64));
  const freshChunks = join(prxDir, "source-" + "2".repeat(64));
  const oldParts = join(prxDir, "parts-v1-" + "3".repeat(64));
  const oldFullProxy = join(prxDir, "cached-" + "4".repeat(64) + ".mp4");
  const recentFullProxy = join(prxDir, "cached-" + "5".repeat(64) + ".mp4");
  const supersededSibling = join(prxDir, "cached-" + "5".repeat(64) + "-360.mp4");
  mkdirSync(oldChunks, { recursive: true });
  mkdirSync(freshChunks, { recursive: true });
  mkdirSync(oldParts, { recursive: true });
  writeFileSync(join(oldChunks, "v1-480-0.mp4"), "c");
  writeFileSync(join(freshChunks, "v1-480-0.mp4"), "c");
  writeFileSync(join(oldParts, "part.mp4"), "p");
  writeFileSync(oldFullProxy, "p");
  writeFileSync(recentFullProxy, "p");
  writeFileSync(supersededSibling, "small");
  setAge(join(oldChunks, "v1-480-0.mp4"), 4 * DAY);
  setAge(oldChunks, 4 * DAY);
  setAge(join(freshChunks, "v1-480-0.mp4"), 2 * DAY);
  setAge(freshChunks, 2 * DAY);
  setAge(join(oldParts, "part.mp4"), 2 * DAY);
  setAge(oldParts, 2 * DAY);
  setAge(oldFullProxy, 31 * DAY);
  setAge(recentFullProxy, 1 * HOUR);
  setAge(supersededSibling, 2 * DAY);

  // Archived project: tighter retention (1d for segments/renders, 7d for full proxies).
  const archId = ctx.repos.projects.insert(createProject("Archived")).id;
  ctx.paths.ensureProject(archId);
  ctx.db.prepare("UPDATE projects SET archived = 1, head = 'v1' WHERE id = ?").run(archId);
  const archSeg = join(ctx.paths.segments(archId), "f".repeat(64) + ".mp4");
  const archHead = join(ctx.paths.renders(archId), "rnd_archhead.mp4");
  const archOldProxy = join(ctx.paths.proxies(archId), "cached-" + "6".repeat(64) + ".mp4");
  const archFreshProxy = join(ctx.paths.proxies(archId), "cached-" + "7".repeat(64) + ".mp4");
  writeFileSync(archSeg, "a");
  writeFileSync(archHead, "a");
  writeFileSync(archOldProxy, "a");
  writeFileSync(archFreshProxy, "a");
  setAge(archSeg, 2 * DAY);
  setAge(archHead, 2 * DAY);
  setAge(archOldProxy, 8 * DAY);
  setAge(archFreshProxy, 3 * DAY);
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_archhead", archId, "k_arch", "v1", "full", "done", JSON.stringify({ id: "rnd_archhead", quality: "preview", path: "rnd_archhead.mp4" }), new Date(nowMs - 2 * DAY).toISOString());

  await pruneCaches(ctx, { nowMs, freeBytes: 50 * 1024 ** 3 });

  expect(existsSync(oldFlac)).toBe(false);
  expect(existsSync(freshFlac)).toBe(true);
  expect(existsSync(oldMix)).toBe(false);
  expect(existsSync(midVideoSeg)).toBe(true);
  expect(existsSync(oldVideoSeg)).toBe(false);

  expect(existsSync(oldPlayback)).toBe(false);
  expect(existsSync(freshHeadPlayback)).toBe(true);
  expect(existsSync(staleHeadPlayback)).toBe(false);

  expect(existsSync(oldChunks)).toBe(false);
  expect(existsSync(freshChunks)).toBe(true);
  expect(existsSync(oldParts)).toBe(false);
  expect(existsSync(oldFullProxy)).toBe(false);
  expect(existsSync(recentFullProxy)).toBe(true);
  expect(existsSync(supersededSibling)).toBe(false);

  expect(existsSync(archSeg)).toBe(false);
  expect(existsSync(archHead)).toBe(false);
  expect(existsSync(archOldProxy)).toBe(false);
  expect(existsSync(archFreshProxy)).toBe(true);
});

it("enforces the automatic cache budget in priority LRU order without touching trashed originals or warm head previews", async () => {
  const ctx = workspace.ctx;
  const nowMs = Date.now();
  const HOUR = 60 * 60 * 1000;
  ctx.db.prepare("UPDATE projects SET head = 'v2', updated_at = '2026-12-03T12:00:00.000Z' WHERE id = ?").run(id);

  // 1. Archived project (1 KB segment + 1 KB proxy)
  const archId = ctx.repos.projects.insert(createProject("Archived")).id;
  ctx.paths.ensureProject(archId);
  ctx.db.prepare("UPDATE projects SET archived = 1, updated_at = '2026-11-01T00:00:00.000Z' WHERE id = ?").run(archId);
  const archSeg = join(ctx.paths.segments(archId), "1".repeat(64) + ".mp4");
  const archProxy = join(ctx.paths.proxies(archId), "cached-" + "1".repeat(64) + ".mp4");
  writeFileSync(archSeg, Buffer.alloc(1000, 1));
  writeFileSync(archProxy, Buffer.alloc(1000, 1));

  // 2. Trashed project (1 KB original media + 1 KB rebuildable proxy)
  const trashId = ctx.repos.projects.insert(createProject("Trashed")).id;
  ctx.paths.ensureProject(trashId);
  const trashOriginal = join(ctx.paths.media(trashId), "med_orig.mov");
  writeFileSync(trashOriginal, Buffer.alloc(1000, 2));
  ctx.repos.projects.putMedia(trashId, { id: "med_orig", name: "Original", path: "med_orig.mov", kind: "video" }, "ready");
  const trashProxy = join(ctx.paths.proxies(trashId), "cached-" + "2".repeat(64) + ".mp4");
  writeFileSync(trashProxy, Buffer.alloc(1000, 2));
  ctx.repos.projects.softDelete(trashId);

  // 3. Idle non-archived project (1 KB segment)
  const idleId = ctx.repos.projects.insert(createProject("Idle")).id;
  ctx.paths.ensureProject(idleId);
  ctx.db.prepare("UPDATE projects SET updated_at = '2026-11-15T00:00:00.000Z' WHERE id = ?").run(idleId);
  const idleSeg = join(ctx.paths.segments(idleId), "3".repeat(64) + ".mp4");
  writeFileSync(idleSeg, Buffer.alloc(1000, 3));

  // 4. Warm/newest project: old segment (1 KB), newer segment (1 KB), head preview (1 KB), full proxy (1 KB)
  const warmOldSeg = join(ctx.paths.segments(id), "4".repeat(64) + ".mp4");
  const warmNewSeg = join(ctx.paths.segments(id), "5".repeat(64) + ".mp4");
  const warmHead = join(ctx.paths.renders(id), "rnd_warmhead.mp4");
  const warmProxy = join(ctx.paths.proxies(id), "cached-" + "5".repeat(64) + ".mp4");
  writeFileSync(warmOldSeg, Buffer.alloc(1000, 4));
  writeFileSync(warmNewSeg, Buffer.alloc(1000, 5));
  writeFileSync(warmHead, Buffer.alloc(1000, 6));
  writeFileSync(warmProxy, Buffer.alloc(1000, 7));
  utimesSync(warmOldSeg, new Date(nowMs - 5 * HOUR), new Date(nowMs - 5 * HOUR));
  utimesSync(warmNewSeg, new Date(nowMs - 1 * HOUR), new Date(nowMs - 1 * HOUR));
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)")
    .run("rnd_warmhead", id, "k_warmhead", "v2", "full", "done", JSON.stringify({ id: "rnd_warmhead", quality: "preview", path: "rnd_warmhead.mp4" }), new Date(nowMs - 2 * HOUR).toISOString());

  // Total rebuildable cache = 8000 B (excluding trashOriginal). Budget = 3000 B -> evicts archived (2000), trashed cache (1000),
  // idle (1000), and warmOldSeg (1000) = 5000 B freed, leaving warmNewSeg + warmHead + warmProxy (3000 B)!
  const res = await pruneCaches(ctx, { nowMs, freeBytes: 50 * 1024 ** 3, maxCacheBytes: 3000, reason: "cache_limit" });
  expect(res.reclaimedBytes).toBe(5000);
  expect(existsSync(archSeg)).toBe(false);
  expect(existsSync(archProxy)).toBe(false);
  expect(existsSync(trashProxy)).toBe(false);
  expect(existsSync(trashOriginal)).toBe(true);
  expect(ctx.repos.projects.listDeleted().map(p => p.id)).toContain(trashId);
  expect(existsSync(idleSeg)).toBe(false);
  expect(existsSync(warmOldSeg)).toBe(false);
  expect(existsSync(warmNewSeg)).toBe(true);
  expect(existsSync(warmHead)).toBe(true);
  expect(existsSync(warmProxy)).toBe(true);

  // Tighter budget on a scheduled run (500 B) also trims the warm project's remaining segments/renders and proxy chunks before full proxies.
  const warmChunks = join(ctx.paths.proxies(id), "source-" + "8".repeat(64));
  mkdirSync(warmChunks, { recursive: true });
  writeFileSync(join(warmChunks, "v1-480-0.mp4"), Buffer.alloc(1000, 8));
  await pruneCaches(ctx, { nowMs, freeBytes: 50 * 1024 ** 3, maxCacheBytes: 1000, reason: "schedule" });
  expect(existsSync(warmNewSeg)).toBe(false);
  expect(existsSync(warmHead)).toBe(false);
  expect(existsSync(warmChunks)).toBe(false);
  expect(existsSync(warmProxy)).toBe(true);
});

it("persists cacheLimitGb via PATCH /api/settings and exposes effective cacheLimitBytes on GET /api/storage", async () => {
  const headers = { Authorization: `Bearer ${accessToken(workspace.ctx)}`, "Content-Type": "application/json" };
  const initial = await (await workspace.app.request("/api/storage", { headers })).json();
  expect(initial.cacheLimitGb).toBe("auto");
  expect(typeof initial.cacheLimitBytes).toBe("number");
  expect(initial.cacheLimitBytes).toBeGreaterThanOrEqual(AUTO_CACHE_MIN_BYTES);
  expect(initial.cacheLimitBytes).toBeLessThanOrEqual(AUTO_CACHE_MAX_BYTES);

  const updated = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ cacheLimitGb: 25 }),
  });
  expect(updated.status).toBe(200);
  expect((await updated.json()).settings.cacheLimitGb).toBe(25);
  while (workspace.ctx.pending.size) await Promise.allSettled([...workspace.ctx.pending]);

  const after = await (await workspace.app.request("/api/storage", { headers })).json();
  expect(after.cacheLimitGb).toBe(25);
  expect(after.cacheLimitBytes).toBe(25 * 1024 ** 3);

  const unlimited = await workspace.app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ cacheLimitGb: "unlimited" }),
  });
  expect(unlimited.status).toBe(200);
  const afterUnlimited = await (await workspace.app.request("/api/storage", { headers })).json();
  expect(afterUnlimited.cacheLimitGb).toBe("unlimited");
  expect(afterUnlimited.cacheLimitBytes).toBeNull();
});

it("sizes free-space reserves for the library drive", () => {
  const gb = 1024 ** 3;
  expect(cacheLimits(2000 * gb)).toEqual({
    startCleanup: 12 * gb, targetFree: 15 * gb,
    backgroundReserve: 10 * gb, playbackReserve: 4 * gb,
  });
  expect(cacheLimits(50 * gb)).toEqual({
    startCleanup: 6 * gb, targetFree: 7.5 * gb,
    backgroundReserve: 5 * gb, playbackReserve: 2 * gb,
  });
});

it("trims only enough old sections to get under the shared budget, keeping newer work and expensive proxies", async () => {
  const { ctx } = workspace;
  const old = join(ctx.paths.segments(id), "mix-" + "a".repeat(64) + ".m4a");
  const newer = join(ctx.paths.segments(id), "b".repeat(64) + ".mp4");
  const proxy = join(ctx.paths.proxies(id), "cached-" + "c".repeat(64) + ".mp4");
  const fresh = join(ctx.paths.renders(id), "rnd_fresh.mp4");
  for (const file of [old, newer, proxy, fresh]) writeFileSync(file, "1234567890");
  for (const [i, file] of [proxy, old, newer].entries()) utimesSync(file, 0, Date.now() / 1000 - 3600 + i);
  // Make this an older idle project. A whole-project eviction would drop both sections.
  const other = ctx.repos.projects.insert(createProject("Open project")).id;
  const opts = { activeProjectId: other, freeBytes: 100 * 1024 ** 3, maxCacheBytes: 35 };
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 1, reclaimedBytes: 10 });
  expect(existsSync(old)).toBe(false);
  for (const file of [newer, proxy, fresh]) expect(existsSync(file)).toBe(true);
  expect(await pruneCaches(ctx, opts)).toEqual({ removed: 0, reclaimedBytes: 0 });
});

it("counts checkpoint folders and protects open, working and offline projects even under pressure", async () => {
  const { ctx } = workspace;
  const dir = join(ctx.paths.proxies(id), "parts-v1-" + "c".repeat(64) + "-360");
  mkdirSync(join(dir, "encoder"), { recursive: true });
  writeFileSync(join(dir, "encoder", "0.mp4"), "frames");
  const source = join(root, "drive.mov");
  ctx.repos.projects.putMedia(id, { id: "camera", name: "Camera", kind: "video", storage: "linked", path: source }, "ready");
  const trim = () => pruneCaches(ctx, { freeBytes: 0, nowMs: Date.now() + 8 * 86_400_000 });
  expect((await trim()).removed).toBe(0);
  writeFileSync(source, "original");
  const window = new Set([id]);
  ctx.viewedProjects.add(window);
  expect((await trim()).removed).toBe(0);
  window.clear();
  const work = Promise.withResolvers<void>();
  ctx.track(work.promise, id);
  try { expect((await trim()).removed).toBe(0); }
  finally { work.resolve(); }
  expect(await trim()).toEqual({ removed: 1, reclaimedBytes: 6 });
  expect(existsSync(dir)).toBe(false);
  expect(readFileSync(source, "utf8")).toBe("original");
});

it("starts relief before the reserve, ignores unknown files and preserves exports awaiting a save", async () => {
  const { ctx } = workspace;
  const saved = join(ctx.paths.renders(id), "rnd_saving.mp4");
  ctx.db.prepare("INSERT INTO renders VALUES (?,?,?,?,?,?,?,?)").run("rnd_saving", id, "key", "v1", "export", "done",
    JSON.stringify({ path: "rnd_saving.mp4", export: { owner: "window" } }), new Date().toISOString());
  const unknown = join(ctx.paths.proxies(id), "personal.mp4");
  const partial = join(ctx.paths.proxies(id), "med_old.mp4.part.mp4");
  const proxy = join(ctx.paths.proxies(id), "med_old.mp4");
  for (const file of [saved, unknown, partial, proxy]) writeFileSync(file, "data");
  // 11% free on small drives, 11 GiB on large ones.
  const unit = Math.min(1024 ** 3, (await libraryDisk(ctx))!.totalBytes / 100);
  await pruneCaches(ctx, { freeBytes: 11 * unit, reason: "low_disk" });
  expect(existsSync(proxy)).toBe(false);
  for (const file of [saved, unknown, partial]) expect(existsSync(file)).toBe(true);
});

it("revisits a skipped cache after the window leaves and respects a quick reconnect", async () => {
  const { ctx } = workspace;
  const proxy = join(ctx.paths.proxies(id), "med_closed.mp4");
  writeFileSync(proxy, "cache");
  const settings = ctx.settings();
  vi.spyOn(ctx, "settings").mockReturnValue({ ...settings, cacheLimitGb: 1 / 1024 ** 3 });
  const window = new Set<string>();
  ctx.viewedProjects.add(window);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    checkCacheAfterViewing(ctx);
    window.add(id);
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([...ctx.pending]);
    expect(existsSync(proxy)).toBe(true);
    window.clear();
    checkCacheAfterViewing(ctx);
    await vi.advanceTimersByTimeAsync(30_000);
    await Promise.all([...ctx.pending]);
    expect(existsSync(proxy)).toBe(false);
  } finally {
    vi.useRealTimers();
    vi.mocked(ctx.settings).mockRestore();
  }
});
