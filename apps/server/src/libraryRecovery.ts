import { lstatSync, mkdirSync, readdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import type { Db } from "./db.js";

/** SQLite's primary result code occupies the low byte, including SQLITE_CORRUPT_INDEX. */
export function libraryDamaged(error: unknown): boolean {
  const { code, errcode } = (error ?? {}) as { code?: string; errcode?: number };
  return code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB" ||
    (code === "ERR_SQLITE_ERROR" && errcode !== undefined && [11, 26].includes(errcode & 255));
}

/** Only derived indexes can be rebuilt without choosing which of the editor's data to keep.
 * No repair if the table itself is unreadable. Recheck before committing, then retry once. */
export function recoverInterruptedRenders(db: Db, recover: () => void, log: (message: string) => void) {
  try { recover(); }
  catch (error) {
    if (!libraryDamaged(error)) throw error;
    try {
      db.transaction(() => {
        if (db.pragma("integrity_check('renders')", { simple: true }) === "ok") throw error;
        db.exec("REINDEX renders");
        if (db.pragma("integrity_check('renders')", { simple: true }) !== "ok") throw error;
      }, "immediate")();
    } catch {
      // Keep the original corruption code even if the repair itself ran out of space or hit a lock.
      throw error;
    }
    log("[db] rebuilt render indexes after interrupted work");
    recover();
  }
}

// Integrity checks read every page and index. Keep them off the engine thread, including in the bundled engine.
function inWorker(work: string, workerData: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { DatabaseSync } = require("node:sqlite");
      const { workerData } = require("node:worker_threads");
      ${work}
    `, { eval: true, workerData });
    worker.once("error", reject);
    worker.once("exit", code => code ? reject(new Error("Backup check stopped")) : resolve());
  });
}

const verifyCopy = (file: string) => inWorker(`
  const db = new DatabaseSync(workerData);
  try {
    db.exec("PRAGMA journal_mode=DELETE");
    if (db.prepare("PRAGMA integrity_check(1)").get().integrity_check !== "ok") throw Error("Failed integrity check");
  } finally { db.close(); }
`, file);

/** Write what `from` holds to a new private file `to`, without its free pages. `from` is only read. Requests saved in the
 * same millisecond run in row number order, and SQLite promises to keep those numbers only for an INTEGER PRIMARY KEY.
 * It does keep them here, so a copy where any moved is refused. SQLite doesn't wait for the drive on this write. */
const writeCompact = (from: string, to: string) => inWorker(`
  const { closeSync, fsyncSync, openSync, writeFileSync } = require("node:fs");
  const { from, to } = workerData;
  writeFileSync(to, "", { mode: 0o600, flag: "wx" });
  const db = new DatabaseSync(from, { readOnly: true });
  try {
    db.prepare("VACUUM INTO ?").run(to);
    db.prepare("ATTACH ? AS small").run(to);
    for (const { name, wr } of db.prepare("PRAGMA main.table_list").all().filter(t => t.type === "table" && t.name !== "sqlite_schema")) {
      const table = '"' + name.replaceAll('"', '""') + '"';
      const rows = schema => db.prepare("SELECT count(*) AS n FROM " + schema + "." + table).get().n;
      if (rows("main") !== rows("small")) throw Error("Rows are missing");
      if (!wr && db.prepare("SELECT 1 FROM main." + table + " WHERE rowid NOT IN (SELECT rowid FROM small." + table + ") LIMIT 1").get()) throw Error("Rows were renumbered");
    }
  } finally { db.close(); }
  const written = openSync(to, "r+");
  try { fsyncSync(written); } finally { closeSync(written); }
`, { from, to });

/** What a backup leaves free on the drive. */
const DISK_RESERVE = 4 * 1024 ** 3;

function roomFor(dir: string, bytes: number) {
  const disk = statfsSync(dir);
  return disk.bavail * disk.bsize >= bytes + DISK_RESERVE;
}

const snapshotName = /^scarlet-auto-\d{4}-\d{2}-\d{2}\.db$/;

const incomplete = ["", "-wal", "-shm", "-journal"];

// Any file step can wait seconds for a drive still writing a large copy. Keep these off the engine thread.
async function discardIncomplete(path: string) {
  for (const suffix of incomplete) await rm(path + suffix, { force: true });
}

/** Open a WAL read transaction synchronously before migrations and startup cleanup. The copy can then
 * run alongside editing, without mixing later writes into the snapshot or reading a live WAL as a file. */
export async function backUpLibrary(file: string, log: (message: string) => void, today = new Date()) {
  let lock: DatabaseSync | undefined;
  let temporary: string | undefined;
  let small: string | undefined;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    const dir = join(dirname(file), "backups");
    const target = join(dir, `scarlet-auto-${today.toISOString().slice(0, 10)}.db`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) return;
    // Multiple engines can share a library. A separate SQLite lock releases even on a forced quit,
    // so the next owner can discard the one unfinished copy without disturbing another engine.
    const lockFile = join(dir, ".scarlet-backup-lock");
    const existing = lstatSync(lockFile, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.nlink !== 1)) return;
    lock = new DatabaseSync(lockFile);
    try { lock.exec("BEGIN EXCLUSIVE"); } catch { return; }
    const full = join(dir, ".scarlet-backup.tmp");
    const smaller = join(dir, ".scarlet-backup-small.tmp");
    for (const suffix of incomplete) rmSync(full + suffix, { force: true });
    try { for (const suffix of incomplete) rmSync(smaller + suffix, { force: true }); } catch { /* The full copy doesn't need it gone. */ }
    if (lstatSync(target, { throwIfNoEntry: false })) return;
    let used: number, size: number;
    const source = new DatabaseSync(file, { readOnly: true });
    try {
      if (source.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") return;
      source.exec("BEGIN");
      if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get()) return;
      const pages = Number(source.prepare("PRAGMA page_count").get()?.page_count);
      const pageSize = Number(source.prepare("PRAGMA page_size").get()?.page_size);
      size = pages * pageSize;
      used = size - Number(source.prepare("PRAGMA freelist_count").get()?.freelist_count) * pageSize;
      if (!roomFor(dir, size)) {
        log("[db] Skipped library backup because disk space is low");
        return;
      }
      // Until here there is nothing to clean up, so an early return lets go of the lock without waiting.
      temporary = full;
      small = smaller;
      writeFileSync(temporary, "", { mode: 0o600, flag: "wx" });
      await backup(source, temporary, { rate: 128 });
    } finally { source.close(); }
    await verifyCopy(temporary);
    // SQLite keeps the space of deleted rows, with their old words, for later writes. Leave it out of the backup when it
    // is most of the file. The full copy has passed its check by now and stays the backup if anything here fails.
    let finished = temporary;
    if (used < size / 2 && roomFor(dir, used)) {
      try {
        await discardIncomplete(small);
        await writeCompact(temporary, small);
        await verifyCopy(small);
        finished = small;
      } catch {
        log("[db] Couldn’t shrink the library backup. Keeping the full copy.");
      }
    }
    if (lstatSync(target, { throwIfNoEntry: false })) return;
    await rename(finished, target);
    if (finished === temporary) temporary = undefined;
    // Keep the two newest successful days. A failed or damaged snapshot never displaces a good one.
    const old = readdirSync(dir).filter(name => snapshotName.test(name)).sort().reverse().slice(2);
    for (const name of old) rmSync(join(dir, name), { force: true });
  } catch {
    log("[db] Couldn’t save a verified library backup. Keeping earlier copies.");
  } finally {
    for (const unfinished of [temporary, small]) {
      try { if (unfinished) await discardIncomplete(unfinished); } catch { /* The next owner will retry. */ }
    }
    try { lock?.close(); } catch { log("[db] Couldn’t close the library backup lock."); }
  }
}
