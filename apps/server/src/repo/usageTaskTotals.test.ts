import { afterEach, expect, it, vi } from "vitest";
import { openDb, type Db } from "../db.js";
import type { PriceLookup } from "./modelPrices.js";
import { UsageRepo } from "./usage.js";

const dbs: Db[] = [];

afterEach(() => {
  while (dbs.length) dbs.pop()!.close();
});

const prices: PriceLookup = {
  rates(model, tier) {
    if (model === "sample-model") return tier === "priority" ? [2_000_000, 4_000_000, 200_000, 500_000] : [1_000_000, 2_000_000, 100_000, 250_000];
    if (model === "sample-model-b") return [500_000, 1_000_000, 50_000, 0];
    if (model === "sample-model-c") return tier === "fast" ? [600_000, 800_000, 0, 0] : [300_000, 400_000, 0, 0];
    return undefined;
  },
  missed() {},
};

function seed() {
  const db = openDb(":memory:");
  dbs.push(db);
  const usage = new UsageRepo(db, prices);
  const insertProject = db.prepare(
    "INSERT INTO projects (id, name, settings, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
  );
  const insertTask = db.prepare(
    "INSERT INTO tasks (id, project_id, kind, agent, state, json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertUsage = db.prepare(
    `INSERT INTO task_usage (id, task_id, project_id, thread_id, agent, model, run_started_at,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let seq = 0;
  const at = () => new Date(Date.UTC(2026, 11, 25, 0, 0, ++seq)).toISOString();
  const kinds = ["edit", "revise", "listen_check", "watch_review_check", "learning_check", "transcribe", "hand_off"] as const;
  const states = ["done", "done", "done", "cancelled", "failed", "running", "queued"] as const;

  const putTask = (id: string, projectId: string, kind: string, context: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const createdAt = at();
    insertTask.run(
      id, projectId, kind, "codex", "done",
      JSON.stringify({ id, projectId, kind, agent: "codex", state: "done", model: "sample-model", context, createdAt, ...extra }),
      createdAt,
    );
    return createdAt;
  };
  const putUsage = (
    id: string, taskId: string, projectId: string, threadId: string, model: string,
    counts: readonly [input: number, output: number, cacheRead: number, cacheWrite: number, reasoning: number],
  ) => {
    const stamp = at();
    insertUsage.run(id, taskId, projectId, threadId, "codex", model, stamp, ...counts, stamp);
    return stamp;
  };

  let editFirstAt = "";
  let editSecondAt = "";
  let hoLastAt = "";
  let otherEditId = "";

  db.transaction(() => {
    // Seed multiple projects with enough rows that ANALYZE reflects real selectivity.
    for (let p = 0; p < 12; p++) {
      const pid = `prj_${String(p).padStart(2, "0")}`;
      const created = at();
      insertProject.run(pid, `Project ${p}`, JSON.stringify({ width: 1920, height: 1080, fps: 30 }), created, created);
      for (let t = 0; t < 200; t++) {
        const tid = `tsk_bg_${p}_${t}`;
        const kind = kinds[t % kinds.length]!;
        const state = states[t % states.length]!;
        const stamp = at();
        const context = kind === "hand_off" ? { checksTaskId: `tsk_bg_${p}_${Math.max(0, t - 6)}` } : {};
        insertTask.run(tid, pid, kind, "codex", state, JSON.stringify({ id: tid, projectId: pid, kind, agent: "codex", state, context, createdAt: stamp }), stamp);
        if (t % 2 === 0) insertUsage.run(`use_bg_${p}_${t}`, tid, pid, tid, "codex", "sample-model", stamp, 10, 2, 0, 0, 0, stamp);
      }
    }

    putTask("tsk_edit", "prj_00", "edit", {}, { serviceTier: "priority" });
    editFirstAt = putUsage("use_edit_1", "tsk_edit", "prj_00", "tsk_edit", "sample-model", [100, 20, 50, 10, 5]);
    editSecondAt = putUsage("use_edit_2", "tsk_edit", "prj_00", "tsk_edit", "sample-model-b", [40, 10, 0, 0, 2]);

    putTask("tsk_ho_1", "prj_00", "hand_off", { checksTaskId: "tsk_edit", handOff: { typeId: "titles", name: "Titles", brief: "a" } });
    putUsage("use_ho_1", "tsk_ho_1", "prj_00", "tsk_edit", "sample-model-b", [30, 5, 20, 0, 1]);

    putTask("tsk_ho_2", "prj_00", "hand_off", { checksTaskId: "tsk_edit", handOff: { typeId: "color", name: "Color", brief: "b" } }, { fast: true });
    hoLastAt = putUsage("use_ho_2", "tsk_ho_2", "prj_00", "tsk_edit", "sample-model-c", [15, 10, 0, 0, 3]);

    // Non-hand-off helper referencing the same edit task stays separate.
    putTask("tsk_listen", "prj_00", "listen_check", { checksTaskId: "tsk_edit" });
    putUsage("use_listen", "tsk_listen", "prj_00", "tsk_edit", "sample-model-c", [70, 12, 0, 0, 0]);

    // Another edit task in the same project and its own hand-off stay separate.
    putTask("tsk_sibling_edit", "prj_00", "edit", {});
    putTask("tsk_sibling_ho", "prj_00", "hand_off", { checksTaskId: "tsk_sibling_edit" });
    putUsage("use_sibling_ho", "tsk_sibling_ho", "prj_00", "tsk_sibling_edit", "sample-model", [999, 999, 0, 0, 0]);

    // Edit task with a hand-off in a second project.
    otherEditId = "tsk_other_edit";
    putTask(otherEditId, "prj_01", "edit", {});
    putUsage("use_other_edit", otherEditId, "prj_01", otherEditId, "sample-model", [12, 3, 0, 0, 0]);
    putTask("tsk_other_ho", "prj_01", "hand_off", { checksTaskId: otherEditId });
    putUsage("use_other_ho", "tsk_other_ho", "prj_01", otherEditId, "sample-model-b", [8, 4, 0, 0, 0]);
  })();

  return { db, usage, putTask, putUsage, editFirstAt, editSecondAt, hoLastAt, otherEditId };
}

function captureSql(db: Db, run: () => void): string {
  const spy = vi.spyOn(db, "prepare");
  try {
    run();
    const sql = spy.mock.calls.find(([text]) => text.includes("FROM task_usage"))?.[0];
    expect(sql).toBeDefined();
    return sql!;
  } finally {
    spy.mockRestore();
  }
}

function queryPlan(db: Db, sql: string, ...params: unknown[]): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map(row => row.detail)
    .join("\n");
}

it("keeps task_usage_run and avoids full-table scans under both NO_ANALYZE and WITH_ANALYZE", () => {
  const { db, usage } = seed();
  const unscopedSql = captureSql(db, () => usage.taskTotals("tsk_edit"));
  const scopedSql = captureSql(db, () => usage.taskTotals("tsk_edit", { projectId: "prj_00" }));
  const ownOnlySql = captureSql(db, () => usage.taskTotals("tsk_ho_1", { projectId: "prj_00", includeHandOffs: false }));

  expect(scopedSql).not.toContain("INDEXED BY");
  expect(scopedSql.split("OR task_id IN")[0]).not.toContain("project_id");
  expect(ownOnlySql).not.toContain("task_id IN");
  expect(ownOnlySql).not.toContain("hand_off");

  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();

  const assertPlans = (targetDb: Db, hasHandedOffIndex: boolean) => {
    const unscopedPlan = queryPlan(targetDb, unscopedSql, "tsk_edit", "tsk_edit", "tsk_edit");
    if (hasHandedOffIndex) {
      expect(unscopedPlan).toContain("SEARCH tasks USING INDEX tasks_handed_off (<expr>=?)");
      expect(unscopedPlan).not.toContain("SCAN tasks");
    } else {
      expect(unscopedPlan).toContain("SCAN tasks");
    }

    const scopedPlan = queryPlan(targetDb, scopedSql, "tsk_edit", "tsk_edit", "prj_00", "tsk_edit");
    expect(scopedPlan).toContain("SEARCH task_usage USING INDEX task_usage_run (task_id=?)");
    expect(scopedPlan).not.toContain("task_usage_project");
    expect(scopedPlan).toContain(
      hasHandedOffIndex
        ? "SEARCH tasks USING INDEX tasks_handed_off (<expr>=?)"
        : "SEARCH tasks USING INDEX tasks_project_state (project_id=?)",
    );
    expect(scopedPlan).not.toContain("SCAN tasks");

    const ownOnlyPlan = queryPlan(targetDb, ownOnlySql, "tsk_ho_1", "tsk_ho_1");
    expect(ownOnlyPlan).toContain("SEARCH task_usage USING INDEX task_usage_run (task_id=?)");
    expect(ownOnlyPlan).not.toContain("task_usage_project");
    expect(ownOnlyPlan).not.toContain("MULTI-INDEX OR");
    expect(ownOnlyPlan).not.toContain("LIST SUBQUERY");
    expect(ownOnlyPlan).not.toContain("tasks_project_state");
    expect(ownOnlyPlan).not.toContain("SCAN tasks");
    expect(ownOnlyPlan).not.toContain("SEARCH tasks ");
  };

  assertPlans(db, true);
  db.exec("ANALYZE");
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeDefined();
  assertPlans(db, true);

  // Without `tasks_handed_off`, project scoping still keeps the subquery off a full `tasks` scan.
  const withoutIndex = seed().db;
  withoutIndex.exec("DROP INDEX tasks_handed_off");
  assertPlans(withoutIndex, false);
  withoutIndex.exec("ANALYZE");
  assertPlans(withoutIndex, false);
});

it("matches 1-arg totals when scoped, excludes hand-offs when requested, and ignores other projects", () => {
  const { usage, putTask, putUsage, editFirstAt, editSecondAt, hoLastAt, otherEditId } = seed();

  const unscoped = usage.taskTotals("tsk_edit");
  const scoped = usage.taskTotals("tsk_edit", { projectId: "prj_00" });
  expect(unscoped).toEqual({
    runs: 4,
    models: ["sample-model", "sample-model-b", "sample-model-c"],
    estimatedApiCostUsd: (100 * 2 + 20 * 4 + 50 * 0.2 + 10 * 0.5)
      + (40 * 0.5 + 10 * 1)
      + (30 * 0.5 + 5 * 1 + 20 * 0.05)
      + (15 * 0.6 + 10 * 0.8),
    inputTokens: 185,
    outputTokens: 45,
    cacheReadTokens: 70,
    cacheWriteTokens: 10,
    reasoningTokens: 11,
    totalTokens: 310,
    firstAt: editFirstAt,
    lastAt: hoLastAt,
  });
  expect(scoped).toEqual(unscoped);
  expect(usage.taskTotals(otherEditId, { projectId: "prj_01" })).toEqual(usage.taskTotals(otherEditId));

  const ownOnly = usage.taskTotals("tsk_edit", { projectId: "prj_00", includeHandOffs: false });
  expect(ownOnly).toEqual({
    runs: 2,
    models: ["sample-model", "sample-model-b"],
    estimatedApiCostUsd: (100 * 2 + 20 * 4 + 50 * 0.2 + 10 * 0.5) + (40 * 0.5 + 10 * 1),
    inputTokens: 140,
    outputTokens: 30,
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
    reasoningTokens: 7,
    totalTokens: 230,
    firstAt: editFirstAt,
    lastAt: editSecondAt,
  });
  expect(usage.taskTotals("tsk_edit", { includeHandOffs: false })).toEqual(ownOnly);

  expect(usage.taskTotals("tsk_listen", { projectId: "prj_00", includeHandOffs: false })).toMatchObject({
    runs: 1, category: "hearing", totalTokens: 82,
  });
  const handOffOwn = usage.taskTotals("tsk_ho_1", { projectId: "prj_00", includeHandOffs: false });
  expect(handOffOwn).toMatchObject({ runs: 1, totalTokens: 55 });
  expect(handOffOwn).not.toHaveProperty("category");

  // A cross-project hand-off row referencing the same id is ignored when projectId is supplied,
  // while the 1-arg call remains unscoped and still includes it.
  putTask("tsk_cross_ho", "prj_01", "hand_off", { checksTaskId: "tsk_edit" });
  putUsage("use_cross_ho", "tsk_cross_ho", "prj_01", "tsk_edit", "sample-model", [500, 0, 0, 0, 0]);
  expect(usage.taskTotals("tsk_edit", { projectId: "prj_00" })).toEqual(scoped);
  expect(usage.taskTotals("tsk_edit").totalTokens).toBe(unscoped.totalTokens + 500);
});
