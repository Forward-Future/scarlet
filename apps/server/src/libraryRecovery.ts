import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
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
function verifyCopy(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { DatabaseSync } = require("node:sqlite");
      const { workerData } = require("node:worker_threads");
      const db = new DatabaseSync(workerData);
      try {
        db.exec("PRAGMA journal_mode=DELETE");
        if (db.prepare("PRAGMA integrity_check(1)").get().integrity_check !== "ok") throw Error("Failed integrity check");
      } finally { db.close(); }
    `, { eval: true, workerData: file });
    worker.once("error", reject);
    worker.once("exit", code => code ? reject(new Error("Backup check stopped")) : resolve());
  });
}

const snapshotName = /^scarlet-auto-\d{4}-\d{2}-\d{2}\.db$/;

function discardIncomplete(path: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(path + suffix, { force: true });
}

/** Open a WAL read transaction synchronously before migrations and startup cleanup. The copy can then
 * run alongside editing, without mixing later writes into the snapshot or reading a live WAL as a file. */
export async function backUpLibrary(file: string, log: (message: string) => void, today = new Date()) {
  let lock: DatabaseSync | undefined;
  let temporary: string | undefined;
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
    temporary = join(dir, ".scarlet-backup.tmp");
    discardIncomplete(temporary);
    if (lstatSync(target, { throwIfNoEntry: false })) return;
    const source = new DatabaseSync(file, { readOnly: true });
    try {
      if (source.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") return;
      source.exec("BEGIN");
      if (!source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projects'").get()) return;
      const pages = Number(source.prepare("PRAGMA page_count").get()?.page_count);
      const pageSize = Number(source.prepare("PRAGMA page_size").get()?.page_size);
      const disk = statfsSync(dir);
      if (disk.bavail * disk.bsize < pages * pageSize + 4 * 1024 ** 3) {
        log("[db] Skipped library backup because disk space is low");
        return;
      }
      writeFileSync(temporary, "", { mode: 0o600, flag: "wx" });
      await backup(source, temporary, { rate: 128 });
    } finally { source.close(); }
    await verifyCopy(temporary);
    if (lstatSync(target, { throwIfNoEntry: false })) return;
    renameSync(temporary, target);
    temporary = undefined;
    // Keep the two newest successful days. A failed or damaged snapshot never displaces a good one.
    const old = readdirSync(dir).filter(name => snapshotName.test(name)).sort().reverse().slice(2);
    for (const name of old) rmSync(join(dir, name), { force: true });
  } catch {
    log("[db] Couldn’t save a verified library backup. Keeping earlier copies.");
  } finally {
    try { if (temporary) discardIncomplete(temporary); } catch { /* The next owner will retry. */ }
    try { lock?.close(); } catch { log("[db] Couldn’t close the library backup lock."); }
  }
}
