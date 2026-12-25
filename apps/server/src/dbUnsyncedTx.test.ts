import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type Db, openDb } from "./db.js";

let directory: string;
let db: Db;
let reader: Db;

const syncLevel = (conn: Db = db) => conn.pragma("synchronous", { simple: true });
const labels = (conn: Db = db) =>
  (conn.prepare("SELECT label FROM items ORDER BY id").all() as Array<{ label: string }>).map(row => row.label);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-db-unsynced-tx-"));
  const file = join(directory, "library.db");
  db = openDb(file);
  reader = openDb(file);
  db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(syncLevel()).toBe(2);
});

afterEach(() => {
  vi.restoreAllMocks();
  reader.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

it.each(["immediate", "deferred"] as const)("runs %s unsynced transactions at NORMAL and restores FULL before afterCommit", mode => {
  const insert = db.prepare("INSERT INTO items (label) VALUES (?)");
  const seen: { inFn?: unknown; inAfterCommit?: unknown; inAfterCommitWrite?: unknown } = {};

  const save = db.transaction((label: string) => {
    seen.inFn = syncLevel();
    insert.run(label);
    db.afterCommit(() => {
      seen.inAfterCommit = syncLevel();
      insert.run(`${label}-effect`);
      seen.inAfterCommitWrite = syncLevel();
    });
    return `${label}:ok`;
  }, mode, { unsynced: true });

  expect(save(mode)).toBe(`${mode}:ok`);
  expect(seen).toEqual({ inFn: 1, inAfterCommit: 2, inAfterCommitWrite: 2 });
  expect(syncLevel()).toBe(2);
  expect(labels(reader)).toEqual([mode, `${mode}-effect`]);
});

it("restores FULL, rolls back, and skips afterCommit when fn throws or COMMIT fails", () => {
  const insert = db.prepare("INSERT INTO items (label) VALUES (?)");
  const ran: string[] = [];

  expect(() => db.transaction(() => {
    expect(syncLevel()).toBe(1);
    insert.run("rolled-back");
    db.afterCommit(() => ran.push("should-not-run"));
    throw new Error("boom");
  }, "immediate", { unsynced: true })()).toThrow("boom");

  expect(syncLevel()).toBe(2);
  expect(db.inTransaction).toBe(false);
  expect(labels()).toEqual([]);
  expect(ran).toEqual([]);

  // Deferred FK failure happens during COMMIT itself.
  db.exec("CREATE TABLE refs (item_id INTEGER NOT NULL REFERENCES items(id) DEFERRABLE INITIALLY DEFERRED)");
  expect(() => db.transaction(() => {
    expect(syncLevel()).toBe(1);
    insert.run("staged");
    db.prepare("INSERT INTO refs (item_id) VALUES (?)").run(999_999);
    db.afterCommit(() => ran.push("commit-failed"));
  }, "immediate", { unsynced: true })()).toThrow(/FOREIGN KEY/i);

  expect(syncLevel()).toBe(2);
  expect(db.inTransaction).toBe(false);
  expect(labels()).toEqual([]);
  expect(ran).toEqual([]);
});

it("preserves an outer unsynced block until that block ends", () => {
  const insert = db.prepare("INSERT INTO items (label) VALUES (?)");
  const seen: { inFn?: unknown; inAfterCommit?: unknown; afterTx?: unknown } = {};

  db.unsynced(() => {
    db.transaction(() => {
      seen.inFn = syncLevel();
      insert.run("nested");
      db.afterCommit(() => { seen.inAfterCommit = syncLevel(); });
    }, "immediate", { unsynced: true })();
    seen.afterTx = syncLevel();
  });

  expect(seen).toEqual({ inFn: 1, inAfterCommit: 1, afterTx: 1 });
  expect(syncLevel()).toBe(2);
  expect(labels(reader)).toEqual(["nested"]);
});

it("does not touch PRAGMA synchronous when unsynced is omitted or false", () => {
  const insert = db.prepare("INSERT INTO items (label) VALUES (?)");
  const pragmaSpy = vi.spyOn(db, "pragma");

  db.transaction(() => { insert.run("default"); }, "immediate")();
  db.transaction(() => { insert.run("explicit-false"); }, "immediate", { unsynced: false })();

  expect(pragmaSpy).not.toHaveBeenCalled();
  expect(syncLevel()).toBe(2);
  expect(labels(reader)).toEqual(["default", "explicit-false"]);
});

it("does not touch PRAGMA synchronous when called while already in a transaction", () => {
  const pragmaSpy = vi.spyOn(db, "pragma");
  const insert = db.prepare("INSERT INTO items (label) VALUES (?)");

  db.transaction(() => {
    insert.run("outer");
    expect(() => db.transaction(() => {
      insert.run("inner");
    }, "deferred", { unsynced: true })()).toThrow(/transaction within a transaction/i);
    expect(db.inTransaction).toBe(true);
  }, "immediate")();

  expect(pragmaSpy).not.toHaveBeenCalled();
  expect(syncLevel()).toBe(2);
  expect(labels(reader)).toEqual(["outer"]);
});
