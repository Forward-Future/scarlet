import { Worker } from "node:worker_threads";
import type { Db } from "./db.js";

// A checkpoint can spend seconds flushing to disk during a large import. Give that work a separate connection,
// leaving the writer's synchronous/durability setting intact. The packaged Node engine bundles this worker inline.
const workerSource = `
  const { DatabaseSync } = require("node:sqlite");
  const { statSync } = require("node:fs");
  const { parentPort, workerData } = require("node:worker_threads");
  const db = new DatabaseSync(workerData.file);
  const wal = workerData.file + "-wal";
  let failing = false;
  const timer = setInterval(() => {
    if ((statSync(wal, { throwIfNoEntry: false })?.size ?? 0) >= workerData.fromBytes) {
      try {
        db.exec("PRAGMA wal_checkpoint(PASSIVE)");
        if (failing) {
          failing = false;
          parentPort.postMessage({ type: "recovered" });
        }
      } catch (error) {
        if (!failing) {
          failing = true;
          parentPort.postMessage({ type: "error", message: error && error.message ? error.message : String(error) });
        }
      }
    }
  }, workerData.everyMs);
  parentPort.once("message", () => {
    clearInterval(timer);
    db.close();
    parentPort.close();
  });
  parentPort.postMessage({ type: "ready" });
`;

/**
 * How much gathers before it is copied into the library. After each copy the next save starts the file over, and waits
 * for the drive a second time on the engine's thread. At 64 KB that was nearly every version of an edit, and every 45 s
 * of an idle engine. SQLite itself waits for 4 MB.
 */
const CHECKPOINT_BYTES = 1024 * 1024;

export function startWalCheckpointer(db: Db, file: string, log: (message: string) => void, everyMs = 2000) {
  const original = Number(db.pragma("wal_autocheckpoint", { simple: true }));
  let worker: Worker;
  try {
    worker = new Worker(workerSource, { eval: true, workerData: { file, everyMs, fromBytes: CHECKPOINT_BYTES } });
  } catch (error) {
    log(`[db] Keeping SQLite's automatic checkpoints: ${error}`);
    return;
  }
  let stopping = false;
  let ready = false;
  worker.on("message", (msg: unknown) => {
    const type = typeof msg === "string" ? msg : (msg as { type?: string } | null)?.type;
    if (type === "ready" && !ready) {
      ready = true;
      if (!stopping) {
        db.pragma("wal_autocheckpoint = 0");
        // A checkpointed file keeps its length, so the worker would find every lone write worth a checkpoint. The next
        // write then starts the file over, and waits for the drive twice. Cut back as it starts over, the file's
        // length says how much is new.
        db.pragma("journal_size_limit = 0");
      }
    } else if (type === "error") {
      const message = (msg as { message?: string }).message ?? "checkpoint failed";
      log(`[db] Background checkpoint paused after error: ${message}`);
    } else if (type === "recovered") {
      log("[db] Background checkpoint recovered");
    }
  });
  worker.once("error", error => log(`[db] Background checkpoint failed: ${error.message}`));
  const exited = new Promise<void>(resolve => worker.once("exit", () => {
    db.pragma(`wal_autocheckpoint = ${original}`);
    resolve();
  }));
  worker.unref();
  return {
    stop() {
      if (!stopping) {
        stopping = true;
        worker.ref();
        worker.postMessage("stop");
      }
      return exited;
    },
  };
}
