import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskState } from "@scarlet/shared";
import { createProject, type Change } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { startDecisionCheck } from "./learnings.js";
import * as modelValidation from "./modelValidation.js";

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

describe("startDecisionCheck and threadWaitsOnEditor indexing", () => {
  const editor = { type: "human" as const, id: "usr_1", name: "Editor" };
  const agent = { type: "agent" as const, name: "Scarlet" };
  const iso = (sec: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, sec)).toISOString();

  let dataDir: string;
  let app: ScarletApp;
  let projectId: string;

  const putTask = (id: string, overrides: Record<string, unknown>, atSec: number, pid = projectId) =>
    app.ctx.repos.tasks.put({
      id, projectId: pid, kind: "edit", agent: "claude", state: "done", hostId: null,
      instruction: `Task ${id}`, context: {}, createdBy: editor, createdAt: iso(atSec), updatedAt: iso(atSec),
      ...overrides,
    } as never);

  const putChange = (id: string, overrides: Record<string, unknown>, atSec: number, pid = projectId) =>
    app.ctx.repos.changes.put({
      id, projectId: pid, fromVersion: "v1", toVersion: "v2", description: `Change ${id}`, author: agent,
      noteIds: [], timelineEdits: [], ranges: [], state: "approved", renders: [], createdAt: iso(atSec), updatedAt: iso(atSec),
      ...overrides,
    } as never);

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "scarlet-learnings-idx-"));
    app = createApp({ dataDir: join(dataDir, "library"), skillsSeedDir: join(dataDir, "empty"), env: {}, log: () => {} });
    projectId = app.ctx.repos.projects.insert(createProject("Decision index fixture")).id;
    app.ctx.repos.skills.put({
      id: "skl_on", name: "pacing", description: "Pacing rules",
      content: "---\nname: pacing\ndescription: Pacing rules\n---\n\n- Keep tight.\n",
      scope: "team", ownerId: null, projectId: null, agents: [], enabled: true, version: 1,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("uses tasks_thread_pending without INDEXED BY before and after ANALYZE", () => {
    const { ctx } = app;
    const insert = ctx.db.prepare(
      "INSERT INTO tasks (id, project_id, kind, agent, state, host_id, json, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)",
    );
    const finished = ["done", "failed", "cancelled"] as const;
    ctx.db.transaction(() => {
      for (let i = 0; i < 250; i++) {
        const id = `tsk_done_${i}`;
        const state = finished[i % finished.length]!;
        const createdAt = iso(10 + i);
        const doc = {
          id, projectId, kind: "edit", agent: "claude", state, hostId: null,
          instruction: `Task ${i}`, context: { threadId: `tsk_other_${i % 50}` }, createdBy: editor, createdAt, updatedAt: createdAt,
        };
        insert.run(id, projectId, "edit", "claude", state, JSON.stringify(doc), createdAt);
      }
    })();
    putTask("tsk_root", { context: { threadId: "tsk_root" } }, 500);

    const prepare = vi.spyOn(ctx.db, "prepare");
    const created = startDecisionCheck(ctx, projectId, "tsk_root");
    const sqls = prepare.mock.calls.map(([sql]) => sql.replace(/\s+/g, " ").trim());
    prepare.mockRestore();

    expect(created?.kind).toBe("learning_check");
    const pendingSql = sqls.find(sql => sql.includes("FROM tasks") && sql.includes("coalesce(json_extract(json, '$.context.threadId'), id)"));
    const queuedSql = sqls.find(sql => sql.includes("FROM tasks") && sql.includes("learning_check"));
    expect(pendingSql).toBeDefined();
    expect(pendingSql).not.toContain("INDEXED BY");
    expect(queuedSql).toBeDefined();
    expect(queuedSql).not.toContain("INDEXED BY");

    const plan = (sql: string, params: unknown[]) =>
      (ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(row => row.detail).join("; ");

    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeUndefined();
    expect(plan(pendingSql!, [projectId, "tsk_root"])).toContain("SEARCH tasks USING INDEX tasks_thread_pending (project_id=? AND <expr>=?)");
    expect(plan(queuedSql!, [])).toContain("SEARCH tasks USING INDEX tasks_state (state=?)");

    ctx.db.exec("ANALYZE");
    expect(ctx.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get()).toBeDefined();
    expect(plan(pendingSql!, [projectId, "tsk_root"])).toContain("SEARCH tasks USING INDEX tasks_thread_pending (project_id=? AND <expr>=?)");
    expect(plan(queuedSql!, [])).toContain("SEARCH tasks USING INDEX tasks_state (state=?)");
  });

  it("returns early when a learning_check is already queued without reading latest, changes, or hosts", () => {
    const { ctx } = app;
    const otherProjectId = ctx.repos.projects.insert(createProject("Other project")).id;
    putTask("tsk_root", { context: { threadId: "tsk_root" } }, 10);
    // An unavailable host would also block creation, proving we stop before checking hosts.
    ctx.repos.hosts.put({
      id: "hst_1", userId: "usr_1", name: "Mac", platform: "darwin", online: true, lastSeenAt: iso(20),
      agents: [{ id: "claude", name: "Claude Code", installed: false }],
    });
    putTask("tsk_lc", { kind: "learning_check", state: "queued", context: { checksTaskId: "tsk_root" } }, 30, otherProjectId);

    const settingsGet = vi.spyOn(ctx.repos.settings, "get");
    const tasksSelect = vi.spyOn(ctx.repos.tasks, "select");
    const tasksCount = vi.spyOn(ctx.repos.tasks, "count");
    const changesShared = vi.spyOn(ctx.repos.changes, "shared");
    const changesSelect = vi.spyOn(ctx.repos.changes, "select");
    const hostsSelect = vi.spyOn(ctx.repos.hosts, "select");
    const hostsOnline = vi.spyOn(modelValidation, "hostsWithOnline");

    expect(startDecisionCheck(ctx, projectId, "tsk_root")).toBeUndefined();
    expect(settingsGet).toHaveBeenCalledTimes(1);
    expect(tasksSelect).toHaveBeenCalledTimes(0);
    expect(tasksCount).toHaveBeenCalledTimes(0);
    expect(changesShared).toHaveBeenCalledTimes(0);
    expect(changesSelect).toHaveBeenCalledTimes(0);
    expect(hostsSelect).toHaveBeenCalledTimes(0);
    expect(hostsOnline).toHaveBeenCalledTimes(0);

    // Once the queued check starts running, startDecisionCheck proceeds normally.
    ctx.repos.hosts.remove("hst_1");
    putTask("tsk_lc", { kind: "learning_check", state: "running", context: { checksTaskId: "tsk_root" } }, 31, otherProjectId);
    expect(startDecisionCheck(ctx, projectId, "tsk_root")?.kind).toBe("learning_check");
    expect(tasksSelect).toHaveBeenCalled();
    expect(changesShared).toHaveBeenCalled();
    expect(hostsOnline).toHaveBeenCalled();
  });

  it("reads thread and flagged changes via changes.shared without mutating deeply frozen Change objects", () => {
    const { ctx } = app;
    putTask("tsk_root", { context: { threadId: "tsk_root" } }, 10);
    putTask("tsk_other", { context: { threadId: "tsk_other" } }, 11);

    putChange("chg_named", {
      taskId: "tsk_root", threadId: "tsk_root",
      timelineEdits: [{ label: "Trim", range: { start: 0, end: 1 }, check: "Check" }],
      kept: [{ spot: 0, threadId: "tsk_root", at: iso(50), check: "Check" }],
    }, 20);
    // Unsorted cutReasons + descending rippleDelete ops exercise dialogueEdits without mutating input arrays.
    putChange("chg_unnamed", {
      taskId: "tsk_root", threadId: "tsk_root",
      ops: [
        { op: "rippleDelete", start: 6, end: 7 },
        { op: "rippleDelete", start: 2, end: 3 },
      ],
      cutReasons: [
        { start: 6, end: 7, summary: "Second", reason: "Pause", check: "Check second" },
        { start: 2, end: 3, summary: "First", reason: "Pause", check: "Check first" },
      ],
      kept: [
        { spot: 0, threadId: "tsk_root", at: iso(51), check: "Check first" },
        { spot: 1, threadId: "tsk_root", at: iso(51), check: "Check second" },
      ],
    }, 21);
    putChange("chg_pass", {
      taskId: "tsk_root", threadId: "tsk_root",
      cutReasons: [{ start: 10, end: 11, reason: "False start", check: "Check cut" }],
      appliedReview: { originalVersion: "v1", originalDuration: 20, duration: 19, joins: [{ at: 10, removed: { start: 10, end: 11 } }] },
      kept: [{ spot: 0, threadId: "tsk_root", at: iso(52), check: "Check cut" }],
    }, 22);
    const flagged = putChange("chg_flagged", {
      taskId: "tsk_other", threadId: "tsk_other",
      timelineEdits: [{ label: "Cut", range: { start: 1, end: 2 } }],
      flags: [{ taskId: "tsk_root", spot: 0, at: iso(40), check: "Recheck" }],
      kept: [{ spot: 0, threadId: "tsk_root", at: iso(53), check: "Recheck" }],
    }, 23);

    const origShared = ctx.repos.changes.shared.bind(ctx.repos.changes);
    const changesShared = vi.spyOn(ctx.repos.changes, "shared").mockImplementation(
      (where: string, params: unknown[], orderBy?: string): Change[] => origShared(where, params, orderBy).map(deepFreeze),
    );
    const changesSelect = vi.spyOn(ctx.repos.changes, "select");

    const started = startDecisionCheck(ctx, projectId, "tsk_root");
    expect(started?.kind).toBe("learning_check");
    expect(changesSelect).toHaveBeenCalledTimes(0);
    expect(changesShared).toHaveBeenCalledTimes(2);
    expect(changesShared.mock.calls).toEqual([
      ["project_id = ? AND json_extract(json, '$.threadId') = ?", [projectId, "tsk_root"]],
      ["project_id = ? AND json_extract(json, '$.flags') IS NOT NULL", [projectId]],
    ]);

    // An unsettled cross-thread flag on a frozen change makes threadWaitsOnEditor return true.
    ctx.repos.tasks.remove(started!.id);
    changesShared.mockClear();
    putChange("chg_flagged", { ...flagged, kept: [] }, 24);
    expect(startDecisionCheck(ctx, projectId, "tsk_root")).toBeUndefined();
    expect(changesSelect).toHaveBeenCalledTimes(0);
    expect(changesShared).toHaveBeenCalledTimes(2);
  });

  it("waits on pending thread tasks including legacy rows without context.threadId and ignores finished tasks", () => {
    const { ctx } = app;
    putTask("tsk_root", { context: { threadId: "tsk_root" } }, 10);
    // Unrelated pending tasks must not hold this thread.
    putTask("tsk_other_thread", { state: "running", context: { threadId: "tsk_elsewhere" } }, 11);
    putTask("tsk_other_legacy", { state: "queued", context: {} }, 12);
    putTask("tsk_transcribe", { kind: "transcribe", state: "running", context: { threadId: "tsk_root" } }, 13);

    const pendingStates: TaskState[] = ["claimed", "running", "waiting_for_user", "queued"];
    const kinds = ["edit", "note", "revise"] as const;
    for (const [i, state] of pendingStates.entries()) {
      putTask("tsk_child", { kind: kinds[i % kinds.length], state, context: { threadId: "tsk_root" } }, 20 + i);
      expect(startDecisionCheck(ctx, projectId, "tsk_root")).toBeUndefined();
    }

    const finishedStates: TaskState[] = ["done", "failed", "cancelled"];
    for (const [i, state] of finishedStates.entries()) {
      putTask("tsk_child", { kind: "revise", state, context: { threadId: "tsk_root" } }, 30 + i);
      const created = startDecisionCheck(ctx, projectId, "tsk_root");
      expect(created?.kind).toBe("learning_check");
      ctx.repos.tasks.remove(created!.id);
    }

    // Legacy root task whose JSON omits context.threadId (matched via coalesce(..., id)).
    const insertLegacy = (state: TaskState) => {
      const createdAt = iso(40);
      const doc = {
        id: "tsk_legacy", projectId, kind: "edit", agent: "claude", state, hostId: null,
        instruction: "Legacy edit", context: {}, createdBy: editor, createdAt, updatedAt: createdAt,
      };
      ctx.db.prepare(
        "INSERT OR REPLACE INTO tasks (id, project_id, kind, agent, state, host_id, json, created_at) VALUES (?, ?, 'edit', 'claude', ?, NULL, ?, ?)",
      ).run("tsk_legacy", projectId, state, JSON.stringify(doc), createdAt);
    };

    for (const state of ["running", "queued"] as const) {
      insertLegacy(state);
      expect(startDecisionCheck(ctx, projectId, "tsk_legacy")).toBeUndefined();
    }
    insertLegacy("done");
    const legacyCheck = startDecisionCheck(ctx, projectId, "tsk_legacy");
    expect(legacyCheck?.kind).toBe("learning_check");
  });
});
