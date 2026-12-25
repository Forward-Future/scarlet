import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

it("lets go of the backup lock before it returns when there is nothing to copy", async () => {
  // A damaged library stops the engine straight away, and Windows can't remove a file that is still open.
  writeFileSync(file, Buffer.alloc(4096, 42));
  const dir = join(directory, "backups");
  mkdirSync(dir);
  for (const name of [".scarlet-backup.tmp", ".scarlet-backup-small.tmp"]) writeFileSync(join(dir, name), "half a copy");
  const saving = backUpLibrary(file, vi.fn());
  const lock = new DatabaseSync(join(dir, ".scarlet-backup-lock"));
  try { expect(() => lock.exec("BEGIN EXCLUSIVE")).not.toThrow(); } finally { lock.close(); }
  await saving;
  expect(readdirSync(dir)).toEqual([".scarlet-backup-lock"]);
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

describe("a library that is mostly free space", () => {
  const backups = () => join(directory, "backups");
  const saved = () => join(backups(), "scarlet-auto-2026-01-01.db");
  const save = (log = vi.fn()) => backUpLibrary(file, log, new Date(Date.UTC(2026, 0, 1)));

  /** Rows with gaps in their row numbers, as deleted projects leave them, and mostly free pages. */
  function mostlyFree() {
    const db = openDb(file);
    db.exec("CREATE TABLE unindexed(message TEXT)");
    const task = db.prepare("INSERT INTO tasks (id, project_id, kind, agent, state, json, created_at) VALUES (?, 'prj_1', 'edit', 'codex', 'queued', ?, '2026-01-01T00:00:00.000Z')");
    const other = db.prepare("INSERT INTO unindexed VALUES (?)");
    db.transaction(() => {
      // Ids run against the row order, so an order taken from the ids shows.
      for (let i = 0; i < 400; i++) {
        task.run(`tsk_${String(999 - i)}`, JSON.stringify({ id: `tsk_${999 - i}`, text: "deleted words ".repeat(600) }));
        other.run(`row ${i}`);
      }
      db.exec("DELETE FROM tasks WHERE rowid % 40 != 0; DELETE FROM unindexed WHERE rowid % 40 != 0; UPDATE tasks SET json = json_set(json, '$.text', 'kept')");
    })();
    db.close();
  }

  /** Every row with its row number, and what the engine reads from the file's header. */
  function contents(path: string) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const tables = db.prepare("PRAGMA main.table_list").all().filter(t => t.type === "table" && t.name !== "sqlite_schema");
      return {
        version: db.prepare("PRAGMA user_version").get(),
        schema: db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all(),
        rows: tables.map(t => [t.name, db.prepare(`SELECT ${t.wr ? "" : "rowid AS place, "}* FROM "${t.name}"`).all()]).sort(([a], [b]) => String(a).localeCompare(String(b))),
      };
    } finally { db.close(); }
  }
  const pages = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return { all: Number(db.prepare("PRAGMA page_count").get()!.page_count), free: Number(db.prepare("PRAGMA freelist_count").get()!.freelist_count) };
    } finally { db.close(); }
  };

  it("saves a backup without the free space or deleted words, and leaves the library as it was", async () => {
    mostlyFree();
    const before = readFileSync(file);
    expect(before.includes("deleted words")).toBe(true);
    const log = vi.fn();
    await save(log);
    expect(log).not.toHaveBeenCalled();
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(pages(saved()).free).toBe(0);
    expect(statSync(saved()).size).toBeLessThan(before.length / 2);
    expect(readFileSync(saved()).includes("deleted words")).toBe(false);
    if (process.platform !== "win32") expect(statSync(saved()).mode & 0o777).toBe(0o600);
    expect(readdirSync(backups()).sort()).toEqual([".scarlet-backup-lock", "scarlet-auto-2026-01-01.db"]);
    // Row numbers decide the order of requests saved in the same millisecond.
    expect(contents(saved())).toEqual(contents(file));
  });

  it("restores with the same requests in the same order", async () => {
    mostlyFree();
    const queue = (path: string) => {
      const db = openDb(path);
      try { return db.prepare("SELECT id, rowid FROM tasks ORDER BY created_at, rowid").all(); } finally { db.close(); }
    };
    await save();
    const restored = join(directory, "restored", "scarlet.db");
    mkdirSync(join(directory, "restored"));
    copyFileSync(saved(), restored);
    expect(queue(restored)).toEqual(queue(file));
    expect(queue(restored)).toHaveLength(10);
  });

  it("keeps the full checked copy when the smaller one cannot be written", async () => {
    mostlyFree();
    // A folder in the way fails the smaller copy alone, as a full disk would.
    mkdirSync(join(backups(), ".scarlet-backup-small.tmp", "in the way"), { recursive: true });
    const log = vi.fn();
    await save(log);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Keeping the full copy"));
    expect(contents(saved())).toEqual(contents(file));
    expect(statSync(saved()).size).toBe(statSync(file).size);
  });

  it("discards what a killed launch left of the smaller copy", async () => {
    mostlyFree();
    mkdirSync(backups());
    for (const name of [".scarlet-backup.tmp", ".scarlet-backup-small.tmp", ".scarlet-backup-small.tmp-journal"]) writeFileSync(join(backups(), name), "half a copy");
    await save();
    expect(readdirSync(backups()).sort()).toEqual([".scarlet-backup-lock", "scarlet-auto-2026-01-01.db"]);
    expect(contents(saved())).toEqual(contents(file));
  });

  it("copies a library with little free space as it is", async () => {
    interruptedRender();
    // A launch killed partway may have left its smaller copy, and this one doesn't need to make its own.
    mkdirSync(backups());
    writeFileSync(join(backups(), ".scarlet-backup-small.tmp"), "half a copy");
    await save();
    expect(pages(saved())).toEqual(pages(file));
    expect(readdirSync(backups()).sort()).toEqual([".scarlet-backup-lock", "scarlet-auto-2026-01-01.db"]);
  });
});
