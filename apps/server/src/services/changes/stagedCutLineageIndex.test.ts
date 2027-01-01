import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@scarlet/shared";
import { createProject, type Change, type Project } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../../app.js";
import type { Ctx } from "../../context.js";
import { CARRIED, REVISED } from "./common.js";
import { retireOtherVersions } from "./leftOutAndRepairs.js";
import { revisedPass } from "./stagedCutLineage.js";

let dir: string;
let ctx: Ctx;
let project: Project;

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();

function putChange(overrides: Partial<Change> & Pick<Change, "id">): Change {
  return ctx.repos.changes.put({
    projectId: project.id,
    fromVersion: "ver_1",
    toVersion: `ver_${overrides.id}`,
    intent: "suggestion",
    description: "Cut the pause.",
    author: { type: "agent", id: "scarlet", name: "Scarlet" },
    noteIds: [],
    ranges: [],
    renders: [],
    state: "ready",
    cutReasons: [{ start: 1, end: 2, reason: "Pause" }],
    createdAt: at(1),
    ...overrides,
  });
}

function putTask(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return ctx.repos.tasks.put({
    projectId: project.id,
    kind: "revise",
    agent: "claude",
    instruction: "Tighten cut 1.",
    state: "done",
    createdBy: { type: "human", name: "Editor" },
    context: {},
    changeIds: [],
    createdAt: at(1),
    ...overrides,
  });
}

function captureChangeSelects(fn: () => void): string[] {
  const spy = vi.spyOn(ctx.db, "prepare");
  try {
    fn();
    return [...new Set(spy.mock.calls.map(([sql]) => sql))].filter(sql => /^SELECT json\b.*FROM changes\b/s.test(sql));
  } finally {
    spy.mockRestore();
  }
}

function explain(sql: string): string[] {
  const params = Array(sql.split("?").length - 1).fill("x");
  return (ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(row => row.detail);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-lineage-idx-"));
  ctx = createApp({ dataDir: join(dir, "library"), skillsSeedDir: join(dir, "seed"), env: {}, log: () => {} }).ctx;
  project = ctx.repos.projects.insert(createProject("Interview"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

it("seeks composite indexes for revisedPass and retireOtherVersions before and after ANALYZE", () => {
  const other = ctx.repos.projects.insert(createProject("Other"));
  ctx.db.transaction(() => {
    for (let i = 0; i < 200; i++) {
      const pid = i % 2 === 0 ? project.id : other.id;
      putTask({
        id: `tsk_bg_${i}`,
        projectId: pid,
        context: { changeId: `chg_bg_${i}`, cutIndex: 0 },
        createdAt: at(i),
      });
      putChange({
        id: `chg_bg_${i}`,
        projectId: pid,
        state: i % 4 === 0 ? "approved" : "rejected",
        taskId: `tsk_bg_${i}`,
        createdAt: at(i),
      });
    }
    putTask({ id: "tsk_rev", context: { changeId: "chg_root", cutIndex: 0 }, changeIds: ["chg_next"], createdAt: at(500) });
    putChange({ id: "chg_root", state: "rejected", rejectReason: REVISED, replacedBy: "chg_next", createdAt: at(499) });
    putChange({ id: "chg_next", state: "ready", taskId: "tsk_rev", createdAt: at(501) });
    putChange({ id: "chg_applied", state: "approved", fromVersion: "ver_ret", threadId: "thr_ret", createdAt: at(600) });
  })();

  const root = ctx.repos.changes.get("chg_root")!;
  const applied = ctx.repos.changes.get("chg_applied")!;

  const revisedSqls = captureChangeSelects(() => { expect(revisedPass(ctx, root)?.id).toBe("chg_next"); });
  const taskLinkedSql = revisedSqls.find(sql => sql.includes("SELECT +id FROM tasks"));
  expect(taskLinkedSql).toBeDefined();

  const retireSqls = captureChangeSelects(() => { expect(retireOtherVersions(ctx, applied)).toEqual([]); });
  expect(retireSqls).toHaveLength(1);

  for (const mode of ["NO_ANALYZE", "WITH_ANALYZE"] as const) {
    if (mode === "WITH_ANALYZE") ctx.db.exec("ANALYZE");
    const revisedPlan = explain(taskLinkedSql!);
    expect(revisedPlan, mode).toContain("SEARCH changes USING INDEX changes_by_task (project_id=? AND <expr>=?)");
    expect(revisedPlan, mode).toContain("SEARCH tasks USING INDEX tasks_by_revised_cut (project_id=? AND <expr>=?)");
    expect(revisedPlan, mode).not.toContain("SEARCH changes USING INDEX changes_by_task (project_id=?)");

    const retirePlan = explain(retireSqls[0]!);
    expect(retirePlan, mode).toContain("SEARCH changes USING INDEX changes_project_state (project_id=? AND state=?)");
    expect(retirePlan, mode).not.toContain("SEARCH changes USING INDEX changes_by_task (project_id=?)");
  }
});

it("filters replacedBy lookups to matching revised or revising passes in the same project, intent, and version", () => {
  const other = ctx.repos.projects.insert(createProject("Other"));
  putChange({ id: "chg_other_proj", projectId: other.id, state: "ready", createdAt: at(10) });
  putChange({ id: "chg_other_intent", intent: "requested", state: "ready", createdAt: at(10) });
  putChange({ id: "chg_other_ver", fromVersion: "ver_2", state: "ready", createdAt: at(10) });
  putChange({ id: "chg_valid", state: "ready", createdAt: at(10) });

  expect(revisedPass(ctx, putChange({ id: "chg_p1", state: "rejected", rejectReason: REVISED, replacedBy: "chg_other_proj" }))).toBeUndefined();
  expect(revisedPass(ctx, putChange({ id: "chg_p2", state: "rejected", rejectReason: REVISED, replacedBy: "chg_other_intent" }))).toBeUndefined();
  expect(revisedPass(ctx, putChange({ id: "chg_p3", state: "rejected", rejectReason: REVISED, replacedBy: "chg_other_ver" }))).toBeUndefined();
  expect(revisedPass(ctx, putChange({ id: "chg_p4", state: "rejected", rejectReason: REVISED, replacedBy: "chg_missing" }))).toBeUndefined();
  expect(revisedPass(ctx, putChange({ id: "chg_p5", state: "rejected", rejectReason: REVISED }))).toBeUndefined();

  // Neither REVISED nor "revising" must skip the direct replacedBy lookup altogether.
  const getSpy = vi.spyOn(ctx.repos.changes, "get");
  expect(revisedPass(ctx, putChange({ id: "chg_p6", state: "ready", replacedBy: "chg_valid" }))).toBeUndefined();
  expect(revisedPass(ctx, putChange({ id: "chg_p7", state: "rejected", rejectReason: CARRIED, replacedBy: "chg_valid" }))).toBeUndefined();
  expect(getSpy).not.toHaveBeenCalled();

  // Both REVISED and "revising" follow a valid direct replacement, and cycles terminate.
  expect(revisedPass(ctx, putChange({ id: "chg_p8", state: "rejected", rejectReason: REVISED, replacedBy: "chg_valid" }))?.id).toBe("chg_valid");
  expect(revisedPass(ctx, putChange({ id: "chg_p9", state: "revising", replacedBy: "chg_valid" }))?.id).toBe("chg_valid");
  const cycA = putChange({ id: "chg_cyc_a", state: "rejected", rejectReason: REVISED, replacedBy: "chg_cyc_b" });
  putChange({ id: "chg_cyc_b", state: "rejected", rejectReason: REVISED, replacedBy: "chg_cyc_a" });
  expect(revisedPass(ctx, cycA)).toBeUndefined();
});

it("preserves binary createdAt ASC ordering, early return, tie-breaking, and deduplication when merging replacedBy with task successors", () => {
  // 1. replacedBy older than task-linked successor: replacedBy is visited first and wins early return.
  const r1 = putChange({ id: "chg_r1", state: "revising", replacedBy: "chg_r1_dir", createdAt: at(1) });
  putTask({ id: "tsk_r1", context: { changeId: r1.id, cutIndex: 0 }, createdAt: at(2) });
  putChange({ id: "chg_r1_dir", state: "approved", createdAt: at(10) });
  putChange({ id: "chg_r1_tsk", state: "approved", taskId: "tsk_r1", createdAt: at(20) });
  expect(revisedPass(ctx, r1)?.id).toBe("chg_r1_dir");
  expect(revisedPass(ctx, r1, "chg_r1_tsk")?.id).toBe("chg_r1_dir");

  // 2. replacedBy newer than task-linked successor: task-linked wins early return.
  const r2 = putChange({ id: "chg_r2", state: "revising", replacedBy: "chg_r2_dir", createdAt: at(1) });
  putTask({ id: "tsk_r2", context: { changeId: r2.id, cutIndex: 0 }, createdAt: at(2) });
  putChange({ id: "chg_r2_tsk", state: "approved", taskId: "tsk_r2", createdAt: at(10) });
  putChange({ id: "chg_r2_dir", state: "approved", createdAt: at(20) });
  expect(revisedPass(ctx, r2)?.id).toBe("chg_r2_tsk");

  // 3. When both are ready, newer createdAt wins; equal createdAt keeps the first-seen row (byTask before appended replacedBy).
  const r3 = putChange({ id: "chg_r3", state: "revising", replacedBy: "chg_r3_dir", createdAt: at(1) });
  putTask({ id: "tsk_r3", context: { changeId: r3.id, cutIndex: 0 }, createdAt: at(2) });
  putChange({ id: "chg_r3_tsk", state: "ready", taskId: "tsk_r3", createdAt: at(10) });
  putChange({ id: "chg_r3_dir", state: "ready", createdAt: at(20) });
  expect(revisedPass(ctx, r3)?.id).toBe("chg_r3_dir");

  const r4 = putChange({ id: "chg_r4", state: "revising", replacedBy: "chg_r4_dir", createdAt: at(1) });
  putTask({ id: "tsk_r4", context: { changeId: r4.id, cutIndex: 0 }, createdAt: at(2) });
  putChange({ id: "chg_r4_tsk", state: "ready", taskId: "tsk_r4", createdAt: at(15) });
  putChange({ id: "chg_r4_dir", state: "ready", createdAt: at(15) });
  expect(revisedPass(ctx, r4)?.id).toBe("chg_r4_tsk");

  // 4. replacedBy already present in task-linked results is not duplicated or fetched again, and keeps its sorted slot.
  const r5 = putChange({ id: "chg_r5", state: "rejected", rejectReason: REVISED, replacedBy: "chg_r5_mid", createdAt: at(1) });
  putTask({ id: "tsk_r5_a", context: { changeId: r5.id, cutIndex: 0 }, createdAt: at(2) });
  putTask({ id: "tsk_r5_b", context: { changeId: r5.id, cutIndex: 0 }, createdAt: at(3) });
  putChange({ id: "chg_r5_old", state: "approved", taskId: "tsk_r5_a", createdAt: at(10) });
  putChange({ id: "chg_r5_mid", state: "approved", taskId: "tsk_r5_b", createdAt: at(20) });
  const getSpy = vi.spyOn(ctx.repos.changes, "get");
  expect(revisedPass(ctx, r5)?.id).toBe("chg_r5_old");
  expect(getSpy).not.toHaveBeenCalled();
});

it("retires only unreplaced ready or revising sibling passes matching the applied pass", () => {
  const other = ctx.repos.projects.insert(createProject("Other"));
  const applied = putChange({ id: "chg_app", state: "approved", fromVersion: "ver_p", threadId: "thr_1", createdAt: at(100) });

  // Should retire: ready sibling, and revising sibling with no replacement made by a revise task.
  putChange({ id: "chg_ready", state: "ready", fromVersion: "ver_p", threadId: "thr_1", createdAt: at(10) });
  putChange({ id: "chg_rev_open", state: "revising", fromVersion: "ver_p", threadId: "thr_1", createdAt: at(20) });
  // A non-revise task referencing chg_rev_open does not protect it.
  putTask({ id: "tsk_edit_ref", kind: "edit", context: { changeId: "chg_rev_open", cutIndex: 0 }, createdAt: at(21) });
  putChange({ id: "chg_edit_made", state: "ready", fromVersion: "ver_other", threadId: "thr_other", taskId: "tsk_edit_ref", createdAt: at(22) });

  // Should NOT retire: revising sibling that already has a replacement made by a revise task.
  putChange({ id: "chg_rev_done", state: "revising", fromVersion: "ver_p", threadId: "thr_1", createdAt: at(30) });
  putTask({ id: "tsk_rev_ref", kind: "revise", context: { changeId: "chg_rev_done", cutIndex: 0 }, createdAt: at(31) });
  putChange({ id: "chg_rev_made", state: "approved", fromVersion: "ver_p", threadId: "thr_1", taskId: "tsk_rev_ref", createdAt: at(32) });

  // Should NOT retire: other states, threads, versions, projects, intents, or empty cutReasons.
  for (const state of ["proposed", "rendering", "approved", "rejected", "failed"] as const) {
    putChange({ id: `chg_state_${state}`, state, fromVersion: "ver_p", threadId: "thr_1", createdAt: at(40) });
  }
  putChange({ id: "chg_diff_thread", state: "ready", fromVersion: "ver_p", threadId: "thr_2", createdAt: at(41) });
  putChange({ id: "chg_diff_ver", state: "ready", fromVersion: "ver_q", threadId: "thr_1", createdAt: at(42) });
  putChange({ id: "chg_diff_proj", projectId: other.id, state: "ready", fromVersion: "ver_p", threadId: "thr_1", createdAt: at(43) });
  putChange({ id: "chg_diff_intent", state: "ready", intent: "requested", fromVersion: "ver_p", threadId: "thr_1", createdAt: at(44) });
  putChange({ id: "chg_no_cuts", state: "ready", fromVersion: "ver_p", threadId: "thr_1", cutReasons: [], createdAt: at(45) });

  const retired = retireOtherVersions(ctx, applied);
  expect(retired.map(c => c.id)).toEqual(["chg_ready", "chg_rev_open"]);
  expect(ctx.repos.changes.get("chg_ready")).toMatchObject({
    state: "rejected",
    rejectedFrom: "ready",
    rejectReason: "Another version of this pass was applied.",
    replacedBy: "chg_app",
  });
  expect(ctx.repos.changes.get("chg_rev_open")).toMatchObject({
    state: "rejected",
    rejectedFrom: "revising",
    rejectReason: "Another version of this pass was applied.",
    replacedBy: "chg_app",
  });
  expect(ctx.repos.changes.get("chg_rev_done")?.state).toBe("revising");
  expect(ctx.repos.changes.get("chg_app")?.state).toBe("approved");
  expect(ctx.repos.changes.get("chg_state_proposed")?.state).toBe("proposed");
  expect(ctx.repos.changes.get("chg_state_rendering")?.state).toBe("rendering");
  expect(ctx.repos.changes.get("chg_diff_thread")?.state).toBe("ready");
  expect(ctx.repos.changes.get("chg_diff_ver")?.state).toBe("ready");
  expect(ctx.repos.changes.get("chg_diff_proj")?.state).toBe("ready");
  expect(ctx.repos.changes.get("chg_diff_intent")?.state).toBe("ready");
  expect(ctx.repos.changes.get("chg_no_cuts")?.state).toBe("ready");
});
