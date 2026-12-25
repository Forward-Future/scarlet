import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as yieldToEditor } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { removeLeftoverEvents } from "./trash.js";

let root: string;
let app: ScarletApp;
let projectId: string;
let lines: string[];

const open = () => createApp({ dataDir: root, skillsSeedDir: join(root, "empty-seed"), env: {}, log: line => lines.push(line) });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-trash-test-"));
  lines = [];
  app = open();
  projectId = app.ctx.repos.projects.insert(createProject("Interview")).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

const at = "2026-01-01T00:00:00.000Z";
const addTask = (id: string) => app.ctx.repos.tasks.put({ id, projectId, kind: "edit", agent: "claude", state: "done",
  instruction: "Tighten it", context: {}, createdBy: { type: "human", name: "Editor" }, createdAt: at });
const addEvents = (taskId: string, count: number) => app.ctx.db.transaction(() => {
  for (let i = 0; i < count; i++) app.ctx.repos.taskEvents.append({ id: `${taskId}_${i}`, taskId, at, type: "log", text: "Working" });
})();
const left = () => Object.fromEntries((app.ctx.db.prepare("SELECT task_id AS id, count(*) AS n FROM task_events GROUP BY task_id").all() as
  { id: string; n: number }[]).map(row => [row.id, row.n]));

it("removes what requests no longer in the library said, and nothing else", async () => {
  for (const id of ["tsk_b", "tsk_d"]) { addTask(id); addEvents(id, 3); }
  for (const id of ["tsk_a", "tsk_c", "tsk_e"]) addEvents(id, 2);
  // What earlier releases ran as they started.
  const before = app.ctx.db.prepare(`SELECT task_id AS id, count(*) AS n FROM task_events event
    WHERE EXISTS (SELECT 1 FROM tasks WHERE tasks.id = event.task_id) GROUP BY task_id`).all() as { id: string; n: number }[];
  expect(await removeLeftoverEvents(app.ctx)).toBe(6);
  expect(left()).toEqual(Object.fromEntries(before.map(row => [row.id, row.n])));
  expect(left()).toEqual({ tsk_b: 3, tsk_d: 3 });
  expect(await removeLeftoverEvents(app.ctx)).toBe(0);
});

it("starts without waiting for that cleanup", async () => {
  addEvents("tsk_gone", 2);
  await app.ctx.close();
  app = open();
  expect(left()).toEqual({ tsk_gone: 2 });
});

it("deletes a long conversation a part at a time and keeps the events of a request added meanwhile", async () => {
  addEvents("tsk_back", 450);
  const running = removeLeftoverEvents(app.ctx);
  // The engine gets turns while it runs, so a request can come back between two parts.
  while (left().tsk_back === 450) await yieldToEditor();
  const first = left().tsk_back!;
  expect(first).toBeGreaterThan(0);
  addTask("tsk_back");
  await running;
  expect(left()).toEqual({ tsk_back: first });
});

it("clears many short requests in few saves", async () => {
  for (let i = 0; i < 250; i++) addEvents(`tsk_${i}`, 1);
  const unsynced = vi.spyOn(app.ctx.db, "unsynced");
  expect(await removeLeftoverEvents(app.ctx)).toBe(250);
  expect(unsynced.mock.calls.length).toBeLessThan(10);
  expect(left()).toEqual({});
});

it("stops when Scarlet quits and carries on at the next start", async () => {
  addEvents("tsk_gone", 450);
  void app.ctx.track(removeLeftoverEvents(app.ctx));
  await app.ctx.close();
  app = open();
  expect(left().tsk_gone).toBeGreaterThan(0);
  await removeLeftoverEvents(app.ctx);
  expect(left()).toEqual({});
});

it("leaves the cleanup for later, without waiting, while another engine is saving", async () => {
  addEvents("tsk_gone", 2);
  const { DatabaseSync } = await import("node:sqlite");
  const other = new DatabaseSync(app.ctx.paths.db);
  try {
    other.exec("BEGIN IMMEDIATE");
    await expect(removeLeftoverEvents(app.ctx)).rejects.toThrow(/locked/);
    other.exec("ROLLBACK");
  } finally { other.close(); }
  // Ordinary saves wait for their turn as before.
  expect(app.ctx.db.pragma("busy_timeout", { simple: true })).toBe(5000);
  expect(await removeLeftoverEvents(app.ctx)).toBe(2);
});
