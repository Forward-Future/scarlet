import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { ACTIVE_TTL_MS, IDLE_TTL_MS, invalidateProjectSize, measureProjectSize, withProjectSizes } from "./projectSize.js";
import { clearClaimedCache, claimProjectCache } from "./storage.js";

const reads = vi.hoisted(() => ({ active: 0, peak: 0 }));
vi.mock("node:fs/promises", async real => {
  const fs = await real<typeof import("node:fs/promises")>();
  return { ...fs, lstat: async (...args: Parameters<typeof fs.lstat>) => {
    const path = String(args[0]);
    if (!path.endsWith(".batch")) return fs.lstat(...args);
    reads.peak = Math.max(reads.peak, ++reads.active);
    try {
      if (path.endsWith("gone.batch")) throw Object.assign(new Error("removed"), { code: "ENOENT" });
      return await fs.lstat(...args);
    } finally { reads.active--; }
  } };
});

let root: string;
let workspace: ScarletApp;
let projectId: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-project-size-test-"));
  workspace = createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log: () => {} });
  projectId = workspace.ctx.repos.projects.insert(createProject("Size fixture")).id;
  workspace.ctx.paths.ensureProject(projectId);
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("measures project media, assets, and nested cache directories separately while skipping symlinks and clearing leftovers", async () => {
  const { ctx } = workspace;
  const mediaFile = join(ctx.paths.media(projectId), "clip.mp4");
  writeFileSync(mediaFile, Buffer.alloc(10_000));
  const graphicsDir = join(ctx.paths.graphics(projectId), "gfx_1");
  mkdirSync(graphicsDir, { recursive: true });
  writeFileSync(join(graphicsDir, "index.html"), Buffer.alloc(500));

  const proxyChunkDir = join(ctx.paths.proxies(projectId), "parts-v1-" + "a".repeat(64));
  mkdirSync(proxyChunkDir, { recursive: true });
  writeFileSync(join(proxyChunkDir, "chunk-000.mp4"), Buffer.alloc(4_000));
  writeFileSync(join(ctx.paths.segments(projectId), "b".repeat(64) + ".mp4"), Buffer.alloc(2_500));
  writeFileSync(join(ctx.paths.renders(projectId), "rnd_1.mp4"), Buffer.alloc(1_500));
  writeFileSync(join(ctx.paths.waveforms(projectId), "clip.bin"), Buffer.alloc(300));

  // Files being cleared and symlinks outside the project must not be counted.
  writeFileSync(join(ctx.paths.segments(projectId), ".clearing-" + "c".repeat(64) + ".mp4"), Buffer.alloc(9_000));
  const outsideDir = join(root, "outside-dir");
  mkdirSync(outsideDir, { recursive: true });
  const outside = join(outsideDir, "outside-secret.bin");
  writeFileSync(outside, Buffer.alloc(50_000));
  if (process.platform !== "win32") {
    symlinkSync(outside, join(ctx.paths.media(projectId), "symlinked.bin"));
  }
  symlinkSync(outsideDir, join(ctx.paths.media(projectId), "linked-dir"), "junction");

  expect(await measureProjectSize(ctx, projectId)).toEqual({
    sizeBytes: 10_000 + 500 + 4_000 + 2_500 + 1_500 + 300,
    cacheBytes: 4_000 + 2_500 + 1_500 + 300,
  });
});

it("deduplicates hardlinks within a project while still counting a hardlink shared with an external file once", async () => {
  const { ctx } = workspace;
  const externalOriginal = join(root, "camera-original.mov");
  writeFileSync(externalOriginal, Buffer.alloc(8_192));
  const copyA = join(ctx.paths.media(projectId), "copy-a.mov");
  const copyB = join(ctx.paths.media(projectId), "copy-b.mov");
  linkSync(externalOriginal, copyA);
  linkSync(externalOriginal, copyB);

  expect(await measureProjectSize(ctx, projectId)).toEqual({
    sizeBytes: 8_192,
    cacheBytes: 0,
  });
});

it("overlaps file reads within a project and bounds them across concurrent scans, even when a file disappears", async () => {
  const { ctx } = workspace;
  const folder = ctx.paths.segments(projectId);
  for (let i = 0; i < 19; i++) writeFileSync(join(folder, i + ".batch"), Buffer.alloc(7));
  writeFileSync(join(folder, "gone.batch"), Buffer.alloc(123));
  reads.peak = 0;
  const expected = { sizeBytes: 19 * 7, cacheBytes: 19 * 7 };
  expect(await measureProjectSize(ctx, projectId)).toEqual(expected);
  expect(reads.peak).toBeGreaterThan(1);
  expect(reads.peak).toBeLessThanOrEqual(6);
  const scans = await Promise.all(Array.from({ length: 8 }, () => measureProjectSize(ctx, projectId)));
  for (const scan of scans) expect(scan).toEqual(expected);
  expect(reads.peak).toBeLessThanOrEqual(18);
  expect(reads.active).toBe(0);
});

it("counts a hardlink as source media even when cache copies occur across batches and nested folders", async () => {
  const { ctx } = workspace;
  const original = join(ctx.paths.media(projectId), "take.mov");
  writeFileSync(original, Buffer.alloc(700));
  const segments = ctx.paths.segments(projectId);
  for (let i = 0; i < 13; i++) linkSync(original, join(segments, i + ".mp4"));
  const nested = join(segments, "nested");
  mkdirSync(nested);
  linkSync(original, join(nested, "copy.mp4"));
  writeFileSync(join(nested, "other.mp4"), Buffer.alloc(100));
  expect(await measureProjectSize(ctx, projectId)).toEqual({ sizeBytes: 800, cacheBytes: 100 });
});

it("includes linked external media using recorded fingerprint size, falling back to disk stat without double-counting", async () => {
  const { ctx } = workspace;
  const unstamped = join(root, "linked-unstamped.mp4");
  writeFileSync(unstamped, Buffer.alloc(6_000));
  const missingLinked = join(root, "missing-drive-clip.mov");

  // Stamped linked file counts even if its drive is disconnected (zero disk I/O).
  ctx.repos.projects.putMedia(projectId, {
    id: "med_stamped",
    name: "Stamped.mov",
    kind: "video",
    path: join(root, "offline-external-drive", "Stamped.mov"),
    storage: "linked",
    fingerprintStamp: { size: 25_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  // Duplicate reference to the same linked path is counted only once.
  ctx.repos.projects.putMedia(projectId, {
    id: "med_stamped_dup",
    name: "Stamped dup.mov",
    kind: "video",
    path: join(root, "offline-external-drive", "Stamped.mov"),
    storage: "linked",
    fingerprintStamp: { size: 25_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  // Unstamped linked file falls back to stat().
  ctx.repos.projects.putMedia(projectId, {
    id: "med_unstamped",
    name: "Unstamped.mp4",
    kind: "video",
    path: unstamped,
    storage: "linked",
  }, "ready");
  // Missing unstamped linked file is skipped cleanly without throwing.
  ctx.repos.projects.putMedia(projectId, {
    id: "med_missing",
    name: "Missing.mov",
    kind: "video",
    path: missingLinked,
    storage: "linked",
  }, "ready");

  expect(await measureProjectSize(ctx, projectId)).toEqual({
    sizeBytes: 31_000,
    cacheBytes: 0,
  });
});

it("caches size measurements briefly and refreshes on media/update changes or storage cache cleanup", async () => {
  const { ctx } = workspace;
  const seg = "d".repeat(64) + ".mp4";
  writeFileSync(join(ctx.paths.media(projectId), "a.mp4"), Buffer.alloc(4_000));
  writeFileSync(join(ctx.paths.segments(projectId), seg), Buffer.alloc(3_000));

  const first = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(first[0]).toMatchObject({ sizeBytes: 7_000, cacheBytes: 3_000 });

  // Disk write without metadata change hits the warm cache inside the TTL.
  writeFileSync(join(ctx.paths.renders(projectId), "rnd_late.mp4"), Buffer.alloc(2_000));
  const cached = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(cached[0]).toMatchObject({ sizeBytes: 7_000, cacheBytes: 3_000 });

  // Clearing cached files via storage cleanup invalidates immediately.
  const claimed = claimProjectCache(ctx, projectId, ["segments"]);
  await clearClaimedCache(ctx, projectId, claimed);
  const afterClear = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(afterClear[0]).toMatchObject({ sizeBytes: 6_000, cacheBytes: 2_000 });

  // Explicit invalidation also refreshes immediately.
  writeFileSync(join(ctx.paths.media(projectId), "b.mp4"), Buffer.alloc(1_000));
  invalidateProjectSize(ctx, projectId);
  const afterInvalidate = await withProjectSizes(ctx, ctx.repos.projects.summaries());
  expect(afterInvalidate[0]).toMatchObject({ sizeBytes: 7_000, cacheBytes: 2_000 });
});

it("returns expired totals immediately, shares one refresh and never revives a cleared total", async () => {
  const { ctx } = workspace;
  const summaries = ctx.repos.projects.summaries();
  const file = join(ctx.paths.media(projectId), "clip.mp4");
  const library = async () => (await withProjectSizes(ctx, summaries, "library"))[0]!.sizeBytes;
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    writeFileSync(file, Buffer.alloc(50));
    expect(await library()).toBe(50);
    writeFileSync(file, Buffer.alloc(80));
    now.mockReturnValue(Date.now() + IDLE_TTL_MS + 1_000);
    const before = new Set(ctx.pending);
    expect(await Promise.all([library(), library()])).toEqual([50, 50]);
    const work = [...ctx.pending].filter(job => !before.has(job));
    expect(work).toHaveLength(1);
    await Promise.all(work);
    expect(await library()).toBe(80);

    now.mockReturnValue(Date.now() + IDLE_TTL_MS + 1_000);
    expect(await library()).toBe(80);
    invalidateProjectSize(ctx, projectId);
    writeFileSync(file, Buffer.alloc(100));
    expect(await library()).toBe(100);
    await Promise.all([...ctx.pending].filter(job => !before.has(job)));
    expect(await library()).toBe(100);
  } finally { now.mockRestore(); }
});

it("measures newly linked media even while a library refresh is scanning the previous revision", async () => {
  const { ctx } = workspace;
  const summaries = ctx.repos.projects.summaries();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    expect((await withProjectSizes(ctx, summaries, "library"))[0]?.sizeBytes).toBe(0);
    now.mockReturnValue(Date.now() + IDLE_TTL_MS + 1_000);
    await withProjectSizes(ctx, summaries, "library");
    // The refresh has read linked media and yielded for its first filesystem operation.
    await new Promise<void>(resolve => setImmediate(resolve));
    ctx.repos.projects.putMedia(projectId, {
      id: "med_new",
      name: "New.mov",
      kind: "video",
      path: join(root, "New.mov"),
      storage: "linked",
      fingerprintStamp: { size: 20_000, mtimeMs: 1, ctimeMs: 1 },
    }, "ready");
    const updated = ctx.repos.projects.summaries();
    expect((await withProjectSizes(ctx, updated))[0]).toMatchObject({ mediaCount: 1, sizeBytes: 20_000 });
    expect((await withProjectSizes(ctx, updated, "library"))[0]?.sizeBytes).toBe(20_000);
  } finally { now.mockRestore(); }
});

it("filters linked-media lookups to stale projects while still counting soft-removed linked files", async () => {
  const { ctx } = workspace;
  const staleB = ctx.repos.projects.insert(createProject("Stale B")).id;
  const freshC = ctx.repos.projects.insert(createProject("Fresh C")).id;
  ctx.paths.ensureProject(staleB);
  ctx.paths.ensureProject(freshC);

  ctx.repos.projects.putMedia(projectId, {
    id: "med_a_active", name: "A.mov", kind: "video", path: join(root, "offline", "A.mov"),
    storage: "linked", fingerprintStamp: { size: 1_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  ctx.repos.projects.putMedia(projectId, {
    id: "med_a_removed", name: "A-removed.mov", kind: "video", path: join(root, "offline", "A-removed.mov"),
    storage: "linked", fingerprintStamp: { size: 2_500, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  ctx.db.prepare("UPDATE media SET removed_at = ? WHERE id = 'med_a_removed'").run(new Date().toISOString());
  ctx.repos.projects.putMedia(staleB, {
    id: "med_b", name: "B.mov", kind: "video", path: join(root, "offline", "B.mov"),
    storage: "linked", fingerprintStamp: { size: 4_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");
  ctx.repos.projects.putMedia(freshC, {
    id: "med_c", name: "C.mov", kind: "video", path: join(root, "offline", "C.mov"),
    storage: "linked", fingerprintStamp: { size: 9_000, mtimeMs: 1, ctimeMs: 1 },
  }, "ready");

  const summaries = ctx.repos.projects.summaries();
  await withProjectSizes(ctx, summaries);
  invalidateProjectSize(ctx, projectId);
  invalidateProjectSize(ctx, staleB);

  const origPrepare = ctx.db.prepare.bind(ctx.db);
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const prepareSpy = vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
    const stmt = origPrepare(sql);
    if (!sql.includes("fingerprintStamp.size")) return stmt;
    const origAll = stmt.all.bind(stmt);
    return Object.assign(Object.create(Object.getPrototypeOf(stmt)), stmt, {
      all: (...params: unknown[]) => { queries.push({ sql, params }); return origAll(...params); },
    });
  });

  const measured = await (async () => {
    try { return await withProjectSizes(ctx, summaries); }
    finally { prepareSpy.mockRestore(); }
  })();
  const byId = new Map(measured.map(p => [p.id, p.sizeBytes]));
  expect(byId.get(projectId)).toBe(3_500);
  expect(byId.get(staleB)).toBe(4_000);
  expect(byId.get(freshC)).toBe(9_000);

  expect(queries).toHaveLength(1);
  expect(queries[0]!.sql).toContain("project_id IN (SELECT value FROM json_each(?))");
  expect(queries[0]!.sql).not.toContain("removed_at");
  const queriedIds = JSON.parse(String(queries[0]!.params[0])) as string[];
  expect(queriedIds.sort()).toEqual([projectId, staleB].sort());
  const plan = origPrepare(`EXPLAIN QUERY PLAN ${queries[0]!.sql}`).all(queries[0]!.params[0]) as Array<{ detail: string }>;
  expect(plan.some(row => row.detail.includes("SEARCH media USING INDEX media_project"))).toBe(true);
});

it("keeps idle project sizes cached for 5 minutes while refreshing active projects after 5 seconds", async () => {
  const { ctx } = workspace;
  expect(IDLE_TTL_MS).toBe(5 * 60_000);
  expect(ACTIVE_TTL_MS).toBe(5_000);
  const file = join(ctx.paths.media(projectId), "clip.mp4");
  const [base] = ctx.repos.projects.summaries();
  let clock = Date.now();
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    writeFileSync(file, Buffer.alloc(100));
    expect((await withProjectSizes(ctx, [base!]))[0]?.sizeBytes).toBe(100);

    writeFileSync(file, Buffer.alloc(250));
    clock += 31_000;
    expect((await withProjectSizes(ctx, [base!]))[0]?.sizeBytes).toBe(100);

    clock += IDLE_TTL_MS - 32_000;
    expect((await withProjectSizes(ctx, [base!]))[0]?.sizeBytes).toBe(100);

    clock += 2_000;
    expect((await withProjectSizes(ctx, [base!]))[0]?.sizeBytes).toBe(250);

    const active = { ...base!, activity: [{ kind: "importing" as const, count: 1 }] };
    writeFileSync(file, Buffer.alloc(400));
    clock += ACTIVE_TTL_MS - 1_000;
    expect((await withProjectSizes(ctx, [active]))[0]?.sizeBytes).toBe(250);

    clock += 2_000;
    expect((await withProjectSizes(ctx, [active]))[0]?.sizeBytes).toBe(400);
  } finally { now.mockRestore(); }
});
