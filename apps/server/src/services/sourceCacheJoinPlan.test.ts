import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import type { Ctx } from "../context.js";
import type { RenderAdapter } from "../render/adapter.js";
import { scarletRenderAdapter } from "../render/scarletRender.js";
import * as machine from "./machine.js";
import { withActivity } from "./projectActivity.js";
import { recoverSourcePreviews } from "./sourcePreviews.js";

type CapturedQuery = { sql: string; params: unknown[] };

let root: string;
let app: ScarletApp;
let encoded: string[];

function addVideo(ctx: Ctx, projectId: string, id: string, writeFile = false) {
  ctx.repos.projects.putMedia(
    projectId,
    { id, name: id, path: `${id}.mov`, kind: "video", duration: 90, previewMode: "on-demand" },
    "ready",
  );
  if (writeFile) writeFileSync(join(ctx.paths.media(projectId), `${id}.mov`), `video-${id}`);
}

async function settle(ctx: Ctx) {
  while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
}

async function captureQueries<T>(ctx: Ctx, run: () => T | Promise<T>): Promise<{ result: T; queries: CapturedQuery[] }> {
  const origPrepare = ctx.db.prepare.bind(ctx.db);
  const queries: CapturedQuery[] = [];
  const spy = vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
    const stmt = origPrepare(sql);
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    return Object.assign(Object.create(Object.getPrototypeOf(stmt)), stmt, {
      all: (...params: unknown[]) => {
        queries.push({ sql, params });
        return origAll(...params);
      },
      get: (...params: unknown[]) => {
        queries.push({ sql, params });
        return origGet(...params);
      },
    });
  });
  try {
    return { result: await run(), queries };
  } finally {
    spy.mockRestore();
  }
}

function explain(ctx: Ctx, query: CapturedQuery, tag: string): string[] {
  return (
    ctx.db.prepare(`/* ${tag} */ EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{ detail: string }>
  ).map(row => row.detail);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scarlet-source-cache-join-"));
  encoded = [];
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  const makeProxy: RenderAdapter["makeProxy"] = async (input, file) => {
    encoded.push(basename(input, ".mov"));
    writeFileSync(file, "complete");
  };
  app = createApp({
    dataDir: root,
    skillsSeedDir: join(root, "empty-seed"),
    env: {},
    log: () => {},
    render: { ...scarletRenderAdapter, makeProxy },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(root, { recursive: true, force: true });
});

it("drives recoverSourcePreviews, withActivity, and hasAnyMedia from the small outer relation with and without ANALYZE", async () => {
  const { ctx } = app;
  const projectIds: string[] = [];
  for (let p = 0; p < 12; p++) {
    const project = ctx.repos.projects.insert(createProject(`Project ${p}`));
    ctx.paths.ensureProject(project.id);
    projectIds.push(project.id);
    for (let m = 0; m < 25; m++) addVideo(ctx, project.id, `p${p}-m${m}`);
  }
  const targetProject = projectIds[0]!;
  // Use current process.pid so recoverSourcePreviews keeps requests queued while we capture its SQL.
  const insertReq = ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES (?, ?)");
  const summaries = ctx.repos.projects.summaries();

  const captureRecover = async (projectId?: string) => {
    const { queries } = await captureQueries(ctx, () => recoverSourcePreviews(ctx, projectId));
    const match = queries.find(q => q.sql.includes("FROM source_cache_requests"));
    expect(match).toBeDefined();
    return match!;
  };
  const captureActivity = async () => {
    const { queries } = await captureQueries(ctx, () => withActivity(ctx, summaries));
    const match = queries.find(q => q.sql.includes("SELECT DISTINCT m.project_id FROM source_cache_requests"));
    expect(match).toBeDefined();
    return match!;
  };
  const captureHasAny = async () => {
    const { queries } = await captureQueries(ctx, () =>
      ctx.repos.projects.hasAnyMedia(targetProject, ["missing-1", "missing-2", "p0-m24"]),
    );
    const match = queries.find(q => q.sql.includes("FROM json_each(?)"));
    expect(match).toBeDefined();
    return match!;
  };

  const recoverAll = await captureRecover();
  const recoverOne = await captureRecover(targetProject);
  const activity = await captureActivity();
  const hasAny = await captureHasAny();

  const assertPlans = (mode: "no-analyze" | "with-analyze", suffix: string) => {
    for (const [name, q] of [["recover-all", recoverAll], ["recover-one", recoverOne]] as const) {
      const plan = explain(ctx, q, `${name}-${mode}-${suffix}`);
      expect(plan).toEqual([
        "SCAN r",
        "SEARCH m USING INDEX sqlite_autoindex_media_1 (id=?)",
        "SEARCH p USING INDEX sqlite_autoindex_projects_1 (id=?)",
      ]);
      expect(plan.some(step => /^SCAN m\b/.test(step) || step.includes("media_project"))).toBe(false);
    }

    const activityPlan = explain(ctx, activity, `activity-${mode}-${suffix}`);
    if (mode === "no-analyze") {
      expect(activityPlan).toEqual([
        "SCAN r USING COVERING INDEX sqlite_autoindex_source_cache_requests_1",
        "SEARCH m USING INDEX sqlite_autoindex_media_1 (id=?)",
        "USE TEMP B-TREE FOR DISTINCT",
      ]);
    } else {
      expect(activityPlan[0]).toMatch(/^SCAN r\b/);
      expect(activityPlan[1]).toBe("SEARCH m USING INDEX sqlite_autoindex_media_1 (id=?)");
      expect(activityPlan[2]).toBe("USE TEMP B-TREE FOR DISTINCT");
    }
    expect(activityPlan.some(step => /^SCAN m\b/.test(step) || step.includes("media_project"))).toBe(false);

    const hasAnyPlan = explain(ctx, hasAny, `has-any-${mode}-${suffix}`);
    expect(hasAnyPlan).toEqual([
      "SCAN wanted VIRTUAL TABLE INDEX 1:",
      "SEARCH m USING INDEX sqlite_autoindex_media_1 (id=?)",
    ]);
    expect(hasAnyPlan.some(step => step.includes("media_project"))).toBe(false);
  };

  assertPlans("no-analyze", "empty");

  insertReq.run("p0-m0", process.pid);
  insertReq.run("p3-m5", process.pid);
  insertReq.run("p7-m9", process.pid);
  assertPlans("no-analyze", "populated");

  ctx.db.exec("ANALYZE");
  assertPlans("with-analyze", "populated");

  ctx.db.exec("DELETE FROM source_cache_requests; ANALYZE");
  assertPlans("with-analyze", "empty");
});

it("preserves functional behavior for recoverSourcePreviews, withActivity, and hasAnyMedia", async () => {
  const { ctx } = app;
  const activeA = ctx.repos.projects.insert(createProject("Active A"));
  const activeB = ctx.repos.projects.insert(createProject("Active B"));
  const idleC = ctx.repos.projects.insert(createProject("Idle C"));
  const paused = ctx.repos.projects.insert(createProject("Paused"));
  const deleted = ctx.repos.projects.insert(createProject("Deleted"));
  for (const project of [activeA, activeB, idleC, paused, deleted]) ctx.paths.ensureProject(project.id);

  addVideo(ctx, activeA.id, "a-queued", true);
  addVideo(ctx, activeA.id, "a-queued-2", true);
  addVideo(ctx, activeA.id, "a-alive", true);
  addVideo(ctx, activeA.id, "a-removed", true);
  addVideo(ctx, activeB.id, "b-queued", true);
  addVideo(ctx, idleC.id, "c-idle", true);
  addVideo(ctx, paused.id, "p-queued", true);
  addVideo(ctx, deleted.id, "d-queued", true);

  ctx.repos.projects.removeMedia("a-removed");
  ctx.db.prepare("UPDATE projects SET media_paused = 1 WHERE id = ?").run(paused.id);
  const deletedSummary = ctx.repos.projects.summaries().find(s => s.id === deleted.id)!;
  ctx.repos.projects.softDelete(deleted.id);

  // hasAnyMedia edge cases
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, [])).toBe(false);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, new Set())).toBe(false);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["missing-1", "missing-2"])).toBe(false);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["missing", "missing"])).toBe(false);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["a-removed"])).toBe(false);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["b-queued"])).toBe(false);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["a-queued"])).toBe(true);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["missing", "b-queued", "a-removed", "a-queued", "a-queued"])).toBe(true);
  expect(ctx.repos.projects.hasAnyMedia(activeA.id, ["a-queued", "a-queued"])).toBe(true);

  const emptyActivity = await captureQueries(ctx, () => ctx.repos.projects.hasAnyMedia(activeA.id, []));
  expect(emptyActivity.queries).toHaveLength(0);

  // Empty source_cache_requests
  recoverSourcePreviews(ctx);
  recoverSourcePreviews(ctx, activeA.id);
  await settle(ctx);
  expect(encoded).toEqual([]);
  const beforeActivities = await withActivity(ctx, ctx.repos.projects.summaries());
  expect(beforeActivities.every(s => s.activity === undefined)).toBe(true);

  // Populate source_cache_requests across active, paused, deleted, and alive-worker rows
  const insertReq = ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES (?, ?)");
  insertReq.run("a-queued", null);
  insertReq.run("a-queued-2", null);
  insertReq.run("a-alive", process.pid);
  insertReq.run("b-queued", null);
  insertReq.run("p-queued", null);
  insertReq.run("d-queued", null);

  // withActivity reports caching across matching projects, deduplicating multiple rows in activeA
  const listed = await withActivity(ctx, ctx.repos.projects.summaries());
  const activityById = new Map(listed.map(s => [s.id, s.activity]));
  expect(activityById.get(activeA.id)).toEqual([{ kind: "caching", count: 3, fraction: 0 }]);
  expect(activityById.get(activeB.id)).toEqual([{ kind: "caching", count: 1, fraction: 0 }]);
  expect(activityById.get(idleC.id)).toBeUndefined();
  expect(activityById.get(paused.id)).toEqual([{ kind: "caching", count: 1, fraction: 0, paused: true }]);
  expect(activityById.has(deleted.id)).toBe(false);
  // Passing a deleted project summary directly preserves the existing query contract (no deleted_at filter).
  const [deletedWithActivity] = await withActivity(ctx, [deletedSummary]);
  expect(deletedWithActivity?.activity).toEqual([{ kind: "caching", count: 1, fraction: 0 }]);

  // recoverSourcePreviews scoped to activeB only recovers activeB's unowned request
  recoverSourcePreviews(ctx, activeB.id);
  await settle(ctx);
  expect(encoded).toEqual(["b-queued"]);

  // Scoped to paused or deleted recovers nothing
  recoverSourcePreviews(ctx, paused.id);
  recoverSourcePreviews(ctx, deleted.id);
  await settle(ctx);
  expect(encoded).toEqual(["b-queued"]);

  // Library-wide recoverSourcePreviews skips alive workers, paused projects, and deleted projects
  recoverSourcePreviews(ctx);
  await settle(ctx);
  expect([...encoded].sort()).toEqual(["a-queued", "a-queued-2", "b-queued"]);

  const remaining = (
    ctx.db.prepare("SELECT media_id FROM source_cache_requests ORDER BY media_id").all() as Array<{ media_id: string }>
  ).map(r => r.media_id);
  expect(remaining).toEqual(["a-alive", "d-queued", "p-queued"]);
});
