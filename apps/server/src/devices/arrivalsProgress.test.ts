import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject } from "@scarlet/timeline";
import { expect, it, onTestFinished, vi } from "vitest";
import { openDb } from "../db.js";
import { Bus } from "../events.js";
import { createRepos } from "../repo/index.js";
import { FileArrivals } from "./arrivals.js";
import type { DeviceLinks } from "./links.js";

type SendProgress = { id: string; sent: number; total: number };
type ArrivalsInternal = { ask(peer: string): Promise<void>; drop(ids: string[]): void };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-arrivals-progress-"));
  const file = join(dir, "library.db");
  const db = openDb(file);
  const reader = openDb(file);
  const repos = createRepos(db);
  const bus = new Bus(db);
  const shutdown = new AbortController();
  let nextSends: SendProgress[] = [];

  const links = {
    ctx: { db, repos, bus, shutdown: shutdown.signal },
    inBackground: (fn: () => unknown) => { void fn(); },
    stillLinked: () => true,
    request: vi.fn(async () => new Response(JSON.stringify({ sends: nextSends }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })),
  } as unknown as DeviceLinks;

  const arrivals = new FileArrivals(links);
  const internal = arrivals as unknown as ArrivalsInternal;
  const project = repos.projects.insert(createProject("Arrivals"));

  onTestFinished(() => {
    shutdown.abort();
    vi.restoreAllMocks();
    reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const syncLevel = () => db.pragma("synchronous", { simple: true });
  const totalChanges = () => Number((db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
  const rowsOn = (conn = db) => conn.prepare("SELECT id, peer, sent, total FROM files_on_the_way ORDER BY id").all() as
    Array<{ id: string; peer: string; sent: number; total: number }>;
  const announce = (peer: string, total: number, matchFormat = false) => {
    const id = randomUUID();
    arrivals.announced(peer, { id, projectId: project.id, total, imports: [], matchFormat });
    return id;
  };
  const poll = async (peer: string, sends: SendProgress[]) => {
    nextSends = sends;
    await internal.ask(peer);
  };

  expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
  expect(syncLevel()).toBe(2);

  return { db, reader, repos, bus, arrivals, internal, project, syncLevel, totalChanges, rowsOn, announce, poll };
}

it("batches multiple active sends in one unsynced deferred transaction and restores FULL", async () => {
  const { db, reader, syncLevel, totalChanges, rowsOn, announce, poll } = setup();
  const ids = Array.from({ length: 5 }, (_, i) => announce("peer-a", (i + 1) * 100)).sort();
  const sends = ids.map((id, i) => ({ id, sent: (i + 1) * 25, total: (i + 1) * 100 }));

  const unsynced = vi.spyOn(db, "unsynced");
  const origTx = db.transaction.bind(db);
  const txModes: Array<string> = [];
  const insideTx: Array<{ sync: unknown; inTx: boolean }> = [];
  vi.spyOn(db, "transaction").mockImplementation(((fn: (...args: unknown[]) => unknown, mode?: "deferred" | "immediate") => {
    txModes.push(mode ?? "deferred");
    return origTx((...args: unknown[]) => {
      insideTx.push({ sync: syncLevel(), inTx: db.inTransaction });
      return fn(...args);
    }, mode);
  }) as typeof db.transaction);

  const before = totalChanges();
  await poll("peer-a", sends);

  expect(unsynced).toHaveBeenCalledTimes(1);
  expect(txModes).toEqual(["deferred"]);
  expect(insideTx).toEqual([{ sync: 1, inTx: true }]);
  expect(syncLevel()).toBe(2);
  expect(db.inTransaction).toBe(false);
  expect(totalChanges() - before).toBe(5);
  expect(rowsOn(reader)).toEqual(sends.map(({ id, sent, total }) => ({ id, peer: "peer-a", sent, total })));
});

it("skips unsynced when sends is empty", async () => {
  const { db, syncLevel, announce, poll } = setup();
  const unsynced = vi.spyOn(db, "unsynced");
  const transaction = vi.spyOn(db, "transaction");

  await poll("peer-a", []);
  expect(unsynced).not.toHaveBeenCalled();
  expect(transaction).not.toHaveBeenCalled();
  expect(syncLevel()).toBe(2);

  announce("peer-a", 100);
  await poll("peer-a", []);
  expect(unsynced).not.toHaveBeenCalled();
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(syncLevel()).toBe(2);
});

it("skips unchanged rows with zero changes and updates when sent or total changes", async () => {
  const { reader, syncLevel, totalChanges, rowsOn, announce, poll } = setup();
  const [a, b] = [announce("peer-a", 100), announce("peer-a", 200)].sort();
  const c = announce("peer-b", 50);
  const dataVersion = () => reader.pragma("data_version", { simple: true });

  await poll("peer-a", [{ id: a, sent: 10, total: 100 }, { id: b, sent: 25, total: 200 }]);

  const versionBeforeNoop = dataVersion();
  const beforeNoop = totalChanges();
  await poll("peer-a", [
    { id: a, sent: 10, total: 100 },
    { id: b, sent: 25, total: 200 },
    { id: c, sent: 99, total: 99 },
    { id: randomUUID(), sent: 1, total: 1 },
  ]);
  expect(totalChanges() - beforeNoop).toBe(0);
  expect(dataVersion()).toBe(versionBeforeNoop);
  expect(syncLevel()).toBe(2);
  expect(rowsOn(reader).filter(r => r.peer === "peer-a")).toEqual([
    { id: a, peer: "peer-a", sent: 10, total: 100 },
    { id: b, peer: "peer-a", sent: 25, total: 200 },
  ]);

  const beforeSent = totalChanges();
  await poll("peer-a", [{ id: a, sent: 40, total: 100 }, { id: b, sent: 25, total: 200 }]);
  expect(totalChanges() - beforeSent).toBe(1);
  const versionAfterSent = dataVersion();
  expect(versionAfterSent).not.toBe(versionBeforeNoop);
  expect(rowsOn(reader).filter(r => r.peer === "peer-a")).toEqual([
    { id: a, peer: "peer-a", sent: 40, total: 100 },
    { id: b, peer: "peer-a", sent: 25, total: 200 },
  ]);

  const beforeTotal = totalChanges();
  await poll("peer-a", [{ id: a, sent: 40, total: 100 }, { id: b, sent: 25, total: 250 }]);
  expect(totalChanges() - beforeTotal).toBe(1);
  expect(dataVersion()).not.toBe(versionAfterSent);
  expect(rowsOn(reader).filter(r => r.peer === "peer-a")).toEqual([
    { id: a, peer: "peer-a", sent: 40, total: 100 },
    { id: b, peer: "peer-a", sent: 25, total: 250 },
  ]);
  expect(rowsOn(reader).find(r => r.id === c)).toEqual({ id: c, peer: "peer-b", sent: 0, total: 50 });
});

it("runs drop strictly outside unsynced with synchronous restored to FULL when a send disappears", async () => {
  const { db, reader, repos, bus, internal, project, syncLevel, rowsOn, announce, poll } = setup();
  const keepId = announce("peer-a", 100);
  const dropId = announce("peer-a", 50, true);
  await poll("peer-a", [{ id: keepId, sent: 10, total: 100 }, { id: dropId, sent: 5, total: 50 }]);

  repos.tasks.put({
    id: "tsk_wait",
    projectId: project.id,
    kind: "edit",
    agent: "codex",
    instruction: "Edit clip",
    createdBy: { type: "human", name: "Editor" },
    state: "queued",
    createdAt: new Date().toISOString(),
    context: {},
    changeIds: [],
    question: null,
    summary: "",
  });

  const trace: string[] = [];
  let inUnsynced = 0;
  const origUnsynced = db.unsynced.bind(db);
  vi.spyOn(db, "unsynced").mockImplementation(((write: () => unknown) => {
    inUnsynced++;
    trace.push("unsynced:enter");
    try { return origUnsynced(write); }
    finally {
      trace.push("unsynced:exit");
      inUnsynced--;
    }
  }) as typeof db.unsynced);

  const origTx = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(((fn: (...args: unknown[]) => unknown, mode?: "deferred" | "immediate") => {
    return origTx((...args: unknown[]) => {
      trace.push(`tx:${mode ?? "deferred"}:sync=${String(syncLevel())}:inUnsynced=${inUnsynced > 0}`);
      return fn(...args);
    }, mode);
  }) as typeof db.transaction);

  const origHeader = repos.projects.header.bind(repos.projects);
  vi.spyOn(repos.projects, "header").mockImplementation((id: string) => {
    trace.push(`header:sync=${String(syncLevel())}:inUnsynced=${inUnsynced > 0}`);
    return origHeader(id);
  });

  const origDrop = internal.drop.bind(internal);
  vi.spyOn(internal, "drop").mockImplementation((ids: string[]) => {
    trace.push(`drop:enter:ids=${ids.join(",")}:sync=${String(syncLevel())}:inUnsynced=${inUnsynced > 0}:inTx=${db.inTransaction}`);
    try { origDrop(ids); }
    finally { trace.push(`drop:exit:sync=${String(syncLevel())}:inUnsynced=${inUnsynced > 0}`); }
  });

  const origQueued = bus.taskQueued.bind(bus);
  const queued = vi.spyOn(bus, "taskQueued").mockImplementation((payload) => {
    trace.push(`taskQueued:sync=${String(syncLevel())}:inUnsynced=${inUnsynced > 0}:inTx=${db.inTransaction}`);
    return origQueued(payload);
  });

  await poll("peer-a", [{ id: keepId, sent: 60, total: 100 }]);

  expect(trace).toEqual([
    "unsynced:enter",
    "tx:deferred:sync=1:inUnsynced=true",
    "unsynced:exit",
    `drop:enter:ids=${dropId}:sync=2:inUnsynced=false:inTx=false`,
    "tx:immediate:sync=2:inUnsynced=false",
    "header:sync=2:inUnsynced=false",
    "taskQueued:sync=2:inUnsynced=false:inTx=false",
    "drop:exit:sync=2:inUnsynced=false",
  ]);
  expect(queued).toHaveBeenCalledTimes(1);
  expect(queued).toHaveBeenCalledWith({ taskId: "tsk_wait", projectId: project.id });
  expect(rowsOn(reader)).toEqual([{ id: keepId, peer: "peer-a", sent: 60, total: 100 }]);
  expect(syncLevel()).toBe(2);
});
