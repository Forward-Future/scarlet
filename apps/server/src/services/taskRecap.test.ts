import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type Project } from "@scarlet/timeline";
import type { Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { answerHandoffInstruction, recoveryInstruction, sinceStoppedInstruction } from "./taskRecap.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;
let seq: number;

beforeEach(async () => {
  seq = 0;
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-recap-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Recap fixture"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

function putTask(overrides: Partial<Task> & Pick<Task, "id" | "createdAt">): Task {
  return app.ctx.repos.tasks.put({
    projectId: project.id,
    kind: "edit",
    agent: "claude",
    instruction: "Tighten the interview",
    state: "cancelled",
    createdBy: { type: "human", name: "Editor" },
    context: {},
    changeIds: [],
    ...overrides,
  });
}

function addEvent(taskId: string, type: string, text: string, data?: Record<string, unknown>, at?: string): string {
  const id = `ev_${++seq}`;
  const when = at ?? new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString();
  app.ctx.db.prepare("INSERT INTO task_events (id, task_id, json, at) VALUES (?, ?, ?, ?)")
    .run(id, taskId, JSON.stringify({ id, taskId, at: when, type, text, ...(data !== undefined ? { data } : {}) }), when);
  return id;
}

function addRawEvent(taskId: string, json: Record<string, unknown>, at: string): void {
  const id = `ev_${++seq}`;
  app.ctx.db.prepare("INSERT INTO task_events (id, task_id, json, at) VALUES (?, ?, ?, ?)")
    .run(id, taskId, JSON.stringify({ id, taskId, at, ...json }), at);
}

it("scans refused saves newest-to-oldest in attempt order, stops at change or 3 distinct, guards malformed rows, and skips taskEvents.list", () => {
  // Older attempts intentionally have lexicographically larger ids and later timestamps (clock skew).
  const a1 = putTask({ id: "tsk_z_old", createdAt: "2026-01-01T00:00:00.000Z" });
  const a2 = putTask({ id: "tsk_m_mid", resumeRootId: a1.id, createdAt: "2026-01-01T00:01:00.000Z" });
  const a3 = putTask({ id: "tsk_a_new", resumeRootId: a1.id, createdAt: "2026-01-01T00:02:00.000Z" });

  addEvent(a1.id, "log", "Session started", { kind: "init" }, "2026-01-01T00:00:01.000Z");
  addEvent(a1.id, "log", "Error: Should not be reached after a2 change.", { kind: "tool_refused", tool: "scarlet.timeline_propose" }, "2099-01-01T00:00:00.000Z");

  addEvent(a2.id, "log", "Error: Before change.", { kind: "tool_refused", tool: "scarlet.timeline_propose" }, "2025-01-01T00:00:01.000Z");
  addEvent(a2.id, "change", "Saved cut", undefined, "2025-01-01T00:00:02.000Z");
  addEvent(a2.id, "log", "Error:   First   kept\nrefusal ", { kind: "tool_refused", tool: "scarlet.timeline_propose" }, "2025-01-01T00:00:03.000Z");

  // Malformed payloads and read-only tools must be ignored safely; hand_off must be kept.
  addRawEvent(a3.id, { type: "log", text: "null data", data: null }, "2024-01-01T00:00:01.000Z");
  addRawEvent(a3.id, { type: "log", text: "string data", data: "oops" }, "2024-01-01T00:00:02.000Z");
  for (const badTool of [123, true, null, "", "scarlet.", { name: "x" }, ["x"]]) {
    addRawEvent(a3.id, { type: "log", text: "bad tool", data: { kind: "tool_refused", tool: badTool } }, "2024-01-01T00:00:03.000Z");
  }
  addEvent(a3.id, "log", "Read-only refusal", { kind: "tool_refused", tool: "scarlet.timeline_transcript" }, "2024-01-01T00:00:04.000Z");
  addEvent(a3.id, "log", "Error: Handoff unavailable.", { kind: "tool_refused", tool: "scarlet.hand_off" }, "2024-01-01T00:00:05.000Z");

  const listSpy = vi.spyOn(app.ctx.repos.taskEvents, "list");
  const iteratedTasks: string[] = [];
  const origPrepare = app.ctx.db.prepare.bind(app.ctx.db);
  const wrapped = new WeakSet<object>();
  let refusalSql = "";
  vi.spyOn(app.ctx.db, "prepare").mockImplementation((sql) => {
    const stmt = origPrepare(sql);
    if (sql.includes("tool_refused") && !wrapped.has(stmt)) {
      wrapped.add(stmt);
      refusalSql = sql;
      const origIter = stmt.iterate.bind(stmt);
      vi.spyOn(stmt, "iterate").mockImplementation((...args) => {
        iteratedTasks.push(String(args[0]));
        return origIter(...args);
      });
    }
    return stmt;
  });

  const stopped = sinceStoppedInstruction(app.ctx, a3, a1.id);
  expect(stopped).toBe([
    "Since you stopped:",
    "Not saved when it stopped (Scarlet refused these after its last saved change, so that work is still to do):",
    "- timeline_propose: First kept refusal",
    "- hand_off: Handoff unavailable.",
  ].join("\n"));
  // Stopped at a2's change without scanning a1, and never called taskEvents.list with "all".
  expect(iteratedTasks).toEqual([a3.id, a2.id]);
  expect(listSpy.mock.calls.filter(([, view]) => !view || view === "all")).toEqual([]);
  const plan = origPrepare(`EXPLAIN QUERY PLAN ${refusalSql}`).all(a3.id) as { detail: string }[];
  expect(plan.map(r => r.detail)).toEqual(["SEARCH task_events USING INDEX task_events_task (task_id=?)"]);

  // Adding 3 more distinct refusals with duplicates caps at 3 newest distinct (oldest-first) and stops before a2.
  addEvent(a3.id, "log", "Error: R2", { kind: "tool_refused", tool: "timeline_propose" }, "2024-01-01T00:00:06.000Z");
  addEvent(a3.id, "log", "Error: Handoff unavailable.", { kind: "tool_refused", tool: "scarlet.hand_off" }, "2024-01-01T00:00:07.000Z");
  addEvent(a3.id, "log", "Error: R3", { kind: "tool_refused", tool: "timeline_framing" }, "2024-01-01T00:00:08.000Z");
  addEvent(a3.id, "log", "Error: R4", { kind: "tool_refused", tool: "timeline_propose" }, "2024-01-01T00:00:09.000Z");
  addEvent(a3.id, "log", "Error: R2", { kind: "tool_refused", tool: "timeline_propose" }, "2024-01-01T00:00:10.000Z");

  iteratedTasks.length = 0;
  const capped = sinceStoppedInstruction(app.ctx, a3, a1.id);
  expect(capped).toBe([
    "Since you stopped:",
    "Not saved when it stopped (Scarlet refused these after its last saved change, so that work is still to do):",
    "- timeline_framing: R3",
    "- timeline_propose: R4",
    "- timeline_propose: R2",
  ].join("\n"));
  expect(iteratedTasks).toEqual([a3.id]);

  // Non-string text on a raw tool_refused row is coerced to empty without throwing.
  addRawEvent(a3.id, { type: "log", text: null, data: { kind: "tool_refused", tool: "timeline_propose" } }, "2024-01-01T00:00:11.000Z");
  expect(sinceStoppedInstruction(app.ctx, a3, a1.id)).toContain("- timeline_propose: ");
});

it("walks unheard answers backwards, skips progress and projects.get, and loads projects.assets only for string mediaIds", () => {
  app.ctx.repos.projects.putMedia(project.id, { id: "med_1", name: "Camera", kind: "video", path: "cam.mov", duration: 30 }, "ready");
  app.ctx.repos.projects.putMedia(project.id, { id: "med_2", name: "B-roll", kind: "video", path: "broll.mov", duration: 15 }, "ready");

  const a1 = putTask({ id: "tsk_1", createdAt: "2026-01-01T00:00:00.000Z" });
  const a2 = putTask({ id: "tsk_2", resumeRootId: a1.id, createdAt: "2026-01-01T00:01:00.000Z" });
  const a3 = putTask({ id: "tsk_3", resumeRootId: a1.id, createdAt: "2026-01-01T00:02:00.000Z" });

  addEvent(a1.id, "question", "Old question?");
  addEvent(a1.id, "answer", "Old answer.");
  addEvent(a2.id, "log", "Progress note", { kind: "editor_progress" });
  addEvent(a2.id, "question", "Keep intro?");
  const ansId = addEvent(a2.id, "answer", "Yes.", { mediaIds: [123, null] });
  addEvent(a3.id, "log", "More progress", { kind: "editor_progress" });

  const listSpy = vi.spyOn(app.ctx.repos.taskEvents, "list");
  const convSpy = vi.spyOn(app.ctx.repos.taskEvents, "conversations");
  const getProjSpy = vi.spyOn(app.ctx.repos.projects, "get");
  const assetsSpy = vi.spyOn(app.ctx.repos.projects, "assets");
  let initQueries = 0;
  const origPrepare = app.ctx.db.prepare.bind(app.ctx.db);
  const wrapped = new WeakSet<object>();
  vi.spyOn(app.ctx.db, "prepare").mockImplementation((sql) => {
    const stmt = origPrepare(sql);
    if (sql.includes("'init'") && !wrapped.has(stmt)) {
      wrapped.add(stmt);
      const origGet = stmt.get.bind(stmt);
      vi.spyOn(stmt, "get").mockImplementation((...args) => {
        initQueries++;
        return origGet(...args);
      });
    }
    return stmt;
  });

  // No init event exists (lastOpened returns undefined): still queried only once.
  expect(sinceStoppedInstruction(app.ctx, a3, a1.id)).toBe('Since you stopped:\nThe editor answered: "Yes."');
  expect(initQueries).toBe(1);
  expect(listSpy.mock.calls).toEqual([[a3.id, "questionsAndAnswers"], [a2.id, "questionsAndAnswers"]]);
  expect(convSpy).not.toHaveBeenCalled();
  expect(getProjSpy).not.toHaveBeenCalled();
  expect(assetsSpy).not.toHaveBeenCalled();

  // With string mediaIds, only projects.assets is called (never projects.get).
  const row = origPrepare("SELECT json FROM task_events WHERE id = ?").get(ansId) as { json: string };
  const doc = JSON.parse(row.json) as { data: Record<string, unknown> };
  doc.data = { mediaIds: ["med_2", "med_missing", 99] };
  origPrepare("UPDATE task_events SET json = ? WHERE id = ?").run(JSON.stringify(doc), ansId);

  initQueries = 0;
  expect(sinceStoppedInstruction(app.ctx, a3, a1.id)).toBe(
    'Since you stopped:\nThe editor answered: "Yes."\nProject media referenced with this answer: "B-roll" (video, mediaId med_2), mediaId med_missing.',
  );
  expect(initQueries).toBe(1);
  expect(getProjSpy).not.toHaveBeenCalled();
  expect(assetsSpy).toHaveBeenCalledTimes(1);
  expect(assetsSpy).toHaveBeenCalledWith(project.id, new Set(["med_2", "med_missing"]));

  // Once init lands after the answer, lastOpened still runs once and the answer is hidden.
  addEvent(a3.id, "log", "Session started", { kind: "init" });
  initQueries = 0;
  assetsSpy.mockClear();
  expect(sinceStoppedInstruction(app.ctx, a3, a1.id)).toBe("");
  expect(initQueries).toBe(1);
  expect(assetsSpy).not.toHaveBeenCalled();

  // An unanswered question on a newer attempt after init also returns empty without touching a1 or media.
  addEvent(a3.id, "answer", "Later answer.", { mediaIds: ["med_1"] });
  addEvent(a3.id, "question", "Follow-up?");
  listSpy.mockClear();
  assetsSpy.mockClear();
  expect(sinceStoppedInstruction(app.ctx, a3, a1.id)).toBe("");
  expect(listSpy.mock.calls).toEqual([[a3.id, "questionsAndAnswers"]]);
  expect(assetsSpy).not.toHaveBeenCalled();

  // Empty attempt list (when current is the only attempt) exits cleanly with no init or event queries.
  const solo = putTask({ id: "tsk_solo", createdAt: "2026-01-01T00:05:00.000Z" });
  listSpy.mockClear();
  initQueries = 0;
  expect(sinceStoppedInstruction(app.ctx, solo, solo.id, solo.id)).toBe("");
  expect(listSpy).not.toHaveBeenCalled();
  expect(initQueries).toBe(0);
});

it("batches conversations once in answerHandoffInstruction and preserves questionsAndAnswers when recoveryInstruction has no rootId", () => {
  // Reverse-alphabetical ids verify attempt order is preserved over task_id order.
  const a1 = putTask({ id: "tsk_z_first", createdAt: "2026-01-01T00:00:00.000Z" });
  const a2 = putTask({ id: "tsk_a_second", resumeRootId: a1.id, createdAt: "2026-01-01T00:01:00.000Z" });

  addEvent(a1.id, "log", "First progress", { kind: "editor_progress" });
  addEvent(a1.id, "question", "Keep joke?");
  addEvent(a1.id, "answer", "Cut it.");
  addEvent(a2.id, "log", "Second progress", { kind: "editor_progress" });
  addEvent(a2.id, "question", "Current question?");
  addEvent(a2.id, "answer", "Current answer.");

  const listSpy = vi.spyOn(app.ctx.repos.taskEvents, "list");
  const convSpy = vi.spyOn(app.ctx.repos.taskEvents, "conversations");

  const handoff = answerHandoffInstruction(app.ctx, a2, a1);
  expect(convSpy).toHaveBeenCalledTimes(1);
  expect(convSpy).toHaveBeenCalledWith([a1.id, a2.id]);
  expect(listSpy.mock.calls).toEqual([[a2.id, "lastPlanOrAnswer"]]);
  expect(handoff).toContain("Agent asked: Keep joke?\nEditor answered: Cut it.");
  expect(handoff).not.toContain("Current question?");
  expect(handoff).toContain("Previous progress: First progress\nPrevious progress: Second progress");

  // recoveryInstruction without rootId keeps questionsAndAnswers and skips editor_progress.
  listSpy.mockClear();
  convSpy.mockClear();
  const single = recoveryInstruction(app.ctx, a1);
  expect(single).toBe("Tighten the interview\nAgent asked: Keep joke?\nEditor answered: Cut it.");
  expect(convSpy).not.toHaveBeenCalled();
  expect(listSpy.mock.calls).toEqual([[a1.id, "questionsAndAnswers"]]);

  // recoveryInstruction with rootId batches conversations once in attempt order.
  listSpy.mockClear();
  const resumed = recoveryInstruction(app.ctx, a2, a1.id);
  expect(convSpy).toHaveBeenCalledTimes(1);
  expect(convSpy).toHaveBeenCalledWith([a1.id, a2.id]);
  expect(listSpy.mock.calls).toEqual([[a2.id, "lastPlanOrAnswer"]]);
  expect(resumed).toContain("Previous progress: First progress\nPrevious progress: Second progress");
  expect(resumed.indexOf("Keep joke?")).toBeLessThan(resumed.indexOf("Current question?"));
});
