import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { Task } from "@scarlet/shared";
import { createProject } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { Db } from "../db.js";
import { appendTaskEvent } from "./tasks.js";
import { editWatchIdsFor, runTaskIds } from "./watchReviewCheck.js";

const CHECKS_TASK_INDEX = `CREATE INDEX IF NOT EXISTS tasks_by_checks_task
  ON tasks(project_id, json_extract(json, '$.context.checksTaskId'))
  WHERE json_extract(json, '$.context.checksTaskId') IS NOT NULL`;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()!();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "scarlet-watch-review-index-"));
  const dataDir = join(dir, "library");
  const app: ScarletApp = createApp({ dataDir, skillsSeedDir: join(dir, "empty"), env: {}, log: () => {} });
  cleanups.push(async () => {
    await app.ctx.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { ctx } = app;
  const projectId = ctx.repos.projects.insert(createProject("Target")).id;
  const otherProjectId = ctx.repos.projects.insert(createProject("Other")).id;
  return { ctx, dbPath: ctx.paths.db, projectId, otherProjectId };
}

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 25, 0, 0, seconds)).toISOString();

function putTask(
  ctx: ScarletApp["ctx"],
  id: string,
  over: Partial<Task> & Pick<Task, "projectId" | "kind">,
): Task {
  return ctx.repos.tasks.put({
    id,
    agent: over.kind === "listen_check" ? "gemini" : "codex",
    instruction: "Task",
    context: {},
    state: "done",
    createdBy: { type: "human", name: "Editor" },
    hostId: null,
    changeIds: [],
    question: null,
    summary: null,
    createdAt: at(0),
    ...over,
  });
}

function addWatch(
  ctx: ScarletApp["ctx"],
  id: string,
  opts: {
    projectId: string;
    checksTaskId?: string;
    createdAt: string;
    kind?: Task["kind"];
    state?: Task["state"];
    summary?: string | null;
    watchCheck?: Task["context"]["watchCheck"] | null;
    listenCheck?: Task["context"]["listenCheck"];
    delivery?: false | Record<string, unknown>;
  },
): Task {
  const watchCheck = opts.watchCheck === undefined
    ? { version: "ver_1", from: 0, to: 10, question: "Anything off?" }
    : (opts.watchCheck ?? undefined);
  const finalState = opts.state ?? "done";
  const task = putTask(ctx, id, {
    projectId: opts.projectId,
    kind: opts.kind ?? "listen_check",
    state: opts.delivery === false ? finalState : "running",
    createdAt: opts.createdAt,
    summary: opts.summary === undefined ? "SEEN\nLooks good." : opts.summary,
    context: {
      ...(opts.checksTaskId !== undefined ? { checksTaskId: opts.checksTaskId } : {}),
      ...(watchCheck ? { watchCheck } : {}),
      ...(opts.listenCheck ? { listenCheck: opts.listenCheck } : {}),
    },
  });
  if (opts.delivery === false) return task;
  appendTaskEvent(ctx, task, {
    type: "log",
    text: "",
    data: {
      kind: "helper_delivery",
      ...(watchCheck ?? {}),
      video: true,
      audio: true,
      ...(opts.delivery ?? {}),
    },
  });
  return finalState === "running" ? task : ctx.repos.tasks.put({ ...task, state: finalState });
}

it("uses tasks_project_state now and tasks_by_checks_task when present under NO_ANALYZE and WITH_ANALYZE", () => {
  const { ctx, dbPath, projectId } = setup();
  const root = putTask(ctx, "tsk_root", { projectId, kind: "edit", state: "running", createdAt: at(1) });
  addWatch(ctx, "tsk_watch_1", { projectId, checksTaskId: root.id, createdAt: at(2) });

  // Seed unrelated done tasks across 20 projects so ANALYZE reflects realistic selectivity.
  const bulkProject = ctx.db.prepare(
    "INSERT INTO projects (id, name, settings, created_at, updated_at) VALUES (?, ?, '{}', ?, ?)",
  );
  const bulkTask = ctx.db.prepare(
    "INSERT INTO tasks (id, project_id, kind, agent, state, host_id, json, created_at) VALUES (?, ?, ?, ?, 'done', NULL, ?, ?)",
  );
  ctx.db.transaction(() => {
    for (let p = 0; p < 20; p++) {
      const pid = p === 0 ? projectId : `prj_bulk_${p}`;
      if (p > 0) bulkProject.run(pid, `Bulk ${p}`, at(0), at(0));
      for (let i = 0; i < 40; i++) {
        const id = `tsk_bulk_${p}_${i}`;
        const ts = at(100 + p * 40 + i);
        const doc = {
          id, projectId: pid, kind: "edit", agent: "codex", state: "done",
          instruction: "Edit", context: {}, createdBy: { type: "human", name: "Editor" },
          hostId: null, changeIds: [], question: null, summary: "Done.", createdAt: ts,
        };
        bulkTask.run(id, pid, "edit", "codex", JSON.stringify(doc), ts);
      }
    }
  }, "immediate")();

  const prepareSpy = vi.spyOn(ctx.db, "prepare");
  expect(editWatchIdsFor(ctx, root)).toEqual(["tsk_watch_1"]);
  const query = prepareSpy.mock.calls.find(([sql]) => sql.includes("kind = 'listen_check'"))?.[0];
  prepareSpy.mockRestore();

  expect(query).toBeDefined();
  expect(query).not.toContain("INDEXED BY");
  expect(query).not.toContain("+state");
  expect(query).toContain("ORDER BY +created_at ASC, rowid ASC");

  // Verify tasks.created_at is TEXT NOT NULL with default BINARY collation and preserves SorterOpen k(2,B,B).
  const createdAtCol = (ctx.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string; type: string; notnull: number }>)
    .find(col => col.name === "created_at");
  expect(createdAtCol).toMatchObject({ type: "TEXT", notnull: 1 });
  const opcodes = ctx.db.prepare(`EXPLAIN ${query}`).all(projectId, JSON.stringify([root.id])) as Array<{ opcode: string; p4: string | null }>;
  expect(opcodes).toContainEqual(expect.objectContaining({ opcode: "SorterOpen", p4: "k(2,B,B)" }));

  // Use a bare Db connection so fresh planner state (and sqlite_stat1) is loaded without re-creating dropped indexes.
  const planOnFreshConn = () => {
    const conn = new Db(dbPath);
    try {
      return (conn.prepare(`EXPLAIN QUERY PLAN ${query}`).all(projectId, JSON.stringify([root.id])) as Array<{ detail: string }>)
        .map(row => row.detail);
    } finally {
      conn.close();
    }
  };

  // 1. NO_ANALYZE without tasks_by_checks_task.
  ctx.db.exec("DROP INDEX IF EXISTS tasks_by_checks_task");
  expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
  const noAnalyzeNoIdx = planOnFreshConn();
  expect(noAnalyzeNoIdx).toContain("SEARCH tasks USING INDEX tasks_project_state (project_id=? AND state=?)");
  expect(noAnalyzeNoIdx.join("\n")).not.toContain("tasks_state (");

  // 2. NO_ANALYZE with tasks_by_checks_task.
  ctx.db.exec(CHECKS_TASK_INDEX);
  const noAnalyzeWithIdx = planOnFreshConn();
  expect(noAnalyzeWithIdx).toContain("SEARCH tasks USING INDEX tasks_by_checks_task (project_id=? AND <expr>=?)");
  expect(noAnalyzeWithIdx.join("\n")).not.toContain("tasks_state (");

  // 3. WITH_ANALYZE with tasks_by_checks_task.
  ctx.db.exec("ANALYZE");
  expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeDefined();
  const withAnalyzeWithIdx = planOnFreshConn();
  expect(withAnalyzeWithIdx).toContain("SEARCH tasks USING INDEX tasks_by_checks_task (project_id=? AND <expr>=?)");
  expect(withAnalyzeWithIdx.join("\n")).not.toContain("tasks_state (");

  // 4. WITH_ANALYZE without tasks_by_checks_task.
  ctx.db.exec("DROP INDEX tasks_by_checks_task");
  const withAnalyzeNoIdx = planOnFreshConn();
  expect(withAnalyzeNoIdx).toContain("SEARCH tasks USING INDEX tasks_project_state (project_id=? AND state=?)");
  expect(withAnalyzeNoIdx.join("\n")).not.toContain("tasks_state (");
});

it("preserves exact ordering, rowid tie-breaking, and filtering parity across run attempts and hand-offs", () => {
  const { ctx, projectId, otherProjectId } = setup();
  const root = putTask(ctx, "tsk_root", { projectId, kind: "edit", state: "failed", createdAt: at(1) });
  const resumed = putTask(ctx, "tsk_resumed", { projectId, kind: "edit", state: "running", resumeRootId: root.id, createdAt: at(2) });
  const handOff = putTask(ctx, "tsk_handoff", { projectId, kind: "hand_off", state: "done", context: { checksTaskId: root.id }, createdAt: at(3) });
  const unrelated = putTask(ctx, "tsk_unrelated", { projectId, kind: "edit", state: "done", createdAt: at(4) });

  // Matching watches inserted out of timestamp order; identical timestamps must break ties by rowid ASC (z before a).
  addWatch(ctx, "tsk_watch_late", { projectId, checksTaskId: handOff.id, createdAt: at(30) });
  addWatch(ctx, "tsk_watch_tie_z", { projectId, checksTaskId: root.id, createdAt: at(20) });
  addWatch(ctx, "tsk_watch_tie_a", { projectId, checksTaskId: resumed.id, createdAt: at(20), summary: "SEEN AND HEARD\nBoth good." });
  addWatch(ctx, "tsk_watch_early", { projectId, checksTaskId: root.id, createdAt: at(10) });

  // Excluded: wrong kind.
  addWatch(ctx, "tsk_ex_kind_edit", { projectId, checksTaskId: root.id, createdAt: at(11), kind: "edit" });
  addWatch(ctx, "tsk_ex_kind_review", { projectId, checksTaskId: root.id, createdAt: at(12), kind: "watch_review_check" });
  // Excluded: wrong state.
  addWatch(ctx, "tsk_ex_queued", { projectId, checksTaskId: root.id, createdAt: at(13), state: "queued" });
  addWatch(ctx, "tsk_ex_running", { projectId, checksTaskId: root.id, createdAt: at(14), state: "running" });
  addWatch(ctx, "tsk_ex_failed", { projectId, checksTaskId: root.id, createdAt: at(15), state: "failed" });
  addWatch(ctx, "tsk_ex_cancelled", { projectId, checksTaskId: root.id, createdAt: at(16), state: "cancelled" });
  // Excluded: non-matching or missing checksTaskId.
  addWatch(ctx, "tsk_ex_other_task", { projectId, checksTaskId: unrelated.id, createdAt: at(17) });
  addWatch(ctx, "tsk_ex_no_checks_id", { projectId, createdAt: at(18) });
  // Excluded: different projectId with matching checksTaskId.
  addWatch(ctx, "tsk_ex_other_project", { projectId: otherProjectId, checksTaskId: root.id, createdAt: at(19) });
  // Excluded: missing watchCheck.version (raw-source watch or audio-only listenCheck).
  addWatch(ctx, "tsk_ex_source_watch", {
    projectId, checksTaskId: root.id, createdAt: at(21),
    watchCheck: { mediaId: "cam_1", from: 0, to: 10, question: "Raw clip?" },
  });
  addWatch(ctx, "tsk_ex_listen_only", {
    projectId, checksTaskId: root.id, createdAt: at(22),
    watchCheck: null, listenCheck: { version: "ver_1", from: 0, to: 10, question: "Audio?" },
    summary: "HEARD\nClean.",
  });
  // Excluded: helperAnswer lacks an answer.
  addWatch(ctx, "tsk_ex_no_delivery", { projectId, checksTaskId: root.id, createdAt: at(23), delivery: false });
  addWatch(ctx, "tsk_ex_partial_delivery", { projectId, checksTaskId: root.id, createdAt: at(24), delivery: { from: 0, to: 5 } });
  addWatch(ctx, "tsk_ex_no_video", { projectId, checksTaskId: root.id, createdAt: at(25), delivery: { video: false } });
  addWatch(ctx, "tsk_ex_done_summary", { projectId, checksTaskId: root.id, createdAt: at(26), summary: "Done." });
  addWatch(ctx, "tsk_ex_not_seen", { projectId, checksTaskId: root.id, createdAt: at(27), summary: "NOT SEEN\nMissing clip." });
  addWatch(ctx, "tsk_ex_no_audio_for_heard", {
    projectId, checksTaskId: root.id, createdAt: at(28),
    summary: "SEEN AND HEARD\nBoth?", delivery: { video: true, audio: false },
  });

  const expected = ["tsk_watch_early", "tsk_watch_tie_z", "tsk_watch_tie_a", "tsk_watch_late"];
  expect(editWatchIdsFor(ctx, resumed)).toEqual(expected);

  // Confirm raw SQL ordering matches the baseline `created_at ASC, rowid ASC` query.
  const ids = JSON.stringify(runTaskIds(ctx, resumed));
  const baselineIds = (ctx.db.prepare(
    `SELECT id FROM tasks WHERE project_id = ? AND kind = 'listen_check' AND state = 'done'
      AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))
      ORDER BY created_at ASC, rowid ASC`,
  ).all(projectId, ids) as Array<{ id: string }>).map(row => row.id);
  const rewrittenIds = (ctx.db.prepare(
    `SELECT id FROM tasks WHERE project_id = ? AND kind = 'listen_check' AND state = 'done'
      AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))
      ORDER BY +created_at ASC, rowid ASC`,
  ).all(projectId, ids) as Array<{ id: string }>).map(row => row.id);
  expect(rewrittenIds).toEqual(baselineIds);

  // Confirm identical results when tasks_by_checks_task is added in the test DB.
  ctx.db.exec(CHECKS_TASK_INDEX);
  expect(editWatchIdsFor(ctx, resumed)).toEqual(expected);
});

it("returns [] without running the main watch SELECT when runTaskIds is empty", () => {
  const { ctx, projectId, otherProjectId } = setup();
  const root = putTask(ctx, "tsk_root", { projectId, kind: "edit", state: "running", createdAt: at(1) });
  addWatch(ctx, "tsk_watch_1", { projectId, checksTaskId: root.id, createdAt: at(2) });

  const missingTask: Task = { ...root, id: "tsk_missing" };
  const wrongProjectTask: Task = { ...root, projectId: otherProjectId };

  for (const candidate of [missingTask, wrongProjectTask]) {
    expect(runTaskIds(ctx, candidate)).toEqual([]);
    const prepareSpy = vi.spyOn(ctx.db, "prepare");
    const selectSpy = vi.spyOn(ctx.repos.tasks, "select");
    expect(editWatchIdsFor(ctx, candidate)).toEqual([]);
    const mainQueries = prepareSpy.mock.calls.filter(([sql]) => sql.includes("kind = 'listen_check'"));
    const mainSelects = selectSpy.mock.calls.filter(([where]) => where?.includes("listen_check"));
    expect(mainQueries).toHaveLength(0);
    expect(mainSelects).toHaveLength(0);
    prepareSpy.mockRestore();
    selectSpy.mockRestore();
  }
});
