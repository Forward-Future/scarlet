import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { Statement, type Db } from "../db.js";
import { createSkill } from "../services/skills.js";
import { createStyleGuide } from "../services/styleGuides.js";
import type { SharedLibrary } from "./library.js";
import { DeviceLinks } from "./links.js";

interface ScanInternals {
  scan(): unknown;
  readLocals(): unknown;
  note(r: unknown): void;
  save(r: unknown): void;
  record(r: unknown, item?: unknown): void;
  initializedScan: boolean;
  localEditsSinceStart: Set<string>;
}

const internals = (library: SharedLibrary) => library as unknown as ScanInternals;
const rawDb = (db: Db) => (db as unknown as { raw: DatabaseSync }).raw;

let root: string;
let app: ScarletApp;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-library-scan-"));
  app = createApp({ dataDir: root, env: {}, log: () => {} });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

function createLibrary() {
  const links = new DeviceLinks(app.ctx, 0, { name: "MacBook Pro", net: null });
  links.library.stop();
  return links.library;
}

function seedItems(skillCount: number, styleCount: number) {
  const skills = Array.from({ length: skillCount }, (_, i) =>
    createSkill(app.ctx, null, { name: `scan-skill-${i}`, content: `# Skill ${i}\n\nRule v1 (${i}).\n` }));
  const styles = Array.from({ length: styleCount }, (_, i) =>
    createStyleGuide(app.ctx, null, { name: `scan-style-${i}`, description: `Style ${i} v1`, instructions: `Cut cleanly v1 (${i}).` }));
  return { skills, styles };
}

function snapshotTables() {
  return {
    assets: app.ctx.db.prepare("SELECT * FROM linked_assets ORDER BY kind, id").all(),
    formats: app.ctx.db.prepare("SELECT * FROM linked_style_formats ORDER BY id").all(),
  };
}

function trackDb() {
  const raw = rawDb(app.ctx.db);
  const origExec = raw.exec.bind(raw);
  const origRun = Statement.prototype.run;
  const origSavepoint = app.ctx.db.savepoint.bind(app.ctx.db);
  const sql: string[] = [];
  let writeRuns = 0;
  let autocommitWrites = 0;
  vi.spyOn(raw, "exec").mockImplementation((text: string) => {
    sql.push(text.trim());
    return origExec(text);
  });
  vi.spyOn(Statement.prototype, "run").mockImplementation(function (this: Statement, ...params: unknown[]) {
    writeRuns++;
    if (raw.isTransaction !== true) autocommitWrites++;
    return origRun.apply(this, params);
  });
  const savepointSpy = vi.spyOn(app.ctx.db, "savepoint").mockImplementation(origSavepoint);
  return {
    sql,
    savepointSpy,
    origSavepoint,
    get writeRuns() { return writeRuns; },
    get autocommitWrites() { return autocommitWrites; },
  };
}

it("batches an initial scan's writes into one savepoint after readLocals finishes", () => {
  seedItems(3, 2);
  const lib = internals(createLibrary());
  const events: string[] = [];
  const origRead = lib.readLocals.bind(lib);
  vi.spyOn(lib, "readLocals").mockImplementation(() => {
    events.push("readLocals:start");
    const result = origRead();
    events.push("readLocals:end");
    return result;
  });
  const tracker = trackDb();
  tracker.savepointSpy.mockImplementation(fn => {
    events.push("savepoint:start");
    try { return tracker.origSavepoint(fn); }
    finally { events.push("savepoint:end"); }
  });

  lib.scan();

  expect(events).toEqual(["readLocals:start", "readLocals:end", "savepoint:start", "savepoint:end"]);
  expect(tracker.savepointSpy).toHaveBeenCalledTimes(1);
  expect(tracker.sql).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
  expect(tracker.writeRuns).toBe(7);
  expect(tracker.autocommitWrites).toBe(0);
  expect(lib.initializedScan).toBe(true);
  expect(lib.localEditsSinceStart.size).toBe(0);
  const rows = snapshotTables();
  expect(rows.assets).toHaveLength(5);
  expect(rows.formats).toHaveLength(2);
});

it("skips savepoint on steady-state scans and still marks initializedScan", () => {
  const emptyLib = internals(createLibrary());
  const emptyTracker = trackDb();

  emptyLib.scan();

  expect(emptyTracker.savepointSpy).not.toHaveBeenCalled();
  expect(emptyTracker.sql).toEqual([]);
  expect(emptyTracker.writeRuns).toBe(0);
  expect(emptyLib.initializedScan).toBe(true);
  vi.restoreAllMocks();

  seedItems(2, 1);
  const lib = internals(createLibrary());
  lib.scan();
  const tracker = trackDb();

  lib.scan();

  expect(tracker.savepointSpy).not.toHaveBeenCalled();
  expect(tracker.sql).toEqual([]);
  expect(tracker.writeRuns).toBe(0);
  expect(lib.initializedScan).toBe(true);
  expect(lib.localEditsSinceStart.size).toBe(0);
});

it("batches note, save, and record in order inside one savepoint", () => {
  const { skills, styles } = seedItems(2, 1);
  const lib = internals(createLibrary());
  lib.scan();

  // Drop the style format row to trigger a legacy format backfill via note(), update one skill, and delete the other.
  app.ctx.db.prepare("DELETE FROM linked_style_formats WHERE id = ?").run(styles[0]!.id);
  app.ctx.repos.skills.put({ ...skills[0]!, content: "# Skill 0\n\nRule v2.\n", version: 2 });
  app.ctx.db.prepare("DELETE FROM skills WHERE id = ?").run(skills[1]!.id);

  const order: string[] = [];
  const origNote = lib.note.bind(lib);
  const origSave = lib.save.bind(lib);
  const origRecord = lib.record.bind(lib);
  vi.spyOn(lib, "note").mockImplementation(r => { order.push("note"); origNote(r); });
  vi.spyOn(lib, "save").mockImplementation(r => { order.push("save"); origSave(r); });
  vi.spyOn(lib, "record").mockImplementation((r, item) => { order.push("record"); origRecord(r, item); });
  const tracker = trackDb();

  lib.scan();

  expect(tracker.savepointSpy).toHaveBeenCalledTimes(1);
  expect(tracker.sql).toEqual(["BEGIN IMMEDIATE", "COMMIT"]);
  expect(tracker.autocommitWrites).toBe(0);
  // record() calls save() internally to write the tombstone row.
  expect(order).toEqual(["note", "save", "record", "save"]);
  expect([...lib.localEditsSinceStart].sort()).toEqual([`skill/${skills[0]!.id}`, `skill/${skills[1]!.id}`].sort());
});

it("succeeds inside an outer db.transaction via savepoint", () => {
  seedItems(2, 1);
  const lib = internals(createLibrary());
  const tracker = trackDb();

  app.ctx.db.transaction(() => {
    lib.scan();
  }, "immediate")();

  expect(tracker.savepointSpy).toHaveBeenCalledTimes(1);
  expect(tracker.sql).toEqual(["BEGIN IMMEDIATE", "SAVEPOINT part", "RELEASE part", "COMMIT"]);
  expect(tracker.autocommitWrites).toBe(0);
  expect(snapshotTables().assets).toHaveLength(3);
  expect(snapshotTables().formats).toHaveLength(1);
  expect(lib.initializedScan).toBe(true);
});

it("rolls back all writes and leaves scan state untouched when a write fails mid-savepoint", () => {
  const { skills, styles } = seedItems(2, 2);
  const lib = internals(createLibrary());

  // Failure during initial scan: nothing persisted, initializedScan stays false.
  const origSave = lib.save.bind(lib);
  let calls = 0;
  const failInitial = vi.spyOn(lib, "save").mockImplementation(r => {
    if (++calls === 3) throw new Error("disk full");
    origSave(r);
  });

  expect(() => lib.scan()).toThrow("disk full");
  expect(snapshotTables()).toEqual({ assets: [], formats: [] });
  expect(lib.initializedScan).toBe(false);
  expect(lib.localEditsSinceStart.size).toBe(0);

  // Retry succeeds as the initial scan without phantom localEditsSinceStart entries.
  failInitial.mockRestore();
  lib.scan();
  expect(lib.initializedScan).toBe(true);
  expect(lib.localEditsSinceStart.size).toBe(0);
  const committed = snapshotTables();
  expect(committed.assets).toHaveLength(4);
  expect(committed.formats).toHaveLength(2);

  // Failure during a later scan (updates + delete): previous rows intact, localEditsSinceStart untouched.
  app.ctx.repos.skills.put({ ...skills[0]!, content: "# Skill 0\n\nRule v2.\n", version: 2 });
  app.ctx.repos.styleGuides.put({ ...styles[0]!, description: "Style 0 v2" });
  app.ctx.db.prepare("DELETE FROM skills WHERE id = ?").run(skills[1]!.id);
  const failRecord = vi.spyOn(lib, "record").mockImplementation(() => { throw new Error("write failed"); });

  expect(() => lib.scan()).toThrow("write failed");
  expect(snapshotTables()).toEqual(committed);
  expect(lib.localEditsSinceStart.size).toBe(0);

  // Retry commits the pending changes cleanly.
  failRecord.mockRestore();
  lib.scan();
  expect([...lib.localEditsSinceStart].sort()).toEqual([
    `skill/${skills[0]!.id}`,
    `skill/${skills[1]!.id}`,
    `style/${styles[0]!.id}`,
  ].sort());
});
