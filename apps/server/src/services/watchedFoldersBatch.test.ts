import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import * as approvedMedia from "./approvedMedia.js";
import { watchedFolders } from "./watchedFolders.js";

// Keep directory iteration order deterministic across filesystems so mid-import invalidation tests run a -> b -> c.
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return {
    ...fs,
    opendir: async (...args: Parameters<typeof fs.opendir>) => {
      const dir = await fs.opendir(...args);
      const entries = [];
      for await (const entry of dir) entries.push(entry);
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return (async function* () {
        for (const entry of entries) yield entry;
      })() as unknown as Awaited<ReturnType<typeof fs.opendir>>;
    },
  };
});

const BATCH_SEEN_SQL = "SELECT identity, failed_version FROM watched_files WHERE watch_id = ?";
const POINT_SEEN_SQL = "SELECT failed_version FROM watched_files WHERE watch_id = ? AND identity = ?";
const FAILED_GUARD_SQL = "SELECT 1 FROM watched_folders WHERE project_id = ? LIMIT 1";
const PREPARED_SELECT_SQL = "SELECT id, results FROM watched_folders WHERE project_id = ?";

let fixtureDir: string, fixture: string;
let app: ScarletApp, root: string, folder: string, project: string, clock: number;

beforeAll(async () => {
  fixtureDir = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-watch-batch-fixture-")));
  fixture = join(fixtureDir, "tone.wav");
  await ffmpeg(["-f", "lavfi", "-i", "sine=d=0.1", "-ar", "8000", "-y", fixture]);
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
});

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "scarlet-watch-batch-")));
  folder = join(root, "Drops");
  mkdirSync(folder);
  app = createApp({ dataDir: join(root, "library"), skillsSeedDir: join(root, "empty"), env: {}, log() {} });
  clock = Date.now();
  app.ctx.repos.settings.update({ transcription: { provider: "none" }, mediaStorage: "copy" });
  project = app.ctx.repos.projects.insert(createProject("Watched")).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

const drop = (name: string) => copyFileSync(fixture, join(folder, name));
const add = (id = project, dir = folder) => watchedFolders(app.ctx).add(id, dir, new AbortController().signal);
const scan = (advance = 5_000) => watchedFolders(app.ctx).scan(clock += advance);
const media = (id = project) => app.ctx.repos.projects.listMedia(id);

function traceSql(ctx: Ctx) {
  const queries: string[] = [];
  const rawExecs: string[] = [];
  const wrapped = new WeakSet<object>();
  const origPrepare = ctx.db.prepare.bind(ctx.db);
  vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
    const stmt = origPrepare(sql);
    if (!wrapped.has(stmt)) {
      wrapped.add(stmt);
      const origGet = stmt.get.bind(stmt);
      const origAll = stmt.all.bind(stmt);
      const origRun = stmt.run.bind(stmt);
      stmt.get = (...args: unknown[]) => { queries.push(sql); return origGet(...args); };
      stmt.all = (...args: unknown[]) => { queries.push(sql); return origAll(...args); };
      stmt.run = (...args: unknown[]) => { queries.push(sql); return origRun(...args); };
    }
    return stmt;
  });
  const raw = (ctx.db as unknown as { raw: { exec: (sql: string) => void } }).raw;
  const origExec = raw.exec.bind(raw);
  vi.spyOn(raw, "exec").mockImplementation((sql: string) => {
    rawExecs.push(sql);
    return origExec(sql);
  });
  const count = (sql: string) => queries.filter(q => q === sql).length;
  return {
    queries,
    rawExecs,
    clear() { queries.length = 0; rawExecs.length = 0; },
    count,
    watchedFilesSelects: () => queries.filter(q => /^\s*SELECT\b[\s\S]*\bFROM\s+watched_files\b/i.test(q)),
    beginImmediates: () => rawExecs.filter(q => q.trim().toUpperCase() === "BEGIN IMMEDIATE").length,
  };
}

function watchedRowsByName(watchId: string) {
  const rows = app.ctx.db.prepare("SELECT identity, failed_version, imported_version, media_id FROM watched_files WHERE watch_id = ?")
    .all(watchId) as { identity: string; failed_version: string | null; imported_version: string | null; media_id: string | null }[];
  return new Map(rows.map(row => [(JSON.parse(row.imported_version!) as string[])[0]!, row]));
}

it("skips BEGIN IMMEDIATE on failed media.updated when a project has no watched folders, and still runs when it does", async () => {
  const other = app.ctx.repos.projects.insert(createProject("Unwatched")).id;
  const watch = await add();
  drop("take.wav");
  await scan();
  await scan();
  await Promise.all(app.ctx.pending);
  const item = media()[0]!;

  const sql = traceSql(app.ctx);
  app.ctx.bus.publish({ type: "media.updated", projectId: other, media: { ...item, projectId: other, status: "failed" } });
  expect(sql.count(FAILED_GUARD_SQL)).toBe(1);
  expect(sql.count(PREPARED_SELECT_SQL)).toBe(0);
  expect(sql.beginImmediates()).toBe(0);

  sql.clear();
  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...item, status: "failed" } });
  expect(sql.count(FAILED_GUARD_SQL)).toBe(1);
  expect(sql.count(PREPARED_SELECT_SQL)).toBe(1);
  expect(sql.beginImmediates()).toBe(1);
  const row = watchedRowsByName(watch.id).get("take.wav")!;
  expect(row.failed_version).toBe(row.imported_version);
  expect(watchedFolders(app.ctx).list(project, false)[0]?.results[0]?.error).toBeTruthy();
});

it.each(["ingesting", "ready"] as const)("clears failed_version on media.updated with non-failed status %s", async status => {
  const watch = await add();
  drop("take.wav");
  await scan();
  await scan();
  await Promise.all(app.ctx.pending);
  const item = media()[0]!;

  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...item, status: "failed" } });
  expect(watchedRowsByName(watch.id).get("take.wav")?.failed_version).toBeTruthy();
  expect(watchedFolders(app.ctx).list(project, false)[0]?.results[0]?.error).toBeTruthy();

  const updated: string[] = [];
  app.ctx.bus.on("ws", event => { if (event.type === "watched_folders.updated") updated.push(event.projectId); });
  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...item, status } });

  expect(watchedRowsByName(watch.id).get("take.wav")?.failed_version).toBeNull();
  const [result] = watchedFolders(app.ctx).list(project, false)[0]!.results;
  expect(result?.error).toBeUndefined();
  expect(result?.mediaId).toBe(item.id);
  expect(updated).toEqual([project]);
});

it("issues a single watched_files SELECT for 100 files across imported, failed-current, and failed-older rows", async () => {
  for (let i = 0; i < 100; i++) drop(`clip-${String(i).padStart(3, "0")}.wav`);
  const watch = await add();
  const byName = watchedRowsByName(watch.id);
  // 0..59: imported (failed_version = NULL), 60..98: failed matching version, 99: failed older version that retries.
  const markFailed = app.ctx.db.prepare("UPDATE watched_files SET failed_version = ? WHERE watch_id = ? AND identity = ?");
  for (let i = 60; i < 99; i++) {
    const row = byName.get(`clip-${String(i).padStart(3, "0")}.wav`)!;
    markFailed.run(row.imported_version, watch.id, row.identity);
  }
  const retryRow = byName.get("clip-099.wav")!;
  markFailed.run(JSON.stringify(["clip-099.wav", "0", "0", "0"]), watch.id, retryRow.identity);

  const sql = traceSql(app.ctx);
  await scan(65_000);
  expect(sql.watchedFilesSelects()).toEqual([BATCH_SEEN_SQL]);
  expect(sql.count(POINT_SEEN_SQL)).toBe(0);
  expect(media()).toHaveLength(0);

  // Next poll imports the single stale-failed file and leaves the other 99 alone.
  sql.clear();
  await scan(5_000);
  await Promise.all(app.ctx.pending);
  expect(media().map(m => m.name)).toEqual(["clip-099.wav"]);
  // clip-099.wav is last, so seen is not reloaded after import() finishes.
  expect(sql.count(BATCH_SEEN_SQL)).toBe(1);
});

it("issues zero watched_files SELECTs when polling an empty folder", async () => {
  await add();
  const sql = traceSql(app.ctx);
  await scan(65_000);
  const checkCalls = sql.queries.filter(q => q.includes("FROM watched_folders w JOIN projects p") && q.includes("WHERE w.id = ?")).length;
  // 1 in scanAll + 2 in poll confirms the full scan ran past the directoryStamp early return.
  expect(checkCalls).toBe(3);
  expect(sql.watchedFilesSelects()).toEqual([]);
});

it("invalidates cached seen after import() completes, picking up mid-import media.updated and watched_files writes", async () => {
  const watch = await add();
  drop("b.wav");
  await scan();
  await scan();
  await Promise.all(app.ctx.pending);
  const mediaB = media()[0]!;

  // Mark b.wav failed with an older version so poll() treats it as needing retry.
  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...mediaB, status: "failed" } });
  const rowB = watchedRowsByName(watch.id).get("b.wav")!;
  app.ctx.db.prepare("UPDATE watched_files SET failed_version = ? WHERE watch_id = ? AND identity = ?")
    .run(JSON.stringify(["b.wav", "0", "0", "0"]), watch.id, rowB.identity);

  drop("a.wav");
  await scan(65_000);

  const origProbe = app.ctx.render.probeMedia.bind(app.ctx.render);
  const probe = vi.spyOn(app.ctx.render, "probeMedia");
  let fired = false;
  probe.mockImplementation(async (path, signal) => {
    if (!fired) {
      fired = true;
      // Clear b.wav's failed_version while a.wav is mid-import.
      app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...mediaB, status: "ingesting" } });
    }
    return origProbe(path, signal);
  });

  const sql = traceSql(app.ctx);
  await scan(5_000);
  await Promise.all(app.ctx.pending);

  expect(probe).toHaveBeenCalledTimes(1);
  expect(sql.count(BATCH_SEEN_SQL)).toBe(2);
  expect(media().map(m => m.name).sort()).toEqual(["a.wav", "b.wav"]);
  expect(watchedRowsByName(watch.id).get("b.wav")?.failed_version).toBeNull();

  // Also verify an early return from import() (file changed mid-probe) invalidates seen before later files,
  // including when a previously-seen row is deleted from watched_files mid-import (seen -> unseen).
  drop("m.wav");
  await scan(65_000);
  await scan(5_000);
  await Promise.all(app.ctx.pending);
  const rowM = watchedRowsByName(watch.id).get("m.wav")!;
  drop("c.wav");
  drop("d.wav");
  await scan(65_000);
  probe.mockImplementationOnce(async (path, signal) => {
    const result = await origProbe(path, signal);
    appendFileSync(join(folder, "c.wav"), "more");
    app.ctx.db.prepare("DELETE FROM watched_files WHERE watch_id = ? AND identity = ?").run(watch.id, rowM.identity);
    return result;
  });
  sql.clear();
  await scan(5_000);
  await Promise.all(app.ctx.pending);
  // c.wav returns early -> seen invalidated -> reloaded before d.wav -> d.wav imports -> invalidated -> reloaded before m.wav.
  expect(sql.count(BATCH_SEEN_SQL)).toBe(3);
  expect(media().map(m => m.name).sort()).toEqual(["a.wav", "b.wav", "d.wav", "m.wav"]);
  expect(watchedRowsByName(watch.id).has("m.wav")).toBe(false);
  // m.wav became unseen and entered pending during the c.wav scan, so one 5s poll re-records it immediately (without a second quiet interval).
  await scan(5_000);
  await Promise.all(app.ctx.pending);
  expect(watchedRowsByName(watch.id).has("m.wav")).toBe(true);
});

it("invalidates cached seen in finally when import() throws an out-of-disk error", async () => {
  const watch = await add();
  drop("b.wav");
  await scan();
  await scan();
  await Promise.all(app.ctx.pending);
  const mediaB = media()[0]!;

  app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...mediaB, status: "failed" } });
  const rowB = watchedRowsByName(watch.id).get("b.wav")!;
  app.ctx.db.prepare("UPDATE watched_files SET failed_version = ? WHERE watch_id = ? AND identity = ?")
    .run(JSON.stringify(["b.wav", "0", "0", "0"]), watch.id, rowB.identity);

  // Make a.wav larger than b.wav so poll() would still attempt b.wav if it weren't seen.
  drop("a.wav");
  truncateSync(join(folder, "a.wav"), 64 * 1024);
  await scan(65_000);

  const importSpy = vi.spyOn(approvedMedia, "importApprovedMedia").mockImplementationOnce(async () => {
    app.ctx.bus.publish({ type: "media.updated", projectId: project, media: { ...mediaB, status: "ready" } });
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  });

  const sql = traceSql(app.ctx);
  await scan(5_000);

  expect(importSpy).toHaveBeenCalledTimes(1);
  expect(sql.count(BATCH_SEEN_SQL)).toBe(2);
  // prepared() clears the scan entry when b.wav recovers, while poll() still records the full-disk error on the watch.
  expect(watchedFolders(app.ctx).list(project, false)[0]?.error).toMatch(/enough free disk space/);
  expect(watchedRowsByName(watch.id).has("a.wav")).toBe(false);
  expect(watchedRowsByName(watch.id).get("b.wav")?.failed_version).toBeNull();
  expect(media().map(m => m.id)).toEqual([mediaB.id]);
});

it("matches live seen() semantics for null, matching, empty, other, and missing failed_version", async () => {
  for (const name of ["empty.wav", "matching.wav", "null.wav", "other.wav"]) drop(name);
  const watch = await add();
  const byName = watchedRowsByName(watch.id);
  const setFailed = app.ctx.db.prepare("UPDATE watched_files SET failed_version = ? WHERE watch_id = ? AND identity = ?");
  setFailed.run(byName.get("matching.wav")!.imported_version, watch.id, byName.get("matching.wav")!.identity);
  setFailed.run("", watch.id, byName.get("empty.wav")!.identity);
  setFailed.run(JSON.stringify(["other.wav", "0", "0", "0"]), watch.id, byName.get("other.wav")!.identity);
  drop("missing.wav");

  const service = watchedFolders(app.ctx) as unknown as {
    seen: (id: string, file: { identity: string; version: string }) => unknown;
  };
  for (const [name, expected] of [
    ["null.wav", true],
    ["matching.wav", true],
    ["empty.wav", true],
    ["other.wav", false],
  ] as const) {
    const row = byName.get(name)!;
    expect(Boolean(service.seen(watch.id, { identity: row.identity, version: row.imported_version! })), name).toBe(expected);
  }
  expect(Boolean(service.seen(watch.id, { identity: "nonexistent-identity", version: "v1" }))).toBe(false);

  await scan(65_000);
  await scan(5_000);
  await Promise.all(app.ctx.pending);
  expect(media().map(m => m.name).sort()).toEqual(["missing.wav", "other.wav"]);
});
