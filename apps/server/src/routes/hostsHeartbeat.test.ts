import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";

const STALE = "2026-01-01T00:00:00.000Z";
const NOW = "2026-06-01T00:00:00.000Z";
const FINISHED_STATES = ["done", "failed", "cancelled"] as const;

let dataDir: string;
let app: ScarletApp;
let projectId: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-hosts-hb-"));
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  projectId = app.ctx.repos.projects.insert(createProject("Heartbeat")).id;
});

afterEach(async () => {
  vi.useRealTimers();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await app.app.request(`/api${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBeLessThan(300);
  return res.json() as Promise<T>;
}

async function registerHost(name = "Mac"): Promise<string> {
  const { host } = await post<{ host: { id: string } }>("/hosts/register", {
    name,
    platform: "darwin",
    agents: [{ id: "claude", installed: true }],
  });
  return host.id;
}

function seedTask(id: string, state: string, hostId: string | null, workerSeenAt = STALE) {
  app.ctx.db.prepare(
    "INSERT INTO tasks (id, project_id, kind, agent, state, host_id, json, created_at, worker_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, projectId, "edit", "claude", state, hostId, JSON.stringify({ id, projectId, state }), STALE, workerSeenAt);
}

const workerSeenAt = (id: string) =>
  (app.ctx.db.prepare("SELECT worker_seen_at AS at FROM tasks WHERE id = ?").get(id) as { at: string | null }).at;

it("seeks the tasks primary key for cancelled-task checks with or without ANALYZE and preserves dedup parity", async () => {
  const hostId = await registerHost();
  app.ctx.db.transaction(() => {
    for (let i = 0; i < 120; i++) {
      seedTask(`hist_${i}`, FINISHED_STATES[i % FINISHED_STATES.length]!, hostId);
    }
    seedTask("d1", "done", hostId);
    seedTask("f1", "failed", hostId);
    seedTask("c1", "cancelled", hostId);
    seedTask("r1", "running", hostId);
  })();

  const dupIds = ["d1", "d1", "f1", "c1", "r1", "missing"];
  const prepare = vi.spyOn(app.ctx.db, "prepare");
  const dupRes = await post<{ cancelled: string[] }>(`/hosts/${hostId}/heartbeat`, { running: dupIds });
  const cancelledSql = prepare.mock.calls
    .map(([sql]) => sql)
    .find(sql => sql.includes("SELECT id FROM tasks") && sql.includes("json_each"));
  prepare.mockRestore();

  expect(cancelledSql).toBeDefined();
  expect(dupRes.cancelled.toSorted()).toEqual(["c1", "d1", "f1"]);

  const baselineSql = "SELECT id FROM tasks WHERE state IN ('cancelled','failed','done') AND id IN (SELECT value FROM json_each(?))";
  for (const input of [dupIds, []]) {
    const encoded = JSON.stringify(input);
    const baseline = (app.ctx.db.prepare(baselineSql).all(encoded) as { id: string }[]).map(row => row.id).toSorted();
    const optimized = (app.ctx.db.prepare(cancelledSql!).all(encoded) as { id: string }[]).map(row => row.id).toSorted();
    expect(optimized).toEqual(baseline);
  }
  expect(await post<{ cancelled: string[] }>(`/hosts/${hostId}/heartbeat`, { running: [] })).toEqual({ cancelled: [] });

  const planOf = () => (app.ctx.db.prepare(`EXPLAIN QUERY PLAN ${cancelledSql!}`).all(JSON.stringify(["r1", "d1"])) as { detail: string }[])
    .map(row => row.detail)
    .join("; ");

  expect(app.ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
  const noAnalyzePlan = planOf();
  expect(noAnalyzePlan).toContain("sqlite_autoindex_tasks_1 (id=?)");
  expect(noAnalyzePlan).not.toContain("tasks_state");

  app.ctx.db.exec("ANALYZE");
  expect(app.ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeDefined();
  const analyzePlan = planOf();
  expect(analyzePlan).toContain("sqlite_autoindex_tasks_1 (id=?)");
  expect(analyzePlan).not.toContain("tasks_state");
});

it("skips db.unsynced and does not renew orphaned tasks when running is empty", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const hostId = await registerHost();
  seedTask("cl1", "claimed", hostId);
  seedTask("r1", "running", hostId);

  const unsynced = vi.spyOn(app.ctx.db, "unsynced");
  const prepare = vi.spyOn(app.ctx.db, "prepare");
  const res = await post<{ cancelled: string[] }>(`/hosts/${hostId}/heartbeat`, { running: [] });
  expect(res).toEqual({ cancelled: [] });
  expect(unsynced).not.toHaveBeenCalled();
  expect(prepare.mock.calls.some(([sql]) => sql.includes("UPDATE tasks"))).toBe(false);
  expect(workerSeenAt("cl1")).toBe(STALE);
  expect(workerSeenAt("r1")).toBe(STALE);
});

it("renews all claimed and running tasks for the host when running is omitted", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const hostId = await registerHost("Mac A");
  const otherHostId = await registerHost("Mac B");
  seedTask("cl1", "claimed", hostId);
  seedTask("r1", "running", hostId);
  seedTask("d1", "done", hostId);
  seedTask("q1", "queued", hostId);
  seedTask("other_r1", "running", otherHostId);

  const res = await post<{ cancelled: string[] }>(`/hosts/${hostId}/heartbeat`, {});
  expect(res).toEqual({ cancelled: [] });
  expect(workerSeenAt("cl1")).toBe(NOW);
  expect(workerSeenAt("r1")).toBe(NOW);
  expect(workerSeenAt("d1")).toBe(STALE);
  expect(workerSeenAt("q1")).toBe(STALE);
  expect(workerSeenAt("other_r1")).toBe(STALE);
});

it("renews only active reported tasks and returns finished ones as cancelled", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const hostId = await registerHost();
  seedTask("r1", "running", hostId);
  seedTask("r2", "running", hostId);
  seedTask("d1", "done", hostId);

  const res = await post<{ cancelled: string[] }>(`/hosts/${hostId}/heartbeat`, { running: ["r1", "d1"] });
  expect(res).toEqual({ cancelled: ["d1"] });
  expect(workerSeenAt("r1")).toBe(NOW);
  expect(workerSeenAt("d1")).toBe(STALE);
  expect(workerSeenAt("r2")).toBe(STALE);
});
