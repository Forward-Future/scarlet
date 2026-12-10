import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "./app.js";
import { openDb } from "./db.js";
import { backUpLibrary, libraryDamaged, recoverInterruptedRenders } from "./libraryRecovery.js";

let directory: string, file: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-library-"));
  file = join(directory, "scarlet.db");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function interruptedRender() {
  const db = openDb(file);
  const record = { id: "rnd_1", projectId: "prj_1", key: "cache", version: "v1", kind: "segment",
    state: "queued", createdAt: new Date().toISOString(), quality: "preview", progress: 0 };
  db.prepare("INSERT INTO renders VALUES ('rnd_1', 'prj_1', 'cache', 'v1', 'segment', 'queued', ?, ?)").run(JSON.stringify(record), record.createdAt);
  const page = (db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'renders_key'").get() as { rootpage: number }).rootpage;
  const size = Number(db.pragma("page_size", { simple: true }));
  db.close();
  return (page - 1) * size;
}

it("repairs a stale render index before retrying interrupted work without losing the job", async () => {
  const page = interruptedRender();
  const bytes = readFileSync(file);
  // The stale key cannot be removed when startup cancels the job. SQLite reports SQLITE_CORRUPT.
  const key = bytes.indexOf("cache", page);
  expect(key).toBeGreaterThan(page);
  bytes[key] = "x".charCodeAt(0);
  writeFileSync(file, bytes);
  const log = vi.fn();
  const { ctx } = createApp({ dataDir: directory, log, env: {} });
  try {
    expect(ctx.db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(ctx.repos.renders.get("rnd_1")?.state).toBe("cancelled");
    expect(log.mock.calls.some(([text]) => text.includes("rebuilt render indexes"))).toBe(true);
  } finally { await ctx.close(); }
});

it("backs up the committed library before startup cleanup, including changes still in the write-ahead log", async () => {
  interruptedRender();
  const other = new DatabaseSync(file);
  other.exec("CREATE TABLE marker(message TEXT); INSERT INTO marker VALUES ('saved')");
  const { ctx } = createApp({ dataDir: directory, log: () => {}, env: {}, backgroundCheckpoints: true });
  try {
    expect(ctx.repos.renders.get("rnd_1")?.state).toBe("cancelled");
  } finally {
    await ctx.close();
    other.close();
  }
  const backups = join(directory, "backups");
  const copies = readdirSync(backups).filter(name => name.endsWith(".db"));
  expect(copies).toHaveLength(1);
  const copy = new DatabaseSync(join(backups, copies[0]!), { readOnly: true });
  try {
    expect(copy.prepare("SELECT message FROM marker").get()).toEqual({ message: "saved" });
    expect(copy.prepare("SELECT state FROM renders").get()).toEqual({ state: "queued" });
    expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally { copy.close(); }
});

it("keeps two checked days, skips duplicate launches and never rotates in a corrupt snapshot", async () => {
  const page = interruptedRender();
  const dir = join(directory, "backups");
  const log = vi.fn();
  const save = (day: number) => backUpLibrary(file, log, new Date(Date.UTC(2026, 0, day)));
  await Promise.all([save(1), save(1)]);
  writeFileSync(join(dir, "scarlet-2025-12-12.db"), "editor's copy");
  const copies = () => readdirSync(dir).filter(n => n.startsWith("scarlet-auto-")).sort();
  await save(2);
  await save(3);
  expect(copies()).toEqual(["scarlet-auto-2026-01-02.db", "scarlet-auto-2026-01-03.db"]);
  const bytes = readFileSync(file);
  bytes[page] = 0;
  writeFileSync(file, bytes);
  await save(4);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("Keeping earlier copies"));
  expect(copies()).toEqual(["scarlet-auto-2026-01-02.db", "scarlet-auto-2026-01-03.db"]);
  expect(readFileSync(join(dir, "scarlet-2025-12-12.db"), "utf8")).toBe("editor's copy");
});

it("cleans up a killed backup only once the previous engine releases its lock", async () => {
  interruptedRender();
  const dir = join(directory, "backups");
  mkdirSync(dir);
  const lock = new DatabaseSync(join(dir, ".scarlet-backup-lock"));
  const path = join(dir, ".scarlet-backup.tmp");
  lock.exec("BEGIN EXCLUSIVE");
  try {
    writeFileSync(path, "busy");
    writeFileSync(path + "-journal", "busy");
    await backUpLibrary(file, vi.fn());
    expect(readFileSync(path, "utf8")).toBe("busy");
  } finally { lock.close(); }
  await backUpLibrary(file, vi.fn());
  expect(readdirSync(dir).filter(n => n.includes(".tmp"))).toEqual([]);
  expect(readdirSync(dir).filter(n => n.endsWith(".db"))).toHaveLength(1);
});

it("does not follow a linked backup directory", async () => {
  interruptedRender();
  const outside = join(directory, "other");
  mkdirSync(outside);
  symlinkSync(outside, join(directory, "backups"), "junction");
  await backUpLibrary(file, vi.fn());
  expect(readdirSync(outside)).toEqual([]);
});

it("does not bypass unreadable pages or reinterpret locks and other startup errors as damage", () => {
  const page = interruptedRender();
  const bytes = readFileSync(file);
  bytes[page] = 0;
  writeFileSync(file, bytes);
  const db = openDb(file);
  try {
    const run = vi.fn(() => db.prepare("SELECT rowid FROM renders INDEXED BY renders_key").all());
    expect(() => recoverInterruptedRenders(db, run, vi.fn())).toThrow(/malformed/);
    expect(run).toHaveBeenCalledOnce();
    expect(libraryDamaged(run.mock.results[0]?.value)).toBe(true);
    const busy = Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    expect(() => recoverInterruptedRenders(db, () => { throw busy; }, vi.fn())).toThrow(busy);
    expect(libraryDamaged(busy)).toBe(false);
    expect(libraryDamaged({ code: "ERR_SQLITE_ERROR", errcode: 779 })).toBe(true);
  } finally { db.close(); }
});
