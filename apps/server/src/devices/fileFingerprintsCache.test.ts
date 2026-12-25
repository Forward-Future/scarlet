import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import type { Db } from "../db.js";
import { defaultVideoFolder, hasFolderMetaTable, listFolderVideos, writeFolderVideoMeta } from "../services/videoFolders.js";
import { inspectLocalFile, quickFingerprint, readCachedFingerprint } from "./fileFingerprints.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

let sandbox: string;
let apps: ScarletApp[];

function makeApp(name: string) {
  const root = join(sandbox, name);
  const homeDir = join(root, "home");
  mkdirSync(homeDir, { recursive: true });
  const app = createApp({
    dataDir: join(root, "data"),
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
    log: () => {},
  });
  apps.push(app);
  return app;
}

function countQueries(db: Db) {
  let fingerprintSelects = 0;
  let fingerprintWrites = 0;
  let sqliteMaster = 0;
  const rawPrepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (/\bFROM\s+file_fingerprints\b/i.test(sql)) fingerprintSelects++;
    if (/\b(?:INSERT|UPDATE)\b[\s\S]*\bfile_fingerprints\b/i.test(sql)) fingerprintWrites++;
    if (/\bsqlite_master\b/i.test(sql)) sqliteMaster++;
    return rawPrepare(sql);
  });
  return {
    rawPrepare,
    reset() {
      fingerprintSelects = 0;
      fingerprintWrites = 0;
      sqliteMaster = 0;
    },
    get fingerprintSelects() { return fingerprintSelects; },
    get fingerprintWrites() { return fingerprintWrites; },
    get sqliteMaster() { return sqliteMaster; },
  };
}

function folderMetaColumns(db: Db): string[] {
  return (db.prepare("PRAGMA table_info(folder_video_meta)").all() as Array<{ name: string }>).map(col => col.name);
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "scarlet-fp-cache-"));
  apps = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps) {
    if (!app.ctx.shutdown.aborted) await app.ctx.close();
  }
  rmSync(sandbox, { recursive: true, force: true });
});

it("skips redundant fingerprint writes and cache re-reads on cache hits without sha256", async () => {
  const { ctx } = makeApp("hit-no-sha");
  const file = join(sandbox, "clip.mp4");
  writeFileSync(file, "hello fingerprint cache");

  const first = await inspectLocalFile(ctx, file);
  expect("sha256" in first).toBe(false);

  const counts = countQueries(ctx.db);
  const second = await inspectLocalFile(ctx, file);

  expect(second).toEqual(first);
  expect("sha256" in second).toBe(false);
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(0);
});

it("skips redundant fingerprint writes on cache hits with matching or invalid knownSha256", async () => {
  const { ctx } = makeApp("hit-same-sha");
  const file = join(sandbox, "clip.mp4");
  writeFileSync(file, "hello cached sha256");

  const first = await inspectLocalFile(ctx, file, { knownSha256: HASH_A });
  expect(first.sha256).toBe(HASH_A);

  const counts = countQueries(ctx.db);

  expect(await inspectLocalFile(ctx, file)).toEqual(first);
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(0);

  counts.reset();
  expect(await inspectLocalFile(ctx, file, { knownSha256: HASH_A })).toEqual(first);
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(0);

  counts.reset();
  expect(await inspectLocalFile(ctx, file, { knownSha256: "not-a-valid-sha256" })).toEqual(first);
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(0);
});

it("skips rewriting a cached row within 1 ms stamp rounding and leaves malformed stored sha256 untouched", async () => {
  const { ctx } = makeApp("hit-rounding");
  const file = join(sandbox, "rounded.mp4");
  writeFileSync(file, "rounding tolerance");
  const realPath = await realpath(file);
  const info = statSync(realPath);

  // Initialize table via a normal lookup.
  expect(readCachedFingerprint(ctx, realPath, info)).toBeUndefined();
  const storedMtime = info.mtimeMs - 0.5;
  const storedCtime = info.ctimeMs + 0.5;
  ctx.db.prepare(
    "INSERT INTO file_fingerprints (path, size, mtime_ms, ctime_ms, quick_hash, sha256) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(realPath, info.size, storedMtime, storedCtime, "cached-quick-hash", "malformed");

  const counts = countQueries(ctx.db);
  const result = await inspectLocalFile(ctx, file);

  expect(result).toEqual({
    realPath,
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    quickHash: "cached-quick-hash",
  });
  expect("sha256" in result).toBe(false);
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(0);

  const row = counts.rawPrepare("SELECT mtime_ms, ctime_ms, sha256 FROM file_fingerprints WHERE path = ?").get(realPath) as {
    mtime_ms: number;
    ctime_ms: number;
    sha256: string | null;
  };
  expect(row).toEqual({ mtime_ms: storedMtime, ctime_ms: storedCtime, sha256: "malformed" });
});

it("persists sha256 on a cache hit when discovered from folder_video_meta or supplied via knownSha256", async () => {
  const { ctx } = makeApp("hit-new-sha");
  const fromFolder = join(sandbox, "from-folder.mp4");
  const fromCaller = join(sandbox, "from-caller.mp4");
  writeFileSync(fromFolder, "folder hash bytes");
  writeFileSync(fromCaller, "caller hash bytes");

  const folderSeed = await inspectLocalFile(ctx, fromFolder);
  writeFolderVideoMeta(ctx, folderSeed.realPath, folderSeed.size, folderSeed.mtimeMs, {
    ctimeMs: folderSeed.ctimeMs,
    hash: HASH_A,
  });

  const counts = countQueries(ctx.db);
  const discovered = await inspectLocalFile(ctx, fromFolder);
  expect(discovered).toEqual({ ...folderSeed, sha256: HASH_A });
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(1);
  expect(readCachedFingerprint(ctx, folderSeed.realPath, folderSeed)?.sha256).toBe(HASH_A);

  const callerSeed = await inspectLocalFile(ctx, fromCaller);
  counts.reset();
  const added = await inspectLocalFile(ctx, fromCaller, { knownSha256: HASH_A });
  expect(added).toEqual({ ...callerSeed, sha256: HASH_A });
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(1);
  expect(readCachedFingerprint(ctx, callerSeed.realPath, callerSeed)?.sha256).toBe(HASH_A);

  counts.reset();
  const replaced = await inspectLocalFile(ctx, fromCaller, { knownSha256: HASH_B });
  expect(replaced).toEqual({ ...callerSeed, sha256: HASH_B });
  expect(counts.fingerprintSelects).toBe(1);
  expect(counts.fingerprintWrites).toBe(1);
  expect(readCachedFingerprint(ctx, callerSeed.realPath, callerSeed)?.sha256).toBe(HASH_B);
});

it("still re-checks and writes file_fingerprints on a cache miss, picking up concurrent sha256 inserts", async () => {
  const { ctx } = makeApp("miss");
  const plain = join(sandbox, "plain-miss.mp4");
  const raced = join(sandbox, "raced-miss.mp4");
  writeFileSync(plain, "plain miss bytes");
  writeFileSync(raced, "raced miss bytes");
  const racedQuick = await quickFingerprint(raced);

  const counts = countQueries(ctx.db);
  const plainResult = await inspectLocalFile(ctx, plain);
  expect("sha256" in plainResult).toBe(false);
  expect(counts.fingerprintSelects).toBe(2);
  expect(counts.fingerprintWrites).toBe(1);
  expect(readCachedFingerprint(ctx, plainResult.realPath, plainResult)?.quickHash).toBe(plainResult.quickHash);

  counts.reset();
  const selectStmt = counts.rawPrepare(
    "SELECT size, mtime_ms, ctime_ms, quick_hash, sha256 FROM file_fingerprints WHERE path = ?",
  );
  const originalGet = selectStmt.get.bind(selectStmt);
  vi.spyOn(selectStmt, "get").mockImplementationOnce((...params: unknown[]) => {
    const first = originalGet(...params);
    // Simulate a concurrent writer populating sha256 while quickFingerprint runs.
    counts.rawPrepare(
      "INSERT INTO file_fingerprints (path, size, mtime_ms, ctime_ms, quick_hash, sha256) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(racedQuick.realPath, racedQuick.size, racedQuick.mtimeMs, racedQuick.ctimeMs, racedQuick.quickHash, HASH_A);
    return first;
  });

  const racedResult = await inspectLocalFile(ctx, raced);
  expect(racedResult.sha256).toBe(HASH_A);
  expect(counts.fingerprintSelects).toBe(2);
  expect(counts.fingerprintWrites).toBe(1);
  expect(readCachedFingerprint(ctx, racedQuick.realPath, racedQuick)?.sha256).toBe(HASH_A);
});

it("memoizes positive hasFolderMetaTable checks without caching absence or skipping legacy migrations", async () => {
  const { ctx } = makeApp("meta-presence");
  const counts = countQueries(ctx.db);

  expect(hasFolderMetaTable(ctx)).toBe(false);
  expect(hasFolderMetaTable(ctx)).toBe(false);
  expect(counts.sqliteMaster).toBe(2);

  ctx.db.exec(`CREATE TABLE folder_video_meta (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    ctime_ms REAL,
    duration REAL,
    hash TEXT
  )`);
  counts.reset();

  expect(hasFolderMetaTable(ctx)).toBe(true);
  expect(hasFolderMetaTable(ctx)).toBe(true);
  expect(hasFolderMetaTable(ctx)).toBe(true);
  expect(counts.sqliteMaster).toBe(1);

  const ensured = makeApp("meta-ensured").ctx;
  writeFolderVideoMeta(ensured, "/tmp/example.mp4", 10, 1000, { ctimeMs: 1000, duration: 5 });
  const ensuredCounts = countQueries(ensured.db);
  expect(hasFolderMetaTable(ensured)).toBe(true);
  expect(hasFolderMetaTable(ensured)).toBe(true);
  expect(ensuredCounts.sqliteMaster).toBe(0);

  const legacyWrite = makeApp("meta-legacy-write").ctx;
  legacyWrite.db.exec(`CREATE TABLE folder_video_meta (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    duration REAL,
    hash TEXT
  )`);
  const legacyWriteCounts = countQueries(legacyWrite.db);
  expect(hasFolderMetaTable(legacyWrite)).toBe(true);
  expect(hasFolderMetaTable(legacyWrite)).toBe(true);
  expect(legacyWriteCounts.sqliteMaster).toBe(1);
  expect(folderMetaColumns(legacyWrite.db)).not.toContain("ctime_ms");

  writeFolderVideoMeta(legacyWrite, "/tmp/legacy.mp4", 42, 2000, { ctimeMs: 2500, duration: 3 });
  expect(folderMetaColumns(legacyWrite.db)).toContain("ctime_ms");
  const written = legacyWriteCounts.rawPrepare("SELECT ctime_ms FROM folder_video_meta WHERE path = ?").get("/tmp/legacy.mp4") as {
    ctime_ms: number | null;
  };
  expect(written.ctime_ms).toBe(2500);

  const legacyRead = makeApp("meta-legacy-read").ctx;
  const videoDir = defaultVideoFolder(legacyRead);
  mkdirSync(videoDir, { recursive: true });
  const clip = join(videoDir, "legacy.mp4");
  writeFileSync(clip, "legacy video bytes");
  const clipReal = await realpath(clip);
  const clipInfo = statSync(clipReal);
  legacyRead.db.exec(`CREATE TABLE folder_video_meta (
    path TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    mtime_ms REAL NOT NULL,
    duration REAL,
    hash TEXT
  )`);
  legacyRead.db.prepare(
    "INSERT INTO folder_video_meta (path, size, mtime_ms, duration, hash) VALUES (?, ?, ?, ?, ?)",
  ).run(clipReal, clipInfo.size, clipInfo.mtimeMs, 12, null);

  expect(hasFolderMetaTable(legacyRead)).toBe(true);
  expect(folderMetaColumns(legacyRead.db)).not.toContain("ctime_ms");

  const listed = await listFolderVideos(legacyRead, { probeMissing: false });
  expect(folderMetaColumns(legacyRead.db)).toContain("ctime_ms");
  expect(listed).toEqual([expect.objectContaining({ name: "legacy.mp4", duration: 12 })]);
});
