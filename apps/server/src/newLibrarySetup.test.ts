import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Db, migrate, openDb } from "./db.js";

const FULL = 2, NORMAL = 1;
let directory: string;

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "scarlet-new-library-")); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const level = (db: DatabaseSync) => Object.values(db.prepare("PRAGMA synchronous").get()!)[0];
/** Everything a library is: its version, its tables, indexes and triggers in order, and every row. */
function contents(file: string) {
  const db = new DatabaseSync(file);
  try {
    const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();
    const rows = schema.filter(s => s.type === "table").map(s => [s.name, db.prepare(`SELECT * FROM "${s.name}"`).all()]);
    return { version: db.prepare("PRAGMA user_version").get(), check: db.prepare("PRAGMA integrity_check").all(), schema, rows };
  } finally { db.close(); }
}

/** Runs `work`, and returns the save setting each saved change was made at. `each` runs after every one of them. */
function saves(work: () => void, each: (db: DatabaseSync) => void = () => {}) {
  const levels: unknown[] = [], exec = DatabaseSync.prototype.exec;
  let inside = false;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (inside || this.isTransaction || !/^\s*(COMMIT|CREATE|ALTER|DROP|UPDATE|INSERT|PRAGMA user_version =)/i.test(sql)) return;
    levels.push(level(this));
    inside = true;
    try { each(this); } finally { inside = false; }
  });
  try { work(); } finally { spy.mockRestore(); }
  return levels;
}

it("waits for the drive once while setting up a new library, at the end, and for every save after that", () => {
  let library!: Db;
  const levels = saves(() => { library = openDb(join(directory, "library.db")); });
  try {
    expect(levels.length).toBeGreaterThan(30);
    expect(levels.slice(0, -1).filter(l => l !== NORMAL)).toEqual([]);
    expect(levels.at(-1)).toBe(FULL);
    expect(library.pragma("synchronous", { simple: true })).toBe(FULL);
  } finally { library.close(); }
});

it("leaves a library as it would be with every step waiting for the drive", () => {
  const relaxed = join(directory, "relaxed.db"), strict = join(directory, "strict.db");
  openDb(relaxed).close();
  vi.spyOn(Db.prototype, "unsynced").mockImplementation(write => write());
  openDb(strict).close();
  expect(contents(relaxed)).toEqual(contents(strict));
});

it.each([
  ["an older version", (db: Db) => migrate(db, 20)],
  ["tables but no version", (db: Db) => db.exec("CREATE TABLE notes (body TEXT)")],
  ["a version but no tables", (db: Db) => db.pragma("user_version = 27")],
])("waits for the drive at every step of a library with %s", (_, prepare) => {
  const file = join(directory, "library.db");
  const old = new Db(file);
  prepare(old);
  old.close();
  const relaxed = vi.spyOn(Db.prototype, "unsynced");
  let library: Db | undefined;
  const levels = saves(() => { try { library = openDb(file); } catch { /* A version with no tables can't be finished. */ } });
  library?.close();
  expect(levels.filter(l => l !== FULL)).toEqual([]);
  expect(relaxed).not.toHaveBeenCalled();
});

it("waits for the drive again after setup stops with an error, and the next start finishes it", () => {
  const file = join(directory, "library.db"), whole = join(directory, "whole.db");
  openDb(whole).close();
  let steps = 0;
  const atClose: unknown[] = [], close = Db.prototype.close;
  vi.spyOn(Db.prototype, "close").mockImplementation(function (this: Db) {
    atClose.push(this.pragma("synchronous", { simple: true }));
    close.call(this);
  });
  expect(() => saves(() => openDb(file), () => { if (++steps === 30) throw new Error("stopped"); })).toThrow("stopped");
  expect(atClose).toEqual([FULL]);
  vi.restoreAllMocks();
  openDb(file).close();
  expect(contents(file)).toEqual(contents(whole));
});

/** A new library's file, and the journal its setup wrote, before any of it was moved into the file. */
function setUp() {
  const file = join(directory, "library.db"), pragma = Db.prototype.pragma;
  vi.spyOn(Db.prototype, "pragma").mockImplementation(function (this: Db, text, opts) {
    const result = pragma.call(this, text, opts);
    if (text === "journal_mode = WAL") pragma.call(this, "wal_autocheckpoint = 0");
    return result;
  });
  const library = openDb(file);
  copyFileSync(file, join(directory, "start.db"));
  const wal = readFileSync(`${file}-wal`);
  library.close();
  vi.restoreAllMocks();
  const frame = 24 + wal.readUInt32BE(8), ends: number[] = [];
  for (let at = 32; at + frame <= wal.length; at += frame) if (wal.readUInt32BE(at + 4)) ends.push(at + frame);
  return { file, wal, frame, ends };
}

// Without waiting, a power cut can leave any first part of the journal, and pages after it that never arrived.
it.each([0, 0.1, 0.4, 0.75, 1])("finishes a new library whose setup lost power %s of the way through", part => {
  const { file, wal, frame, ends } = setUp();
  expect(ends.length).toBeGreaterThan(30);
  const end = ends[Math.round(part * (ends.length - 2))]!;
  // The next save arrived whole except for its last page.
  const damaged = Buffer.from(wal);
  damaged.fill(0, ends[ends.indexOf(end) + 1]! - frame + 24, ends[ends.indexOf(end) + 1]!);
  const cut = join(directory, "cut.db");
  copyFileSync(join(directory, "start.db"), cut);
  writeFileSync(`${cut}-wal`, damaged);
  const library = openDb(cut);
  expect(library.pragma("synchronous", { simple: true })).toBe(FULL);
  library.close();
  expect(contents(cut)).toEqual(contents(file));
});

it.each([1, 12, 40])("lets a second engine open a new library after step %i of the first one's setup", step => {
  const file = join(directory, "library.db"), whole = join(directory, "whole.db");
  openDb(whole).close();
  let steps = 0, other: Db | undefined, first: Db | undefined;
  try {
    saves(() => { first = openDb(file); }, () => {
      if (++steps !== step) return;
      other = openDb(file);
      // The second engine is done, so it can save the editor's work while the first is still setting up.
      expect(other.pragma("synchronous", { simple: true })).toBe(FULL);
      other.prepare("INSERT INTO settings (id, json) VALUES (1, '{}')").run();
    });
    expect(first!.pragma("synchronous", { simple: true })).toBe(FULL);
    expect(first!.prepare("SELECT json FROM settings").all()).toEqual([{ json: "{}" }]);
    first!.exec("DELETE FROM settings");
  } finally { other?.close(); first?.close(); }
  expect(contents(file)).toEqual(contents(whole));
});
