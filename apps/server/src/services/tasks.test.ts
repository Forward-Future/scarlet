import { mkdtemp, rm } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Change, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, queueOrder, queueWait, REJECT_MESSAGE, taskPlan, type Task, type TaskEvent, type TaskPrompt, type WsEvent } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange } from "./changes.js";
import { PLAN_STEPS } from "@scarlet/mcp/prompt";
import { appendTaskEvent, cancelTask, completeTask, createTask, dropWaitingLooks, saveTask, settleHandOffs } from "./tasks.js";
import { claimTask } from "./taskQueue.js";
import { splitPromptSuggestion } from "./promptSuggestion.js";
import { pairQuestionsAndAnswers } from "./runAttempts.js";
import { earlierRequests, taskPrompt } from "./taskPrompts.js";
import { interruptTask, recoverTasks } from "./taskRecovery.js";
import { runAttemptIds } from "./runAttempts.js";
import { learningCheckContext } from "./learnings.js";
import { seedSkillList } from "./skillSeed.js";
import { requireProjectEditAttempt } from "./taskAttempt.js";
import { storeVersion } from "./timeline.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-tasks-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Prompt fixture"));
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function api<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const headers = new Headers({ Authorization: `Bearer ${accessToken(app.ctx)}` });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const res = await app.app.request("/api" + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as T };
}

async function readQueue() {
  const path = `/projects/${project.id}`;
  const [tasks, changes] = await Promise.all([api<{ tasks: Task[] }>("GET", `${path}/tasks`), api<{ changes: Change[] }>("GET", `${path}/changes`)]);
  expect(tasks.status).toBe(200);
  expect(changes.status).toBe(200);
  return {
    order: queueOrder(tasks.body.tasks, changes.body.changes).map(task => task.id),
    wait(id: string) {
      const task = tasks.body.tasks.find(t => t.id === id);
      if (!task) throw new Error(`Task ${id} missing from the project snapshot`);
      return queueWait(task, tasks.body.tasks, changes.body.changes);
    },
  };
}

async function claimed(agent = "claude", instruction = "Tighten the intro", context?: Record<string, unknown>): Promise<Task> {
  // Each run gets its own project: a project runs one request at a time, and these runs overlap.
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Prompt fixture" });
  const { body } = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent, instruction, ...(context && { context }) });
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: agent, installed: true }] });
  const { body: { task } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id });
  return task;
}

it("delivers an explicit evidence-only scope to the host and MCP with the requested range and artifact directory", async () => {
  const support = await api("GET", `/projects/${project.id}/tasks?capabilities=1`);
  expect(support.body).toEqual({ evidenceOnly: true });
  const context = { evidenceOnly: true, markedRange: { start: 2, end: 8 }, skillIds: ["example"] };
  const task = await claimed("claude", "Gather evidence from this stretch.", context);
  expect(task.context).toMatchObject(context);
  const path = `/projects/${task.projectId}/tasks/${task.id}`;
  const assignment = await api<{ task: Task }>("GET", path + "?events=none");
  expect(assignment.body.task.context).toMatchObject(context);
  const prompt = (await api<TaskPrompt>("GET", path + "/prompt?workDir=%2Ftmp%2Fevidence")).body;
  expect(prompt.workspace).toBe(true);
  expect(prompt.systemPrompt).toContain("The project is read-only");
  expect(prompt.systemPrompt).not.toContain("SCARLET_NEXT_PROMPT:");
  expect(prompt.instruction).toContain("/tmp/evidence");
  expect(prompt.instruction).toContain("Gather evidence from this stretch.");
  expect(prompt.instruction).toContain("2.000 s");
  expect(prompt.instruction).toContain("8.000 s");
  const done = completeTask(app.ctx, task, { state: "done", summary: "Collected evidence." });
  expect(done.changeIds).toEqual([]);
  expect(app.ctx.repos.tasks.select("project_id = ?", [task.projectId]).map(t => t.id)).toEqual([task.id]);
  const normal = await claimed("claude", "Gather evidence from this stretch.");
  expect(normal.context.evidenceOnly).toBeUndefined();
  expect(taskPrompt(app.ctx, normal).systemPrompt).not.toContain("The project is read-only");
});

it("keeps a claimed evidence task read-only at the HTTP boundary and at the edit transaction", async () => {
  const task = await claimed("claude", "Collect sources", { evidenceOnly: true });
  const id = task.projectId;
  const before = app.ctx.repos.projects.get(id)!;
  const attempt = { taskId: task.id, startedAt: task.startedAt };
  const send = (method: string, path: string, body?: unknown) => app.app.request("/api" + path, {
    method, headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json",
      [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: task.startedAt! },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const projectPath = `/projects/${id}`, taskPath = `${projectPath}/tasks/${task.id}`;
  const marker = { intent: "requested", skipRender: true, description: "Mark a chapter",
    ops: [{ op: "addMarker", marker: { id: "first", time: 0, kind: "chapter", text: "Chapter", resolved: false } }] };
  expect(() => requireProjectEditAttempt(app.ctx, attempt, id)).toThrow(/read-only/);
  expect((await send("GET", projectPath)).status).toBe(200);
  expect((await send("POST", taskPath + "/events", { type: "log", text: "Inspecting sources" })).status).toBe(200);
  // These inspections use POST. Invalid input reaches their own validation, with no download or render.
  for (const path of ["/contact-sheet", "/timeline-pictures", "/web-captures", "/web-search", "/documents/read"]) {
    expect((await send("POST", projectPath + path, {})).status, path).toBe(400);
  }
  for (const [method, path, body] of [
    ["POST", "/changes", marker],
    ["POST", "/dialogue-cuts", {}],
    ["PATCH", "", { name: "Renamed" }],
    ["POST", "/branches", { name: "Switch", expectedHead: before.head, expectedBranch: before.branch }],
    ["POST", "/notes", { text: "Change the cut" }],
    ["POST", "/media/import", {}],
    ["POST", "/edits/action", {}],
    ["POST", "/hand-off", { taskId: task.id, type: "edit", brief: "Make an edit" }],
    ["POST", "/media/example/show-area", { remove: [0] }],
    ["POST", "/tasks", { kind: "edit", agent: "claude", instruction: "Make an edit" }],
    ["DELETE", "/style-guide", undefined],
  ] as const) {
    expect((await send(method, projectPath + path, body)).status, path).toBe(403);
  }
  expect((await send("POST", `/projects/${project.id}/contact-sheet`, {})).status).toBe(403);
  expect((await send("POST", "/tasks/other/complete", { state: "done" })).status).toBe(403);
  expect(app.ctx.repos.projects.get(id)).toEqual(before);
  expect(app.ctx.repos.changes.select("project_id = ?", [id])).toEqual([]);
  expect(app.ctx.repos.tasks.select("project_id = ?", [id]).map(t => t.id)).toEqual([task.id]);
  expect((await send("POST", `/tasks/${task.id}/complete`, { state: "done", ifStartedAt: task.startedAt })).status).toBe(200);
  expect(app.ctx.repos.tasks.get(task.id)).toMatchObject({ state: "done", changeIds: [] });
  const normal = await claimed();
  expect(requireProjectEditAttempt(app.ctx, { taskId: normal.id, startedAt: normal.startedAt }, normal.projectId)?.id).toBe(normal.id);
  expect((await api("POST", projectPath + "/changes", marker)).status).toBe(201);
});

it("lets evidence tools inspect other inputs, saved transcript words and guide assets without granting writes", async () => {
  const task = await claimed("claude", "Inspect transcripts and reference material", { evidenceOnly: true });
  const id = task.projectId;
  app.ctx.repos.projects.putMedia(id, { id: "screen", kind: "video", name: "Screen", path: "screen.mp4",
    hasAudio: false, duration: 10, fps: 30, width: 320, height: 180 }, "ready");
  const before = app.ctx.repos.projects.get(id);
  const post = (path: string, body: unknown = {}) => app.app.request("/api" + path, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json",
      [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: task.startedAt! }, body: JSON.stringify(body),
  });
  const projectPath = `/projects/${id}`, media = projectPath + "/media/screen";
  const input = await post(media + "/other-input", { words: [[1, 2]], gaps: [[2, 3]] });
  expect(input.status).toBe(200);
  expect(await input.json()).toEqual({ available: false, words: [false], gaps: [[]] });
  // Valid inspection routes reach their own lookup without running a decoder.
  expect((await post(projectPath + "/dialogue-verbatim", { mediaId: "missing", from: 0, to: 1 })).status).toBe(404);
  expect((await post("/style-guides/missing/assets/item/read")).status).toBe(404);
  expect((await post(`/projects/${project.id}/media/screen/other-input`)).status).toBe(403);
  expect((await post(`/projects/${project.id}/dialogue-verbatim`)).status).toBe(403);
  expect((await post(media + "/prepare", { kind: "transcript" })).status).toBe(403);
  expect((await post(media + "/other-input/extra")).status).toBe(403);
  expect((await post(projectPath + "/dialogue-scan")).status).toBe(403);
  expect((await post("/style-guides/missing/assets/item")).status).toBe(403);
  expect(app.ctx.repos.projects.get(id)).toEqual(before);
  expect(app.ctx.repos.tasks.select("project_id = ?", [id]).map(t => t.id)).toEqual([task.id]);
});

it("refuses questions and claimed edits on both host reporting routes for an evidence-only run", async () => {
  const task = await claimed("claude", "Collect sources", { evidenceOnly: true });
  const path = `/tasks/${task.id}`, startedAt = task.startedAt;
  app.ctx.repos.projects.putMedia(task.projectId, { id: "screen", kind: "video", name: "Screen", path: "screen.mp4",
    hasAudio: false, duration: 10, fps: 30, width: 320, height: 180 }, "ready");
  // This route can name its requesting task in the body without sending attempt headers.
  expect((await api("POST", `/projects/${task.projectId}/media/screen/show-area/ask`, { taskId: task.id, seconds: [1] })).status).toBe(403);
  expect((await api("POST", path + "/question", { startedAt, text: "Choose?" })).status).toBe(403);
  for (const type of ["question", "change"]) {
    expect((await api("POST", path + "/events", { startedAt, type, text: "Unexpected", data: { changeId: "foreign" } })).status).toBe(403);
  }
  expect((await api("POST", path + "/complete", { state: "done", ifStartedAt: startedAt, changeIds: ["foreign"] })).status).toBe(403);
  expect(app.ctx.repos.tasks.get(task.id)).toMatchObject({ state: "claimed", changeIds: [], question: null });
  expect((await api("POST", path + "/complete", { state: "done", ifStartedAt: startedAt, sessionId: "collection" })).status).toBe(200);
  expect(app.ctx.repos.tasks.get(task.id)?.sessionWarmUntil).toBeUndefined();
});

it("rejects evidence-only requests that would convert a note or send back a cut", async () => {
  const body = { kind: "edit", agent: "claude", instruction: "Inspect", context: { evidenceOnly: true } };
  for (const request of [{ ...body, fromNoteId: "note" }, { ...body, context: { ...body.context, changeId: "change", cutIndex: 0 } }]) {
    expect((await api("POST", `/projects/${project.id}/tasks`, request)).status).toBe(400);
  }
  expect(app.ctx.repos.tasks.select("project_id = ?", [project.id])).toEqual([]);
});

it("offers one optional next request only to the editor, outside the reply and chat history", async () => {
  const { ctx } = app;
  const task = await claimed();
  expect(taskPrompt(ctx, task).systemPrompt).toContain("SCARLET_NEXT_PROMPT:");
  ctx.repos.settings.update({ promptSuggestions: false });
  expect(taskPrompt(ctx, task).systemPrompt).not.toContain("SCARLET_NEXT_PROMPT:");
  ctx.repos.settings.update({ promptSuggestions: true });
  expect(taskPrompt(ctx, task).systemPrompt).toContain("SCARLET_NEXT_PROMPT:");
  expect(taskPrompt(ctx, { ...task, createdBy: { type: "scarlet", name: "Scarlet" } }).systemPrompt).not.toContain("SCARLET_NEXT_PROMPT:");
  expect(taskPrompt(ctx, { ...task, context: { message: REJECT_MESSAGE } }).systemPrompt).not.toContain("SCARLET_NEXT_PROMPT:");
  expect(taskPrompt(ctx, { ...task, context: { changeId: "title", editIndex: 0 } }).systemPrompt).not.toContain("SCARLET_NEXT_PROMPT:");
  const summary = "Tightened the intro.\r\n\r\nSCARLET_NEXT_PROMPT:  Añade subtítulos a la intro.\r\n";
  const echoed = appendTaskEvent(ctx, task, { type: "log", text: summary });
  expect(echoed.event.text).toBe("Tightened the intro.");
  const done = completeTask(ctx, echoed.task, { state: "done", summary });
  expect(done).toMatchObject({ summary: "Tightened the intro.", promptSuggestion: "Añade subtítulos a la intro." });
  const history = earlierRequests(ctx, { ...task, id: "next", context: { branch: task.context.branch },
    createdAt: new Date(Date.parse(done.finishedAt!) + 1).toISOString() });
  expect(history).toEqual([{ asked: task.instruction, replied: "Tightened the intro." }]);
  // The editor's words reach the next request whole, a long brief included; Scarlet's own are kept shorter.
  const brief = `Cut the intro to the hook. ${"Keep the part about the launch and the benchmark numbers. ".repeat(20)}End on the demo.`;
  ctx.repos.tasks.put({ ...done, context: { ...done.context, asked: brief }, summary: "x".repeat(2000) });
  const [long] = earlierRequests(ctx, { ...task, id: "next", context: { branch: task.context.branch },
    createdAt: new Date(Date.parse(done.finishedAt!) + 1).toISOString() });
  expect(long!.asked).toBe(brief);
  expect(long!.replied!.length).toBeLessThan(900);
});

it("drops the draft when switched off during a request or when the request stops", async () => {
  const { ctx } = app;
  ctx.repos.settings.update({ promptSuggestions: true });
  const task = await claimed();
  expect(taskPrompt(ctx, task).systemPrompt).toContain("SCARLET_NEXT_PROMPT:");
  const summary = "Done.\nSCARLET_NEXT_PROMPT: Add captions";
  ctx.repos.settings.update({ promptSuggestions: false });
  const done = completeTask(ctx, task, { state: "done", summary });
  expect(done.summary).toBe("Done.");
  expect(done.promptSuggestion).toBeUndefined();
  ctx.repos.settings.update({ promptSuggestions: true });
  const stopped = completeTask(ctx, await claimed(), { state: "cancelled", summary });
  expect(stopped.summary).toBe("Done.");
  expect(stopped.promptSuggestion).toBeUndefined();
});

it("finishes a previous version’s empty review wait without reopening the editing session", async () => {
  const { ctx } = app;
  const task = await claimed();
  const parked = saveTask(ctx, { ...task, state: "running", hostId: null, session: { agent: task.agent, id: "review-wait" },
    pendingHandOffs: { ids: [], summary: "Finished the edit." } });
  settleHandOffs(ctx, parked);
  expect(ctx.repos.tasks.get(task.id)).toMatchObject({ state: "done", summary: "Finished the edit." });
});

it.each([true, false])("waits for delegated work and rechecks the setting before offering a draft (enabled %s)", async enabled => {
  const { ctx } = app;
  ctx.repos.settings.update({ promptSuggestions: true });
  const task = await claimed();
  const child = createTask(ctx, { projectId: task.projectId, kind: "hand_off", agent: task.agent,
    context: { checksTaskId: task.id }, instruction: "Add a title.", createdBy: { type: "scarlet", name: "Scarlet" } });
  const pending = completeTask(ctx, task, { state: "done", summary: "Added a title.\nSCARLET_NEXT_PROMPT: Animate the title" });
  expect(pending.promptSuggestion).toBeUndefined();
  expect(pending.pendingHandOffs?.summary).toBe("Added a title.");
  ctx.repos.settings.update({ promptSuggestions: enabled });
  completeTask(ctx, child, { state: "done", summary: "Saved." });
  const done = ctx.repos.tasks.get(task.id)!;
  expect(done).toMatchObject({ state: "done", summary: "Added a title." });
  expect(done.promptSuggestion).toBe(enabled ? "Animate the title" : undefined);
});

it("counts delegated work once across overlapping claims, idle gaps and the original request resuming", async () => {
  const { ctx } = app;
  const start = Date.parse("2026-12-25T10:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
  try {
    const parent = await claimed();
    const current = () => ctx.repos.tasks.get(parent.id)!;
    const delegate = (instruction: string) => createTask(ctx, { projectId: parent.projectId, kind: "hand_off",
      agent: parent.agent, context: { checksTaskId: parent.id }, instruction, createdBy: { type: "scarlet", name: "Scarlet" } });
    const claim = (child: Task) => saveTask(ctx, { ...child, state: "claimed", startedAt: new Date().toISOString(), workedMs: 0 });
    at(652);
    const visual = claim(delegate("Edit the visuals"));
    const titles = delegate("Check titles");
    const credits = delegate("Add credits");
    at(660);
    const parked = completeTask(ctx, parent, { state: "done", sessionId: "session" });
    expect(parked.workedMs).toBe(660_000);
    expect(parked.pendingHandOffs?.workingSince).toBe(new Date().toISOString());
    at(670);
    const second = claim(titles);
    at(680);
    completeTask(ctx, visual, { state: "done" });
    at(690);
    completeTask(ctx, second, { state: "done" });
    expect(current().workedMs).toBe(690_000);
    expect(current().pendingHandOffs?.workingSince).toBeUndefined();
    at(750);
    const third = claim(credits);
    expect(current().pendingHandOffs?.workingSince).toBe(new Date().toISOString());
    at(760);
    completeTask(ctx, third, { state: "done" });
    expect(current()).toMatchObject({ state: "queued", workedMs: 700_000 });
    at(780);
    const resumed = (await api<{ task: Task }>("POST", `/hosts/${parent.hostId}/claim`, { taskId: parent.id })).body.task;
    at(785);
    expect(completeTask(ctx, resumed, { state: "done" }).workedMs).toBe(705_000);
  } finally {
    vi.useRealTimers();
  }
});

it("stops the request clock at the last activity of a lost hand-off until its retry starts", async () => {
  const { ctx } = app;
  const start = Date.parse("2026-12-25T10:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    const parent = await claimed();
    const child = createTask(ctx, { projectId: parent.projectId, kind: "hand_off", agent: parent.agent,
      context: { checksTaskId: parent.id }, instruction: "Add titles", createdBy: { type: "scarlet", name: "Scarlet" } });
    saveTask(ctx, { ...child, state: "running", startedAt: new Date().toISOString(), workedMs: 0 });
    vi.setSystemTime(start + 10_000);
    completeTask(ctx, parent, { state: "done" });
    ctx.db.prepare("UPDATE tasks SET worker_seen_at = ? WHERE id = ?").run(new Date(start + 20_000).toISOString(), child.id);
    vi.setSystemTime(start + 120_000);
    recoverTasks(ctx);
    expect(ctx.repos.tasks.get(parent.id)?.workedMs).toBe(20_000);
    expect(ctx.repos.tasks.get(parent.id)?.pendingHandOffs?.workingSince).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("excludes idle hand-off wait time from a parent task’s workedMs on resume and on direct completion", async () => {
  const { ctx } = app;
  const start = Date.parse("2026-12-25T10:00:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
  try {
    // 1. With resumable session: 30s active, 120s waiting on hand-off, 15s final turn => 45s workedMs.
    const parent = await claimed();
    const child = createTask(ctx, { projectId: parent.projectId, kind: "hand_off", agent: parent.agent,
      context: { checksTaskId: parent.id }, instruction: "Do part", createdBy: { type: "scarlet", name: "Scarlet" } });
    at(30);
    const parked = completeTask(ctx, parent, { state: "done", sessionId: "sess-1" });
    expect(parked.pendingHandOffs?.ids).toEqual([child.id]);
    expect(parked.workedMs).toBe(30_000);
    at(150);
    completeTask(ctx, child, { state: "done", summary: "Done." });
    expect(ctx.repos.tasks.get(parent.id)).toMatchObject({ state: "queued", workedMs: 30_000 });
    at(180);
    const resumed = (await api<{ task: Task }>("POST", `/hosts/${parent.hostId}/claim`, { taskId: parent.id })).body.task;
    expect(resumed.workedMs).toBe(30_000);
    at(195);
    const finished = completeTask(ctx, resumed, { state: "done", summary: "All done." });
    expect(finished.workedMs).toBe(45_000);

    // 2. Without resumable session: 20s active, 100s waiting on hand-off => 20s workedMs on completion.
    at(300);
    const p2 = await claimed();
    const c2 = createTask(ctx, { projectId: p2.projectId, kind: "hand_off", agent: p2.agent,
      context: { checksTaskId: p2.id }, instruction: "Do part 2", createdBy: { type: "scarlet", name: "Scarlet" } });
    at(320);
    expect(completeTask(ctx, p2, { state: "done", summary: "Waiting." }).workedMs).toBe(20_000);
    at(420);
    completeTask(ctx, c2, { state: "done", summary: "Done 2." });
    expect(ctx.repos.tasks.get(p2.id)).toMatchObject({ state: "done", workedMs: 20_000 });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps ordinary answers intact and discards malformed or unsafe draft lines without losing the reply", () => {
  const ordinary = "Keep SCARLET_NEXT_PROMPT: in this quote.\nAnother line.";
  expect(splitPromptSuggestion(ordinary)).toEqual({ summary: ordinary });
  expect(splitPromptSuggestion("SCARLET_NEXT_PROMPT: No reply")).toEqual({ summary: "" });
  expect(splitPromptSuggestion("Done.\nSCARLET_NEXT_PROMPT: Add captions\nI kept the titles.")).toEqual({ summary: "Done.\nI kept the titles." });
  for (const draft of ["", " ", "/do-something", "@style", "Try /another-skill", "Switch to @different", "x".repeat(101), "two\u2028lines", "x\u202ey", "a\0b",
    "one\nSCARLET_NEXT_PROMPT: two"]) {
    expect(splitPromptSuggestion("Done.\nSCARLET_NEXT_PROMPT: " + draft)).toEqual({ summary: "Done." });
  }
});

it("accepts a completion with only a draft line without offering it or showing it as a reply", async () => {
  app.ctx.repos.settings.update({ promptSuggestions: true });
  const task = await claimed();
  const result = await api<{ task: Task }>("POST", `/tasks/${task.id}/complete`, { state: "done", summary: "SCARLET_NEXT_PROMPT: Add captions" });
  expect(result.status).toBe(200);
  expect(result.body.task.state).toBe("done");
  expect(result.body.task.summary).toBeFalsy();
  expect(result.body.task.promptSuggestion).toBeUndefined();
});

it("rebuilds a saved session for an answer with a new skill, even if the host reports the old session late", async () => {
  seedSkillList(app.ctx, [{ folder: "new-logo", content: "---\nname: new-logo\ndescription: A news logo\n---\n\nPosition the cyan logo at the bottom left." }]);
  const skill = app.ctx.repos.skills.select("name = ?", ["new-logo"])[0]!;
  const task = await claimed("codex", "Add the logo.");
  const read = async () => (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect((await read()).systemPrompt).not.toContain("Position the cyan logo");
  const question = { startedAt: task.startedAt, text: "Which logo?" };
  await api("POST", `/tasks/${task.id}/question`, question);
  const reply = await api<{ task: Task }>("POST", `/tasks/${task.id}/answer`, { text: "Use /new-logo", skillIds: [skill.id] });
  expect(reply.status).toBe(200);
  await api("POST", `/tasks/${task.id}/question`, { ...question, sessionId: "stale" });
  const prompt = await read();
  expect(prompt.resumeSession).toBeUndefined();
  expect(prompt.systemPrompt).toContain("Position the cyan logo");
  expect(prompt.instruction).toContain("Use /new-logo");
});

it("rebuilds a saved session for an answer that names a style, which then comes before every other", async () => {
  const style = async (name: string, instructions: string, isDefault = false) =>
    (await api<{ styleGuide: { id: string } }>("POST", "/style-guides", { name, description: name, instructions, isDefault })).body.styleGuide.id;
  await style("house", "Titles are plain white.", true);
  const soft = await style("soft", "Titles fade in."), neon = await style("neon-dark", "Titles glow green.");
  const answered = async (context?: Record<string, unknown>) => {
    const task = await claimed("codex", "Add a chapter card.", context);
    const path = `/tasks/${task.id}`;
    const before = (await api<TaskPrompt>("GET", `${path}/prompt`)).body.systemPrompt;
    await api("POST", `${path}/question`, { startedAt: task.startedAt, text: "Which look should it have?", sessionId: "old" });
    const reply = await api<{ task: Task }>("POST", `${path}/answer`, { text: "Use @neon-dark", styleGuideIds: [neon] });
    expect(reply.status).toBe(200);
    return { before, styles: reply.body.task.context.styleGuideIds, prompt: (await api<TaskPrompt>("GET", `${path}/prompt`)).body };
  };
  const plain = await answered();
  expect(plain.before).toContain("Titles are plain white.");
  expect(plain.prompt.resumeSession).toBeUndefined();
  expect(plain.prompt.systemPrompt).toContain("Titles glow green.");
  expect(plain.prompt.systemPrompt).not.toContain("Titles are plain white.");
  // The first style named is the one its captions take, so the answer's goes ahead of the request's own.
  expect((await answered({ styleGuideIds: [soft] })).styles).toEqual([neon, soft]);
  // One the request already named is in its prompt, and the session goes on.
  expect((await answered({ styleGuideIds: [neon] })).prompt.resumeSession).toBe("old");
});

it("sends a picture and the editor's marks with a reply to a saved session", async () => {
  const task = await claimed("codex", "Add the logo.");
  const path = `/tasks/${task.id}`;
  await api("GET", `${path}/prompt`);
  const form = new FormData();
  form.append("file", new Blob(["png"], { type: "image/png" }), "updated-logo.png");
  const uploaded = await app.app.request(`/api/projects/${task.projectId}/attachments`, {
    method: "POST", body: form, headers: { Authorization: `Bearer ${accessToken(app.ctx)}` },
  });
  const { attachment } = await uploaded.json() as { attachment: { id: string; name: string } };
  await api("POST", `${path}/question`, { startedAt: task.startedAt, text: "Where should it go?", sessionId: "old" });
  const reply = await api<{ task: Task }>("POST", `${path}/answer`, {
    text: "Use this position.", attachments: [attachment],
    pictureMarks: { attachmentId: attachment.id, time: 7, marks: [{ kind: "box", box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 } }] },
  });
  expect(reply.status).toBe(200);
  const prompt = (await api<TaskPrompt>("GET", `${path}/prompt`)).body;
  expect(prompt.resumeSession).toBeUndefined();
  expect(prompt.instruction).toContain(attachment.name);
  expect(prompt.instruction).toContain(`Attachments with this answer: ${attachment.id}`);
  expect(prompt.instruction).toContain("The editor drew");
  expect(prompt.instruction).toContain("Use this position.");
});

it("builds the one prompt every host uses, with volatile context and answers in instruction and static rules in systemPrompt", async () => {
  const task = await claimed();
  const workDir = "/work/tasks-v2/abc/artifacts";
  const first = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt?workDir=${encodeURIComponent(workDir)}`)).body;
  expect(first.instruction).toContain("## Instruction\nTighten the intro");
  expect(first.resumeSession).toBeUndefined();
  expect(first.systemPrompt).toContain("# You are editing a video in Scarlet");
  // Every request has its harness's own shell and file tools, so volatile per-run workDir/project go in instruction to keep systemPrompt cacheable.
  expect(first.instruction).toContain(`Your task artifact directory is: ${workDir}`);
  expect(first.systemPrompt).not.toContain(workDir);
  expect(first.workspace).toBe(true);
  const codex = await claimed("codex");
  expect((await api<TaskPrompt>("GET", `/tasks/${codex.id}/prompt?workDir=${encodeURIComponent(workDir)}`)).body.instruction)
    .toContain(`Your task artifact directory is: ${workDir}`);
  expect(first.instruction).toContain('Project "Prompt fixture"');
  expect(first.systemPrompt).not.toContain('Project "Prompt fixture"');
  // Stock workflows are read on demand.
  expect(first.systemPrompt).toMatch(/## dialogue-pass\n\n[^\n]*\n\nRead this workflow when it applies using skills_list/);

  // The MCP server posts the question without a session. Answers without one replay in the first user message.
  expect((await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Keep the cold open?" })).body).toEqual({ waiting: true });
  await api("POST", `/tasks/${task.id}/answer`, { text: "Yes, keep it" });
  const fresh = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect(fresh.resumeSession).toBeUndefined();
  expect(fresh.instruction).toContain("## Instruction\nTighten the intro");
  expect(fresh.instruction).toContain("# Earlier questions and answers");
  expect(fresh.instruction).toContain('The editor answered: "Yes, keep it"');
  expect((await api("GET", `/tasks/${task.id}/prompt?workDir=a%0Ab`)).status).toBe(400);
});

it("gives a fix the skill the editor made the video with, in full, though the fix names none", async () => {
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Made with a skill" });
  const guide = app.ctx.repos.skills.select("1=1").find(s => s.name === "dialogue-pass")!;
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const ask = async (instruction: string, context?: Record<string, unknown>) => {
    const { body } = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent: "claude", instruction, ...(context && { context }) });
    await api("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id });
    return body.task;
  };
  const prompt = async (task: Task) => (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body.systemPrompt;
  const first = await ask("Cut it", { skillIds: [guide.id] });
  expect(await prompt(first)).not.toContain("The editor made this video with this skill");
  proposeChange(app.ctx, localUser(app.ctx), own.id, {
    taskId: first.id, intent: "requested", description: "Mark the opening", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "opening", time: 0, kind: "chapter", text: "Opening", resolved: false } }],
  });
  await api("POST", `/tasks/${first.id}/complete`, { state: "done" });
  const fix = await prompt(await ask("The graphic at 3:04 has the wrong word"));
  expect(fix).toMatch(/## dialogue-pass\n\n[\s\S]*?The editor made this video with this skill/);
  expect(fix).not.toContain(`skillId "${guide.id}"`);
  // The ones this video wasn't made with are still read on demand.
  expect(fix).toMatch(/## add-captions\n\n[^\n]*\n\nRead this workflow when it applies/);
});

it("tells a fix that the stock guide under the editor's own style is only described, not 'above'", async () => {
  // The first request had both in full; a follow-up has the style in full and the guide as one line (2026-12-13).
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Made with my style" });
  const { body: { skill: mine } } = await api<{ skill: { id: string } }>("POST", "/skills", {
    name: "my-joins", description: "My joins.", content: "---\nname: my-joins\ndescription: My joins.\nextends: dialogue-pass\n---\nA tenth of a second at a join.",
  });
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const ask = async (instruction: string, context?: Record<string, unknown>) => {
    const { body } = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent: "claude", instruction, ...(context && { context }) });
    await api("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id });
    return body.task;
  };
  const prompt = async (task: Task) => (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body.systemPrompt;
  const first = await ask("Cut it", { skillIds: [mine.id] });
  expect(await prompt(first)).toContain("This builds on dialogue-pass, above. Where the two differ, follow this one.");
  proposeChange(app.ctx, localUser(app.ctx), own.id, {
    taskId: first.id, intent: "requested", description: "Mark the opening", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "opening", time: 0, kind: "chapter", text: "Opening", resolved: false } }],
  });
  await api("POST", `/tasks/${first.id}/complete`, { state: "done" });
  const fix = await prompt(await ask("The graphic at 3:04 has the wrong word"));
  expect(fix).toMatch(/## dialogue-pass\n\n[^\n]*\n\nRead this workflow when it applies/);
  expect(fix).toContain("This builds on dialogue-pass. Only the description of dialogue-pass is here: read it with skills_list where this needs it.");
  expect(fix).not.toContain("This builds on dialogue-pass, above");
});

it("names the agent in a project's history as the interface does, never by its id or its model's", async () => {
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "History fixture" });
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const ask = async (instruction: string) => {
    const { body } = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent: "claude", model: "opus", instruction });
    await api("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id });
    return body.task;
  };
  const first = await ask("Tighten the intro");
  await api("POST", `/tasks/${first.id}/complete`, { state: "done" });
  const second = await ask("Add captions");
  await api("POST", `/tasks/${second.id}/complete`, { state: "failed", error: "stalled" });
  const third = await ask("Reframe the demo");
  await api("POST", `/tasks/${third.id}/complete`, { state: "cancelled" });
  const { body: { activity } } = await api<{ activity: { summary: string }[] }>("GET", `/projects/${own.id}/activity`);
  const me = app.ctx.repos.users.primary()!.name;
  // Entries written in the same millisecond come back in either order.
  expect(activity.map(a => a.summary).sort()).toEqual([
    `${me} asked Claude Code: “Tighten the intro”`, "Claude Code finished “Tighten the intro”",
    `${me} asked Claude Code: “Add captions”`, "Claude Code couldn’t finish “Add captions”: stalled",
    `${me} asked Claude Code: “Reframe the demo”`, "Claude Code stopped working on “Reframe the demo”",
  ].sort());
});

it("keeps a typed shortcut out of the CLI's own slash commands, and the editor's words as typed", async () => {
  const task = await claimed("claude", " /first-cut-dialogue ");
  const prompt = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  // Claude Code would read a first message starting with "/first-cut-dialogue" as a command it doesn't have.
  expect(prompt.instruction.startsWith("/")).toBe(false);
  expect(prompt.instruction).toContain("## Instruction\n/first-cut-dialogue");
});

it("resumes the Claude session that asked, with just the answer", async () => {
  const task = await claimed("claude");
  await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Which take?" });
  // The host's confirmation names the CLI thread.
  expect((await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Which take?", sessionId: "thread-1" })).body).toEqual({ waiting: true });
  expect(app.ctx.repos.tasks.get(task.id)?.session).toEqual({ agent: "claude", id: "thread-1" });
  // While waiting, there is nothing to resume yet.
  expect((await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body.resumeSession).toBeUndefined();

  await api("POST", `/tasks/${task.id}/answer`, { text: "The second take" });
  const resumed = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect(resumed).toMatchObject({ resumeSession: "thread-1", instruction: 'The editor answered: "The second take"\nContinue the task with that answer.' });
  expect(resumed.systemPrompt).not.toContain("# Earlier questions and answers");
  const fallback = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt?fresh=1`)).body;
  expect(fallback.resumeSession).toBeUndefined();
  expect(fallback.instruction).toContain("The second take");

  // The host's confirmation can arrive after the editor already answered.
  const quick = await claimed("claude");
  await api("POST", `/tasks/${quick.id}/question`, { startedAt: quick.startedAt, text: "Which take?" });
  await api("POST", `/tasks/${quick.id}/answer`, { text: "First" });
  expect((await api("POST", `/tasks/${quick.id}/question`, { startedAt: quick.startedAt, text: "Which take?", sessionId: "thread-2" })).body).toEqual({ waiting: false });
  expect((await api<TaskPrompt>("GET", `/tasks/${quick.id}/prompt`)).body.resumeSession).toBe("thread-2");

  // A later question from a run without a session clears the stale one.
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const again = (await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: task.id })).body.task;
  await api("POST", `/tasks/${task.id}/question`, { startedAt: again.startedAt, text: "And the outro?", sessionId: null });
  expect(app.ctx.repos.tasks.get(task.id)?.session).toBeUndefined();
});

it("resumes a Codex run's thread after an answer, which its host keeps in a Codex home of the run's own", async () => {
  const task = await claimed("codex");
  await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Which take?", sessionId: "thread-1" });
  await api("POST", `/tasks/${task.id}/answer`, { text: "The second take" });
  const prompt = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect(prompt.resumeSession).toBe("thread-1");
  expect(prompt.instruction).toContain("The second take");
  // A thread the host no longer has starts afresh, with the answer in the first message.
  const fresh = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt?fresh=1`)).body;
  expect(fresh.resumeSession).toBeUndefined();
  expect(fresh.instruction).toContain("The second take");
});

it("rejects editing requests for the api agent, which no host runs", async () => {
  const res = await api<{ error: { code: string } }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "api", instruction: "Cut it" });
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe("agent_unavailable");
});

it("tells a learning check where in the video the request was about, on the player's clock past an hour", () => {
  const about = (time: number) => {
    const asked = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Add a title here", context: { time },
      createdBy: { type: "human", name: "Editor" } });
    const check = createTask(app.ctx, { projectId: project.id, kind: "learning_check", agent: "claude", instruction: "Add a title here",
      context: { checksTaskId: asked.id }, createdBy: { type: "human", name: "Editor" } });
    return learningCheckContext(app.ctx, check).about;
  };
  expect(about(125.9)).toBe("They said it about the moment at 2:05 in the video.");
  expect(about(3599)).toBe("They said it about the moment at 59:59 in the video.");
  expect(about(3600)).toBe("They said it about the moment at 1:00:00 in the video.");
  expect(about(4503)).toBe("They said it about the moment at 1:15:03 in the video.");
});

it("shows a learning check the editor's recent corrections across videos, each with the skill that made what it was about", () => {
  const editor = { type: "human" as const, name: "Editor" };
  const skill = app.ctx.repos.skills.select("1=1", [], "name ASC").find(s => s.enabled)!;
  const other = app.ctx.repos.projects.insert(createProject("Another video"));
  const passIn = (projectId: string) => {
    const pass = createTask(app.ctx, { projectId, kind: "edit", agent: "claude", instruction: `/${skill.name}`, context: { skillIds: [skill.id] }, createdBy: editor });
    const ts = new Date().toISOString();
    const change = { id: `chg_${pass.id}`, projectId, fromVersion: "v1", toVersion: "v2", description: "Dialogue pass", author: { type: "agent" as const, name: "Claude" },
      noteIds: [], timelineEdits: [], ranges: [], state: "ready" as const, renders: [], taskId: pass.id, createdAt: ts, updatedAt: ts };
    app.ctx.repos.changes.put(change as never);
    return change.id;
  };
  const revise = (projectId: string, changeId: string, message: string) => createTask(app.ctx, { projectId, kind: "revise", agent: "claude",
    instruction: `${message}\n\nThis feedback is about one staged cut only.`, context: { changeId, cutIndex: 0, time: 30, message }, createdBy: editor });
  revise(other.id, passIn(other.id), "cut tail frames");
  const changeId = passIn(project.id);
  revise(project.id, changeId, "take more off the beginning");
  const asked = revise(project.id, changeId, "still too much pause before the cut");
  const check = createTask(app.ctx, { projectId: project.id, kind: "learning_check", agent: "claude", instruction: "still too much pause before the cut",
    context: { checksTaskId: asked.id }, createdBy: editor });
  const seen = learningCheckContext(app.ctx, check);
  // The revision names no skill of its own: the cut's is the pass's, and it is said with what the request was about.
  expect(seen.usedSkills).toEqual([]);
  expect(seen.about).toBe(`They said it about one cut Scarlet made with ${skill.name} at 0:30.`);
  // A bare skill name says nothing; the corrections before it are listed from any video, oldest first.
  expect(seen.earlier).toEqual([
    { said: "cut tail frames", about: `a cut ${skill.name} made`, elsewhere: true },
    { said: "take more off the beginning", about: `a cut ${skill.name} made` },
  ]);
});

it("shows a learning check the editor's revision of an applied edit, and not a rejection Scarlet was asked to make", () => {
  const editor = { type: "human" as const, name: "Editor" };
  const ts = new Date().toISOString();
  app.ctx.repos.changes.put({ id: "chg_applied", projectId: project.id, fromVersion: "v1", toVersion: "v2", description: "Captions", author: { type: "agent", name: "Claude" },
    noteIds: [], timelineEdits: [{ label: "Captions", range: { start: 4, end: 9 } }], ranges: [], state: "approved", renders: [], createdAt: ts, updatedAt: ts } as never);
  // Revise (R) on an applied edit, and the × that asks Scarlet to put one back, are both requests in the edit's thread.
  const revised = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Make them smaller",
    context: { changeId: "chg_applied", editIndex: 0, time: 4, message: "Make them smaller" }, createdBy: editor });
  const rejected = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "The editor rejected “Captions”.",
    context: { changeId: "chg_applied", editIndex: 0, time: 4, message: REJECT_MESSAGE }, createdBy: editor });
  const check = createTask(app.ctx, { projectId: project.id, kind: "learning_check", agent: "claude", instruction: "Make them smaller",
    context: { checksTaskId: revised.id }, createdBy: editor });
  const decided = learningCheckContext(app.ctx, check).decided ?? [];
  expect(decided).toContainEqual(expect.objectContaining({ id: `revised:${revised.id}`, decision: "revised", label: "Captions", note: "Make them smaller" }));
  expect(decided.map(d => d.id)).not.toContain(`revised:${rejected.id}`);
});

it("pairs questions with the answers that followed", () => {
  expect(pairQuestionsAndAnswers([
    { type: "log", text: "x" }, { type: "question", text: "q1" }, { type: "answer", text: "a1" }, { type: "question", text: "q2" },
  ])).toEqual([{ question: "q1", answer: "a1" }]);
});

it("allows optional stages on project edit tasks and keeps their results when a request reopens", async () => {
  const task = await claimed("codex", "Show the score after each goal.");
  const { systemPrompt, instruction } = taskPrompt(app.ctx, task);
  expect(instruction).toContain(`## Instruction\n${task.instruction}`);
  expect(systemPrompt).toContain("can group updates under a stage");
  expect(systemPrompt).toContain("stageResult");
  expect(systemPrompt).not.toContain("shows your latest update whole");
  const data = { kind: "editor_progress", stage: "Opening goal", stageResult: "Added the score as the ball crossed the line." };
  const event = { type: "log", text: "Checking the replay.", data };
  expect((await api("POST", `/tasks/${task.id}/events`, { ...event, startedAt: task.startedAt })).status).toBe(200);
  const saved = await api<{ events: TaskEvent[] }>("GET", `/tasks/${task.id}?events=conversation`);
  expect(saved.body.events.at(-1)).toMatchObject(event);
});

it("records the agent's plan each time its harness changes it, and nothing else", async () => {
  const task = await claimed("codex");
  const steps = (...states: string[]) => states.map((state, i) => ({ text: `Step ${i + 1}`, state }));
  const post = (data: unknown, text = "") => api<{ error?: { code: string } }>("POST", `/tasks/${task.id}/events`, { type: "plan", text, data, startedAt: task.startedAt });
  const plans = async () => (await api<{ task: Task; events: TaskEvent[] }>("GET", `/tasks/${task.id}`)).body.events.filter(e => e.type === "plan");
  const seen: string[] = [];
  const heard = (m: WsEvent) => { if (m.type === "task.event" && m.event.type === "plan") seen.push(m.event.text); };
  app.ctx.bus.on("ws", heard);

  // The plan as Codex first reports it: each step, and whether it is finished.
  expect((await post({ steps: steps("pending", "pending", "pending") })).status).toBe(200);
  // Codex says the same plan again as its turn ends. Only a change is recorded.
  await post({ steps: steps("pending", "pending", "pending") });
  await post({ steps: steps("done", "in_progress", "pending"), extra: "ignored" });
  const recorded = await plans();
  expect(recorded.map(e => e.text)).toEqual(["[ ] Step 1\n[ ] Step 2\n[ ] Step 3", "[x] Step 1\n[>] Step 2\n[ ] Step 3"]);
  expect(recorded[1]!.data).toEqual({ steps: steps("done", "in_progress", "pending") });
  expect(seen).toEqual(recorded.map(e => e.text));
  // A plan is evidence about the run, not something it did: the task is working, and nothing else about it changed.
  const { body } = await api<{ task: Task; events: TaskEvent[] }>("GET", `/tasks/${task.id}`);
  expect(body.task).toMatchObject({ state: "running", changeIds: [], question: null });
  expect(taskPlan(body.events)).toEqual(steps("done", "in_progress", "pending"));

  // Steps Scarlet can't read are refused, so the chat never shows a list it made up.
  for (const bad of [undefined, { steps: "three" }, { steps: [{ text: "Step 1", state: "started" }] }, { steps: [{ text: " ", state: "pending" }] }]) {
    const refused = await post(bad);
    expect([refused.status, refused.body.error?.code]).toEqual([400, "invalid_plan"]);
  }
  expect(await plans()).toHaveLength(2);

  // The agent cleared its plan: that is recorded too, and the run has none.
  await post({ steps: [] });
  expect((await plans()).at(-1)!.text).toBe("Plan cleared");
  expect(taskPlan((await api<{ events: TaskEvent[] }>("GET", `/tasks/${task.id}`)).body.events)).toBeUndefined();
  // A run picked up after the editor's answer starts without the plan it had before the question.
  await post({ steps: steps("done", "pending") });
  await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Keep the cold open?" });
  await api("POST", `/tasks/${task.id}/answer`, { text: "Yes" });
  expect(taskPlan((await api<{ events: TaskEvent[] }>("GET", `/tasks/${task.id}`)).body.events)).toBeUndefined();
  app.ctx.bus.off("ws", heard);
});

it("launches Claude Code and Codex runs with their own to-do tool, a pass too, unless SCARLET_AGENT_CAPS turns it off", async () => {
  const told = async (task: Task) => (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  // Off until 2026-12-13, when the chat stopped showing a plan; the tool is the model's to keep its steps.
  for (const agent of ["claude", "codex"] as const) {
    const prompt = await told(await claimed(agent));
    expect(prompt.plan, agent).toBe(true);
    expect(prompt.systemPrompt, agent).toContain(PLAN_STEPS);
  }
  for (const task of [await claimed("claude", "/first-cut-dialogue"), await claimed("claude", "Start it later.", { cutIndex: 1 })]) {
    expect((await told(task)).plan, task.instruction).toBe(true);
  }
  // The tool and the line about it go together: apart from that line, the run is told the same, word for word.
  const edit = await claimed();
  const on = await told(edit);
  app.ctx.options.env = { SCARLET_AGENT_CAPS: '{"plan":false}' };
  const plain = await told(edit);
  expect(plain.plan).toBeUndefined();
  expect(on.systemPrompt.replace(`\n\n${PLAN_STEPS}`, "")).toBe(plain.systemPrompt);
  app.ctx.options.env = {};
});

it("logs a run starting, asking and being answered, without what was asked or answered", async () => {
  const task = await claimed();
  const lines: string[] = [];
  app.ctx.log = line => lines.push(line);
  const said = () => lines.filter(line => line.startsWith("[task]"));
  const event = (body: object) => api("POST", `/tasks/${task.id}/events`, { ...body, startedAt: task.startedAt });
  // The first thing a claimed run reports is that it started. What it reports after that is no change of state.
  await event({ type: "log", text: "Reading the transcript" });
  await event({ type: "log", text: "Looking at 0:12" });
  const step = (t: { id: string; projectId: string }, from: string, to: string, host = true) =>
    expect.stringMatching(new RegExp(`^\\[task\\] state id=${t.id} kind=edit project=${t.projectId} from=${from} to=${to}${host ? " host=host_\\w+" : ""}$`));
  expect(said()).toEqual([step(task, "claimed", "running")]);
  const { startedAt } = app.ctx.repos.tasks.get(task.id)!;
  await api("POST", `/tasks/${task.id}/question`, { startedAt, text: "Keep the cold open about the merger?" });
  await api("POST", `/tasks/${task.id}/answer`, { text: "Yes, but lose the name of the buyer" });
  expect(said().slice(1)).toEqual([
    step(task, "running", "waiting_for_user"),
    step(task, "waiting_for_user", "queued", false),
  ]);
  expect(said().join("\n")).not.toMatch(/merger|buyer|transcript/);

  // A run that asks before it has reported anything goes straight from claimed to waiting.
  const eager = await claimed();
  lines.length = 0;
  await api("POST", `/tasks/${eager.id}/question`, { startedAt: eager.startedAt, text: "Which take?" });
  expect(said()).toEqual([step(eager, "claimed", "waiting_for_user")]);

  // A request added says so once, by its ids, kind and state.
  lines.length = 0;
  const added = await claimed();
  expect(said().filter(line => line.includes(`id=${added.id}`) && !line.includes("from=claimed"))).toEqual([
    `[task] created id=${added.id} kind=edit project=${added.projectId} thread=${added.context.threadId} state=queued`,
    expect.stringMatching(new RegExp(`^\\[task\\] state id=${added.id} kind=edit project=${added.projectId} from=queued to=claimed host=host_\\w+$`)),
  ]);
});

it("persists active time across questions and queue waits", async () => {
  const start = Date.parse("2026-11-05T10:00:00.000Z");
  const at = (seconds: number) => vi.setSystemTime(start + seconds * 1000);
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    const task = await claimed();
    const read = async () => (await api<{ task: Task }>("GET", `/tasks/${task.id}?events=conversation`)).body.task;
    const claim = async () => (await api<{ task: Task }>("POST", `/hosts/${task.hostId}/claim`, { taskId: task.id })).body.task;
    expect(task.workedMs).toBe(0);
    at(30);
    await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Which take?" });
    expect(await read()).toMatchObject({ state: "waiting_for_user", workedMs: 30_000 });
    at(90);
    await api("POST", `/tasks/${task.id}/answer`, { text: "The second take" });
    expect(await read()).toMatchObject({ state: "queued", workedMs: 30_000 });
    at(150);
    const resumed = await claim();
    expect(resumed).toMatchObject({ state: "claimed", workedMs: 30_000, startedAt: new Date().toISOString() });
    at(225);
    await api("POST", `/tasks/${task.id}/complete`, { state: "done", ifStartedAt: resumed.startedAt });
    expect(await read()).toMatchObject({ state: "done", workedMs: 105_000 });
  } finally {
    vi.useRealTimers();
  }
});

it("uses the last observed work for a lost worker and starts a separate resumed attempt", async () => {
  const start = Date.parse("2026-11-05T10:00:00.000Z");
  const uptime = vi.spyOn(os, "uptime").mockReturnValue(3600);
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  try {
    const task = await claimed();
    const ctx = app.ctx;
    vi.setSystemTime(start + 45_000);
    ctx.db.prepare("UPDATE tasks SET worker_pid = ?, worker_seen_at = ? WHERE id = ?")
      .run(2_000_000_000, new Date().toISOString(), task.id);
    vi.setSystemTime(start + 60_000);
    appendTaskEvent(ctx, task, { type: "log", text: "Reading transcript" });
    vi.setSystemTime(start + 300_000);
    recoverTasks(ctx, true);
    const stopped = ctx.repos.tasks.get(task.id)!;
    expect(stopped).toMatchObject({ state: "failed", workedMs: 60_000, finishedAt: new Date().toISOString() });
    const resumed = ctx.repos.tasks.get(stopped.retryTaskId!);
    expect(resumed).toMatchObject({ state: "queued", resumeRootId: task.id });
    expect(resumed?.workedMs).toBeUndefined();
  } finally {
    vi.useRealTimers();
    uptime.mockRestore();
  }
});

it("still hands over the prompt for a revision whose edit can no longer be laid out, and logs what is missing", async () => {
  const { body: { change } } = await api<{ change: { id: string; toVersion: string } }>("POST", `/projects/${project.id}/changes`,
    { description: "Add label", ops: [{ op: "addMarker", marker: { id: "marker", time: 0, text: "Start" } }] });
  const { body: { task } } = await api<{ task: Task }>("POST", `/changes/${change.id}/revise`, { text: "Move it later" });
  const lines: string[] = [];
  app.ctx.log = line => lines.push(line);
  const whole = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect(lines.filter(line => line.includes("without its diff"))).toEqual([]);
  // The version the edit made is gone from the library.
  app.ctx.db.prepare("DELETE FROM timeline_versions WHERE project_id = ? AND version = ?").run(project.id, change.toVersion);
  const partial = await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`);
  expect(partial.status).toBe(200);
  expect(partial.body.instruction).toContain("Add label");
  expect(partial.body.instruction.length).toBeLessThanOrEqual(whole.instruction.length);
  expect(partial.body.systemPrompt).toBe(whole.systemPrompt);
  expect(lines.filter(line => line.startsWith("[task]"))).toEqual([expect.stringMatching(new RegExp(`^\\[task\\] ${task.id} is told about ${change.id} without its diff: .+ not found$`))]);
});

it("changes a waiting request's words, holding it from starting while they're open, and tells the agent them as if asked so", async () => {
  const send = async (instruction: string, threadId?: string) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, ...(threadId && { context: { threadId } }) })).body.task;
  const first = await send("Tighten the intro");
  const followUp = await send("Make it shorter", first.id);
  const later = await send("And add a title", first.id);
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  // Each request's learning check runs beside the queue. These claims are for the requests themselves.
  const claim = async () => {
    for (;;) {
      const { task } = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {})).body;
      if (task?.kind !== "learning_check") return task;
    }
  };

  // While the editor changes the first request's words, nothing starts: not it, and not the requests behind it.
  expect((await api<{ task: Task }>("POST", `/tasks/${first.id}/hold`, { on: true })).body.task.rewordingUntil).toBeDefined();
  expect(await claim()).toBeNull();
  await api("POST", `/tasks/${first.id}/hold`, { on: false });
  // A hold the app stopped renewing lapses by itself.
  await api("POST", `/tasks/${first.id}/hold`, { on: true });
  app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(first.id)!, rewordingUntil: new Date(Date.now() - 1000).toISOString() });
  expect((await claim())?.id).toBe(first.id);
  // A request Scarlet began has no words left to change.
  expect((await api("POST", `/tasks/${first.id}/hold`, { on: true })).status).toBe(409);
  expect((await api("POST", `/tasks/${first.id}/reword`, { text: "Cut the intro" })).status).toBe(409);

  // A follow-up still waiting is told the thread as it was before it, then its new words.
  await api("POST", `/tasks/${followUp.id}/hold`, { on: true });
  const reworded = (await api<{ task: Task }>("POST", `/tasks/${followUp.id}/reword`, { text: "  Make it half as long  " })).body.task;
  expect(reworded.context.message).toBe("Make it half as long");
  expect(reworded.instruction).toContain("- Asked: Tighten the intro");
  expect(reworded.instruction).not.toContain("Make it shorter");
  expect(reworded.instruction).not.toContain(later.context.message);
  expect(reworded.instruction.endsWith("Now: Make it half as long")).toBe(true);
  // Saving lets the hold go, and it keeps its place in line.
  expect(reworded.rewordingUntil).toBeUndefined();
  expect(reworded.createdAt).toBe(followUp.createdAt);
  // The new words are read for a standing rule, and the check that was reading the old ones stops.
  const checks = app.ctx.repos.tasks.select("kind = 'learning_check' AND json_extract(json, '$.context.checksTaskId') = ?", [followUp.id], "created_at ASC, rowid ASC");
  expect(checks.map(c => [c.instruction, c.state])).toEqual([["Make it shorter", "cancelled"], ["Make it half as long", "queued"]]);
  expect((await api("POST", `/tasks/${followUp.id}/reword`, { text: "  " })).status).toBe(400);
  // A request Scarlet made itself is told more than the words shown for it, so they aren't the editor's to change.
  const own = createTask(app.ctx, { projectId: project.id, kind: "revise", agent: "claude", instruction: "Redo this change on the current edit: \"Add label\".",
    context: { threadId: first.id, message: "Redo on the current edit" }, createdBy: { type: "scarlet", name: "Scarlet" } });
  expect((await api("POST", `/tasks/${own.id}/hold`, { on: true })).status).toBe(409);
  expect((await api("POST", `/tasks/${own.id}/reword`, { text: "Do something else" })).status).toBe(409);
  expect(app.ctx.repos.tasks.get(own.id)!.instruction).toBe("Redo this change on the current edit: \"Add label\".");
});

it("rewords a waiting revision of a change and its note, keeping what it says about the cut", async () => {
  const { body: { change } } = await api<{ change: { id: string } }>("POST", `/projects/${project.id}/changes`,
    { description: "Add label", ops: [{ op: "addMarker", marker: { id: "marker", time: 0, text: "Start" } }] });
  const { body: { task } } = await api<{ task: Task }>("POST", `/changes/${change.id}/revise`, { text: "Move it later", voiceTranscript: "move it later" });
  const { body: { task: reworded } } = await api<{ task: Task }>("POST", `/tasks/${task.id}/reword`, { text: "Move it to the end" });
  expect(reworded.instruction).toBe(task.instruction.replace("Move it later", "Move it to the end"));
  expect(reworded.context.message).toBe("Move it to the end");
  const note = app.ctx.repos.notes.get(task.context.noteIds![0]!)!;
  expect(note.text).toBe("Move it to the end");
  expect(note.voiceTranscript).toBeUndefined();
});

it("rewords a waiting new edit at a point and its note, so the agent is asked only the new words", async () => {
  const { body: { task } } = await api<{ task: Task }>("POST", `/projects/${project.id}/notes`,
    { time: 12, text: "Cut the cough at the start", voiceTranscript: "um cut the cough uh at the start", assignTo: "claude" });
  expect(task.kind).toBe("note");
  const before = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body.instruction;
  expect(before).toContain("Cut the cough at the start");
  const { body: { task: reworded } } = await api<{ task: Task }>("POST", `/tasks/${task.id}/reword`, { text: "Tighten the pause after the laugh" });
  expect(reworded.instruction).toBe("Tighten the pause after the laugh");
  const note = app.ctx.repos.notes.get(task.context.noteIds![0]!)!;
  expect(note.text).toBe("Tighten the pause after the laugh");
  expect(note.voiceTranscript).toBeUndefined();
  const prompt = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect(prompt.instruction).toContain("Tighten the pause after the laugh");
  expect(JSON.stringify(prompt)).not.toMatch(/cough/);
});

it("runs the skills a waiting request's new words name, and not the old words' skills", async () => {
  const { body: { task } } = await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`,
    { kind: "edit", agent: "claude", instruction: "/first-cut-dialogue tighten it", context: { skillIds: ["skl_dialogue"] } });
  const { body: { task: other } } = await api<{ task: Task }>("POST", `/tasks/${task.id}/reword`, { text: "/broll add some cutaways", skillIds: ["skl_broll"] });
  expect(other.context.skillIds).toEqual(["skl_broll"]);
  expect(app.ctx.repos.tasks.get(task.id)!.context.skillIds).toEqual(["skl_broll"]);
  // Words that name no skill run none.
  const { body: { task: plain } } = await api<{ task: Task }>("POST", `/tasks/${task.id}/reword`, { text: "Just add some cutaways" });
  expect(plain.context.skillIds).toBeUndefined();
  expect((await api("POST", `/tasks/${task.id}/reword`, { text: "/broll again", skillIds: [""] })).status).toBe(400);
});

it("says what quitting would stop, in every project: the edits under way and waiting their turn, and exports", async () => {
  const underWay = async () => (await api<{ edits: number; queued: number; exports: number; sends: number }>("GET", "/under-way")).body;
  expect(await underWay()).toEqual({ edits: 0, queued: 0, exports: 0, sends: 0 });
  const running = await claimed();
  // The next request in that project waits its turn, as does one in another project.
  await api("POST", `/projects/${running.projectId}/tasks`, { kind: "edit", agent: "claude", instruction: "Add captions" });
  await api("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction: "Trim the ending" });
  // An export renders. A preview of the cut is nothing the editor would lose.
  const render = { projectId: project.id, version: "v1", key: "key", kind: "full", path: null, progress: 0.4, range: null } as const;
  app.ctx.repos.renders.put({ ...render, id: "export", state: "running", export: { name: "Cut.mp4", ticket: 1, owner: crypto.randomUUID() } });
  app.ctx.repos.renders.put({ ...render, id: "preview", state: "running" });
  // A project in the trash runs nothing: its requests wait for Restore.
  const { body: { project: trashed } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Trashed fixture" });
  await api("POST", `/projects/${trashed.id}/tasks`, { kind: "edit", agent: "claude", instruction: "Add music" });
  await api("DELETE", `/projects/${trashed.id}`);
  expect(await underWay()).toEqual({ edits: 1, queued: 2, exports: 1, sends: 0 });
  // A request asking the editor something waits for them, and so does the request behind it. An export that has
  // rendered is still one until its file is saved, which is when its owner lets go of it.
  await api("POST", `/tasks/${running.id}/question`, { startedAt: running.startedAt, text: "Keep the cold open?" });
  app.ctx.repos.renders.put({ ...render, id: "export", state: "done", export: { name: "Cut.mp4", ticket: 1, owner: crypto.randomUUID() } });
  expect(await underWay()).toEqual({ edits: 0, queued: 1, exports: 1, sends: 0 });
  app.ctx.repos.renders.put({ ...render, id: "export", state: "done", export: undefined });
  expect(await underWay()).toEqual({ edits: 0, queued: 1, exports: 0, sends: 0 });
});

it("counts a skill Scarlet writes or revises as under way, and not the learning check beside a request", async () => {
  const underWay = async () => (await api<{ edits: number; queued: number; exports: number; sends: number }>("GET", "/under-way")).body;
  const scarlet = { type: "scarlet", name: "Scarlet" } as const;
  // A learning check reads one message and starts again by itself. The request it reads is counted already.
  createTask(app.ctx, { projectId: project.id, kind: "learning_check", agent: "claude", instruction: "Tighten the intro", state: "running", createdBy: scarlet });
  expect(await underWay()).toEqual({ edits: 0, queued: 0, exports: 0, sends: 0 });
  // Quitting stops a skill's revision and a skill written from a change, and both carry on at the next launch.
  createTask(app.ctx, { projectId: project.id, kind: "skill_edit", agent: "claude", instruction: "Shorter pauses", state: "running", createdBy: scarlet });
  createTask(app.ctx, { projectId: project.id, kind: "skill_from_change", agent: "claude", instruction: "Write a SKILL.md", state: "running", createdBy: scarlet });
  expect(await underWay()).toEqual({ edits: 2, queued: 0, exports: 0, sends: 0 });
});

it("stops the rule check of a request taken back before it started, and keeps the check of one stopped while it ran", async () => {
  const send = async (instruction: string) => (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction })).body.task;
  const checkOf = (id: string) => app.ctx.repos.tasks.select("kind = 'learning_check' AND json_extract(json, '$.context.checksTaskId') = ?", [id])[0]!;
  // Taken back while it waits its turn: the editor withdrew the words, so nothing is learned from them.
  const withdrawn = await send("Always cut the ums");
  expect((await api("POST", `/tasks/${withdrawn.id}/cancel?queuedOnly=1`)).status).toBe(200);
  expect(checkOf(withdrawn.id).state).toBe("cancelled");
  // Stopped once it ran: the words still stand, and the check reading them carries on.
  const stopped = await send("Keep my pauses under a second");
  saveTask(app.ctx, { ...app.ctx.repos.tasks.get(stopped.id)!, state: "running", startedAt: new Date().toISOString() });
  expect((await api("POST", `/tasks/${stopped.id}/cancel`)).status).toBe(200);
  expect(checkOf(stopped.id).state).toBe("queued");
});

it("reads a message for a rule again when a quit cut the read short, and keeps a resumed request ahead of the calls it was started before", async () => {
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const asked = (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction: "Always cut the ums" })).body.task;
  const checks = () => app.ctx.repos.tasks.select("kind = 'learning_check' AND json_extract(json, '$.context.checksTaskId') = ?", [asked.id], "created_at, rowid");
  const cutShort = async (id: string, engineLost = false) => {
    const { body: { task } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: id });
    await api("POST", `/tasks/${id}/complete`, { state: "cancelled", interrupted: true, ifStartedAt: task.startedAt, ...(engineLost && { engineLost }) });
    return app.ctx.repos.tasks.get(id)!;
  };
  const [first] = checks();
  // The quit stopped the read before it offered anything: it starts again as it first did, under a new id.
  const ended = await cutShort(first!.id);
  expect(ended).toMatchObject({ state: "failed", interrupted: true });
  const [, second] = checks();
  expect(second).toMatchObject({ id: ended.retryTaskId, state: "queued", instruction: "Always cut the ums", context: { checksTaskId: asked.id } });
  expect(second!.resumeRootId).toBeUndefined();
  // One that lost its worker while Scarlet stayed open isn't read again: the next message is.
  expect((await cutShort(second!.id, true)).retryTaskId).toBeUndefined();
  expect(checks()).toHaveLength(2);

  // The editor started this request without waiting for their calls. Cut short at work, it isn't held behind them again.
  app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(asked.id)!, startsBeforeCalls: true });
  const resumed = app.ctx.repos.tasks.get((await cutShort(asked.id)).retryTaskId!)!;
  expect(resumed).toMatchObject({ state: "queued", resumeRootId: asked.id, startsBeforeCalls: true });
});

it("reads the editor's decisions again when a quit cut that read short, on a pass asked for by its skill's name alone", async () => {
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const editor = { type: "human", name: "Editor" } as const;
  const asked = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", model: "sonnet", instruction: "/dialogue-pass", state: "done", createdBy: editor });
  const instruction = "Read the editor’s decisions for a standing rule.";
  const check = createTask(app.ctx, { projectId: project.id, kind: "learning_check", agent: "claude", model: "opus", instruction,
    context: { checksTaskId: asked.id, readsDecisions: true }, createdBy: editor });
  const { body: { task: running } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: check.id });
  await api("POST", `/tasks/${check.id}/complete`, { state: "cancelled", interrupted: true, ifStartedAt: running.startedAt });
  const ended = app.ctx.repos.tasks.get(check.id)!;
  expect(ended).toMatchObject({ state: "failed", interrupted: true });
  expect(app.ctx.repos.tasks.get(ended.retryTaskId!)).toMatchObject({
    kind: "learning_check", state: "queued", agent: "claude", model: "opus", instruction, context: { checksTaskId: asked.id, readsDecisions: true },
  });
});

it("reports a run whose engine went away as a crash, and one Scarlet quit on as cancelled", async () => {
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const record = vi.spyOn(app.ctx.telemetry, "record");
  const finished = async (engineLost: boolean) => {
    const asked = (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction: "Cut the pauses" })).body.task;
    const { body: { task } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: asked.id });
    record.mockClear();
    await api("POST", `/tasks/${asked.id}/complete`, { state: "cancelled", interrupted: true, ifStartedAt: task.startedAt, ...(engineLost && { engineLost }) });
    app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(asked.id)!, state: "cancelled" });
    const retry = app.ctx.repos.tasks.get(asked.id)!.retryTaskId;
    if (retry) app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(retry)!, state: "cancelled" });
    return record.mock.calls.filter(([name]) => name === "task.finished").map(([, props]) => props);
  };
  expect(await finished(true)).toEqual([expect.objectContaining({ kind: "edit", state: "failed", failureReason: "crashed", interrupted: true })]);
  const quit = await finished(false);
  expect(quit).toEqual([expect.objectContaining({ kind: "edit", state: "cancelled", interrupted: true })]);
  expect(quit[0]).not.toHaveProperty("failureReason");
});

it("resumes a run its engine's crash cut short, until crashes keep cutting it short, and a run Scarlet quit on every time", async () => {
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  // Each attempt is claimed and cut short; the next is the attempt Scarlet resumed it as, if any.
  const cutShort = async (task: Task, engineLost: boolean) => {
    const { body: { task: claimed } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: task.id });
    await api("POST", `/tasks/${task.id}/complete`, { state: "cancelled", interrupted: true, ifStartedAt: claimed.startedAt, ...(engineLost && { engineLost }) });
    const ended = app.ctx.repos.tasks.get(task.id)!;
    expect(ended).toMatchObject({ state: "failed", interrupted: true });
    return ended.retryTaskId ? app.ctx.repos.tasks.get(ended.retryTaskId)! : undefined;
  };
  const ask = async (instruction: string) => (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction })).body.task;
  // A run whose own work crashes the engine each time: reported by the host started for the next engine, it carries
  // on twice, then waits for the editor rather than crashing the engine for ever.
  let attempt: Task | undefined = await ask("Cut the pauses");
  for (const expected of [true, true, false]) {
    attempt = await cutShort(attempt!, true);
    expect(!!attempt).toBe(expected);
  }
  // Scarlet quitting never costs the editor a pass, however often.
  attempt = await ask("Add captions");
  for (let quits = 0; quits < 4; quits++) {
    attempt = await cutShort(attempt!, false);
    expect(attempt?.state).toBe("queued");
  }
});

it("finds a run's attempts among its own project's tasks, not by reading every project's", async () => {
  const run = await claimed("claude", "Mark the chapters");
  const prepare = vi.spyOn(app.ctx.db, "prepare");
  // The run saves an edit, the editor stops it, and Scarlet resumes it; the resumed attempt saves again and finishes.
  const save = async (task: Task, id: string) => {
    const headers = { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json", [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: task.startedAt! };
    const res = await app.app.request(`/api/projects/${task.projectId}/changes`, { method: "POST", headers, body: JSON.stringify({ intent: "requested", skipRender: true,
      description: "Mark a chapter", ops: [{ op: "addMarker", marker: { id, time: 0, kind: "chapter", text: "Chapter", resolved: false } }] }) });
    expect(res.status).toBe(201);
  };
  await save(run, "first");
  await api("POST", `/tasks/${run.id}/cancel`);
  const { body: { task: queued } } = await api<{ task: Task }>("POST", `/tasks/${run.id}/retry`, {});
  expect(queued.resumeRootId).toBe(run.id);
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const { body: { task: resumed } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: queued.id });
  await save(resumed, "again");
  expect((await api<{ task: Task }>("POST", `/tasks/${resumed.id}/complete`, { state: "done", ifStartedAt: resumed.startedAt })).body.task.state).toBe("done");
  // The staged-call check on each save, putting away a stale save, hand-offs on resume, and earlier passes on finishing.
  const attempts = runAttemptIds(project.id, run.id).sql;
  const lookups = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter(sql => sql.includes(attempts));
  expect(lookups).toHaveLength(4);
  const scans = lookups.filter(sql => (app.ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
    .some(({ detail }) => /^SCAN tasks\b/.test(detail)));
  expect(scans).toEqual([]);
});

it("starts requests about different cuts or edits together, and every other request in turn", async () => {
  const send = async (instruction: string, context?: Record<string, unknown>) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, ...(context && { context }) })).body.task;
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const claim = async () => {
    for (;;) {
      const { task } = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {})).body;
      if (task?.kind !== "learning_check") return task?.id ?? null;
    }
  };
  const finish = (id: string) => api("POST", `/tasks/${id}/complete`, { state: "done" });
  const edit = { threadId: "tsk_thread", changeId: "chg_edits" };
  const first = await send("Hold the zoom longer", { ...edit, editIndex: 0 });
  const same = await send("And ease out of it", { ...edit, editIndex: 0 });
  const other = await send("Move the title up", { ...edit, editIndex: 1 });
  const whole = await send("Add captions");
  const late = await send("Make the wrap shorter", { ...edit, editIndex: 2 });

  // Two agents start at once on two edits. The second request about the first edit waits for the first.
  expect(await claim()).toBe(first.id);
  const whileFirst = await readQueue();
  expect(whileFirst.wait(same.id)).toMatchObject({ kind: "run", task: { id: first.id } });
  expect(whileFirst.wait(other.id)).toBeUndefined();
  expect(whileFirst.order[0]).toBe(other.id);
  expect(await claim()).toBe(other.id);
  // A request about the whole video works beside the revisions of applied edits, and a revision asked after it starts
  // beside it too. Only the second request about the first edit waits.
  expect(whileFirst.wait(whole.id)).toBeUndefined();
  expect(await claim()).toBe(whole.id);
  expect(await claim()).toBe(late.id);
  expect(await claim()).toBeNull();
  // A question about one edit holds only what is about that edit.
  expect((await api<{ waiting: boolean }>("POST", `/tasks/${other.id}/question`,
    { text: "Above the lower third?", startedAt: app.ctx.repos.tasks.get(other.id)!.startedAt })).body.waiting).toBe(true);
  await finish(first.id);
  expect(await claim()).toBe(same.id);
  expect(await claim()).toBeNull();
  // A second request about the whole video waits for the first.
  const music = await send("Add a music bed");
  expect((await readQueue()).wait(music.id)).toMatchObject({ kind: "run", task: { id: whole.id } });
  expect(await claim()).toBeNull();
  await finish(whole.id);
  expect(await claim()).toBe(music.id);
});

it("keeps a legacy queued request's original place after it asks a question", async () => {
  const send = async (instruction: string) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "codex", instruction })).body.task;
  const first = await send("Trim the intro");
  const second = await send("Add a title");
  const createdAt = new Date(Date.parse(second.createdAt!) - 60_000).toISOString();
  app.ctx.db.prepare("UPDATE tasks SET json = json_remove(json, '$.createdAt'), created_at = ? WHERE id = ?").run(createdAt, first.id);
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "codex", installed: true }] });
  const claim = async () => {
    for (;;) {
      const { body: { task } } = await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {});
      if (task?.kind !== "learning_check") return task;
    }
  };

  expect((await readQueue()).order).toEqual([first.id, second.id]);
  const log = vi.spyOn(app.ctx, "log");
  const original = await claim();
  expect(original).toMatchObject({ id: first.id, createdAt });
  // The time it waited is counted from the row's own time, since the saved request has none.
  expect(log.mock.calls.map(([line]) => line)).toContainEqual(expect.stringMatching(new RegExp(`^\\[task\\] ${first.id} claimed by .* after \\d`)));
  const question = await api<{ waiting: boolean }>("POST", `/tasks/${first.id}/question`, { startedAt: original!.startedAt, text: "Keep the first line?" });
  expect(question.body.waiting).toBe(true);
  expect((await readQueue()).wait(second.id)).toMatchObject({ kind: "question", task: { id: first.id } });
  expect(await claim()).toBeNull();

  const answer = await api<{ task: Task }>("POST", `/tasks/${first.id}/answer`, { text: "Yes" });
  expect(answer.body.task).toMatchObject({ id: first.id, state: "queued", createdAt });
  expect((await readQueue()).order).toEqual([first.id, second.id]);
  expect(await claim()).toMatchObject({ id: first.id, createdAt });
});

it("reads only what the queue needs of a pass waiting on the editor, and only for a host that can run the request", async () => {
  const send = async (instruction: string, extra: Record<string, unknown> = {}) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "codex", instruction, ...extra })).body.task;
  const register = async (models: string[]) => (await api<{ host: { id: string } }>("POST", "/hosts/register",
    { name: models.join(), platform: "test", agents: [{ id: "codex", installed: true, models }] })).body.host.id;
  const full = await register(["full"]), small = await register(["small"]);
  const claim = async (host: string) => {
    for (;;) {
      const { status, body: { task } } = await api<{ task: Task | null }>("POST", `/hosts/${host}/claim`, {});
      expect(status).toBe(200);
      if (task?.kind !== "learning_check") return task;
    }
  };
  const pass = await send("/first-cut-dialogue", { model: "full" });
  expect((await claim(full))?.id).toBe(pass.id);
  await api("POST", `/tasks/${pass.id}/complete`, { state: "done" });
  const zoom = await send("Zoom in on the demo", { model: "full" });
  const reply = await send("Keep the second take", { model: "full", context: { threadId: pass.id } });
  // The pass's hundreds of staged cuts wait on the editor. The queue counts them in SQL: the document is never read
  // whole, so even one the schema wouldn't accept holds the queue as it should.
  const cutReasons = Array.from({ length: 400 }, (_, i) => ({ start: i, end: i + 0.5, reason: "retake" }));
  app.ctx.db.prepare("INSERT INTO changes (id, project_id, state, json, created_at) VALUES (?, ?, 'ready', ?, ?)").run("chg_pass", project.id,
    JSON.stringify({ id: "chg_pass", projectId: project.id, state: "ready", intent: "suggestion", taskId: pass.id, threadId: pass.id, cutReasons }),
    new Date().toISOString());
  const select = vi.spyOn(app.ctx.repos.changes, "select"), parse = vi.spyOn(app.ctx.repos.changes, "parse");
  const queue = vi.spyOn(app.ctx.repos.tasks, "queue");

  // A host without the model the requests ask for never reads the project's queue.
  expect(await claim(small)).toBeNull();
  expect(queue).not.toHaveBeenCalled();
  // The pass holds the zoom; the reply about the pass goes ahead of it.
  expect((await claim(full))?.id).toBe(reply.id);
  expect(queue).toHaveBeenCalled();
  expect(await claim(full)).toBeNull();
  expect(app.ctx.repos.tasks.get(zoom.id)?.state).toBe("queued");
  expect(select).not.toHaveBeenCalled();
  expect(parse).not.toHaveBeenCalled();
});

it("knows an applied edit by where it was made, from whichever thread or version a request names it", async () => {
  const send = async (instruction: string, context: Record<string, unknown>) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, context })).body.task;
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const claim = async () => {
    for (;;) {
      const { task } = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {})).body;
      if (task?.kind !== "learning_check") return task?.id ?? null;
    }
  };
  const ts = new Date().toISOString();
  const change = (id: string, timelineEdits: unknown[]) => app.ctx.repos.changes.put({ id, projectId: project.id, fromVersion: "v1", toVersion: "v2",
    description: "Edit", author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits, ranges: [], state: "approved", renders: [], createdAt: ts, updatedAt: ts } as never);
  // A2 revised A's edit 0, at its own spot 1.
  change("chg_A", [{ label: "Zoom", range: { start: 2, end: 3 } }]);
  change("chg_A2", [{ label: "Title", range: { start: 0, end: 1 } }, { label: "Zoom", range: { start: 2, end: 3 }, replaces: { changeId: "chg_A", spot: 0 } }]);
  change("chg_B", [{ label: "Wrap", range: { start: 5, end: 6 } }]);
  // From its own thread, from the request that flagged it, and about its revision: one edit, so one at a time.
  const own = await send("Hold the zoom longer", { threadId: "tsk_zoom", changeId: "chg_A", editIndex: 0 });
  const flagged = await send("Ease out of the zoom", { threadId: "tsk_flagger", changeId: "chg_A", editIndex: 0 });
  const revised = await send("Zoom less", { threadId: "tsk_zoom", changeId: "chg_A2", editIndex: 1 });
  // The first edit of another change in the same thread is another edit, and runs beside it.
  const other = await send("Shorten the wrap", { threadId: "tsk_zoom", changeId: "chg_B", editIndex: 0 });
  expect(await claim()).toBe(own.id);
  const waiting = await readQueue();
  expect(waiting.wait(flagged.id)).toMatchObject({ kind: "run", task: { id: own.id } });
  expect(waiting.wait(revised.id)).toMatchObject({ kind: "run", task: { id: own.id } });
  expect(waiting.wait(other.id)).toBeUndefined();
  expect(await claim()).toBe(other.id);
  expect(await claim()).toBeNull();
  await api("POST", `/tasks/${own.id}/complete`, { state: "done" });
  expect(await claim()).toBe(flagged.id);
  expect(await claim()).toBeNull();
  await api("POST", `/tasks/${flagged.id}/complete`, { state: "done" });
  expect(await claim()).toBe(revised.id);
});

it("tells a new request the chat before it: what the editor asked and what Scarlet told them, mid-work too", async () => {
  const send = async (instruction: string, context?: Record<string, unknown>) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, ...(context && { context }) })).body.task;
  const prompt = async (task: Task) => (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  // Created a moment apart, as an editor's messages are.
  const at = (task: Task, seconds: number) => app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(task.id)!, createdAt: new Date(Date.parse("2026-11-23T10:00:00Z") + seconds * 1000).toISOString() });

  // The first request of a project is told of no chat, so a pass on a new project reads exactly what it did.
  const find = await send("find both of those clips");
  at(find, 0);
  expect((await prompt(find)).systemPrompt).not.toContain("# Earlier in this chat");

  // Scarlet shows the links while it works and closes by pointing back at them.
  const links = "Kontorovich: https://example.com/watch?v=a&t=508s\nEllenberg: https://example.com/watch?v=a&t=86s";
  appendTaskEvent(app.ctx, find, { type: "log", text: "Looking through the doc", data: { kind: "tool_call" } });
  appendTaskEvent(app.ctx, find, { type: "log", text: links, data: { kind: "editor_progress" } });
  saveTask(app.ctx, { ...app.ctx.repos.tasks.get(find.id)!, state: "done", summary: "Found both clips. I shared the timestamped links above." });

  // The next message is a request of its own, with no thread: it is told the one before it.
  const next = await send("tell me the tiemstamps");
  at(next, 60);
  const told = await prompt(next);
  expect(told.instruction).toContain("## Instruction\ntell me the tiemstamps");
  const chat = told.instruction.slice(told.instruction.indexOf("# Earlier in this chat"));
  expect(chat).toContain('1. The editor asked: "find both of those clips"');
  expect(chat).toContain("   You told them: Kontorovich: https://example.com/watch?v=a&t=508s\n   Ellenberg: https://example.com/watch?v=a&t=86s");
  expect(chat).toContain("   You closed with: Found both clips. I shared the timestamped links above.");
  // What Scarlet's tools did isn't what it told the editor, and the request itself isn't earlier than itself.
  expect(chat).not.toContain("Looking through the doc");
  expect(chat).not.toContain("tiemstamps");

  // A request that hasn't finished says so, and a long chat keeps to its latest requests, oldest first.
  const later = [];
  for (let i = 0; i < 7; i++) {
    const task = await send(`request ${i}`);
    at(task, 120 + i);
    later.push(task);
  }
  const last = await send("and the last one");
  at(last, 200);
  const long = (await prompt(last)).instruction;
  expect(long).not.toContain("find both of those clips");
  expect(long).not.toContain('"request 0"');
  expect(long).toContain('1. The editor asked: "request 1"\n   It hasn’t finished yet.');
  expect(long).toContain('6. The editor asked: "request 6"');

  // A follow-up in a thread has that thread in its own words, with what Scarlet showed there, and not twice.
  const followUp = await send("which one is longer?", { threadId: find.id });
  at(followUp, 300);
  expect(followUp.instruction).toContain(`- Asked: find both of those clips\n  You told the editor: Kontorovich: https://example.com/watch?v=a&t=508s\n  Ellenberg: https://example.com/watch?v=a&t=86s\n  You replied: Found both clips.`);
  const inThread = (await prompt(followUp)).instruction;
  expect(inThread.slice(inThread.indexOf("# Earlier in this chat"))).not.toContain("find both of those clips");

  // A check that reads a request for a rule edits no video and is told none of the chat.
  const check = app.ctx.repos.tasks.select("kind = 'learning_check' AND json_extract(json, '$.context.checksTaskId') = ?", [last.id])[0]!;
  expect((await prompt(check)).instruction).not.toContain("# Earlier in this chat");
});

/** The requests of one project as the window sends them and its host runs them, each step a moment after the last. */
async function conversation() {
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test",
    agents: [{ id: "claude", installed: true }, { id: "codex", installed: true }] });
  const moment = () => new Promise(resolve => setTimeout(resolve, 2));
  const event = (task: Task, text: string, data?: Record<string, unknown>) =>
    api("POST", `/tasks/${task.id}/events`, { startedAt: task.startedAt, type: "log", text, ...(data && { data }) });
  return {
    /** With a time, a request at a moment in the video. With a thread, a follow-up. */
    async send(instruction: string, context?: Record<string, unknown>, agent = "claude") {
      await moment();
      return (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: context?.time === undefined ? "edit" : "note", agent, instruction, context })).body.task;
    },
    /** A revision sent from an edit's card. */
    async revise(changeId: string, text: string) {
      await moment();
      return (await api<{ task: Task }>("POST", `/changes/${changeId}/revise`, { text, assignTo: "claude" })).body.task;
    },
    /** Claimed, told its prompt and at work in its session. `meanwhile`: what happens before the host reports that. */
    async start(id: string, sessionId: string, meanwhile?: () => Promise<void>) {
      await moment();
      const { task } = (await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: id })).body;
      const { body: told } = await api<TaskPrompt>("GET", `/tasks/${id}/prompt`);
      await meanwhile?.();
      await event(task, "Starting the editing agent.");
      await event(task, "Session started", { kind: "init", sessionId });
      return { task, told };
    },
    /** An update the editor reads while it works. */
    async say(task: Task, text: string) {
      await event(task, text, { kind: "editor_progress" });
    },
    async ask(task: Task, question: string, answer: string) {
      await moment();
      await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: question });
      await api("POST", `/tasks/${task.id}/answer`, { text: answer });
    },
    save(task: Task, description: string, state = "approved", id = `chg_${description.replace(/\W+/g, "_")}`) {
      const at = new Date().toISOString();
      app.ctx.repos.changes.put({ id, projectId: project.id, taskId: task.id, threadId: task.context.threadId, fromVersion: "v1", toVersion: "v2", description,
        author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [{ label: description, range: { start: 5, end: 6 } }], ranges: [], state, renders: [], createdAt: at, updatedAt: at } as never);
      return id;
    },
    /** A session whose context grew past 120,000 isn't kept for the next request. */
    async finish(task: Task, summary: string, peakContext = 30_000) {
      await moment();
      await event(task, "", { kind: "usage_steps", steps: 3, peakContext });
      await api("POST", `/tasks/${task.id}/complete`, { ifStartedAt: task.startedAt, state: "done", summary });
    },
    /** It ends without the camera's transcript, so the editor can have it carried on. */
    async finishWithout(task: Task, summary: string) {
      await event(task, "Waiting for the transcript", { kind: "media_wait", wait: "transcript", mediaId: "cam" });
      await this.finish(task, summary);
    },
    /** It fails with nothing saved, so the editor's Retry starts it over. */
    async fail(task: Task) {
      await moment();
      await api("POST", `/tasks/${task.id}/complete`, { ifStartedAt: task.startedAt, state: "failed", error: "The model stopped replying." });
    },
    async retry(task: Task) {
      await moment();
      return (await api<{ task: Task }>("POST", `/tasks/${task.id}/retry`, {})).body.task;
    },
    /** Scarlet quits while the request works. The attempt that carries on after it opens again. */
    async quit(task: Task) {
      await moment();
      await api("POST", `/tasks/${task.id}/complete`, { ifStartedAt: task.startedAt, state: "cancelled", interrupted: true });
      return app.ctx.repos.tasks.get(app.ctx.repos.tasks.get(task.id)!.retryTaskId!)!;
    },
  };
}
const LARGE = 150_000;
/** What a prompt says it was asked, and the chat it says came before. */
const instructionOf = ({ instruction }: TaskPrompt) => instruction.split("## Instruction\n")[1]!.split("\n\n## Context")[0]!;
const chatOf = ({ instruction }: TaskPrompt) => instruction.split("# Earlier in this chat\n")[1] ?? "";

it("tells a follow-up sent while its request still works what that request asked, was answered, said and changed", async () => {
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  let { task: run } = await chat.start(first.id, "sess_1");
  const followUp = await chat.send("Now do the same for the second half", { threadId: first.id });
  // It waits its turn, and all of this happens before it starts.
  await chat.ask(run, "Cut the sponsor read at 1:10 too?", "No, never cut the sponsor read.");
  ({ task: run } = await chat.start(first.id, "sess_1"));
  chat.save(run, "Cut four pauses in the first half");
  await chat.finish(run, "Cut the first half to 1:52 and left the sponsor read alone.", LARGE);

  const { told } = await chat.start(followUp.id, "sess_2");
  expect(told.resumeSession).toBeUndefined();
  expect(instructionOf(told)).toBe(`This continues an earlier request in the same thread.
- Asked: Tighten the interview
  Asked editor: Cut the sponsor read at 1:10 too?
  Editor answered: No, never cut the sponsor read.
  You replied: Cut the first half to 1:52 and left the sponsor read alone.
Latest change: "Cut four pauses in the first half" (approved).

Now: Now do the same for the second half`);
});

it("tells a follow-up what came before it once, whichever of the requests a quit cut short", async () => {
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  const { task: cutShort } = await chat.start(first.id, "sess_1");
  const followUp = await chat.send("Now do the same for the second half", { threadId: first.id });
  const again = await chat.quit(cutShort);
  let { task: run } = await chat.start(again.id, "sess_1");
  await chat.ask(run, "Cut the sponsor read at 1:10 too?", "No, never cut the sponsor read.");
  ({ task: run } = await chat.start(again.id, "sess_1"));
  await chat.finish(run, "Cut the first half to 1:52 and left the sponsor read alone.", LARGE);
  const { task: at, told } = await chat.start(followUp.id, "sess_2");
  const before = `This continues an earlier request in the same thread.
- Asked: Tighten the interview
  Asked editor: Cut the sponsor read at 1:10 too?
  Editor answered: No, never cut the sponsor read.
  You replied: Cut the first half to 1:52 and left the sponsor read alone.

Now: Now do the same for the second half`;
  expect(instructionOf(told)).toBe(before);

  // The follow-up starts over in a session of its own: what it saved is its own work, not an earlier request's.
  const change = chat.save(at, "Cut two pauses in the second half");
  const later = await chat.quit(at);
  const fresh = (await api<TaskPrompt>("GET", `/tasks/${later.id}/prompt?fresh=1`)).body;
  expect(instructionOf(fresh)).toBe(`${before}

Resume this interrupted request. Continue only the unfinished work: the saved changes below and their states say what is done. Keep saved proposals and honor the editor’s decisions, including rejected or partially approved edits.
Saved change ${change} [approved], version v2: Cut two pauses in the second half`);
});

it("tells a request tried again what its first try was answered once, and what ran in between", async () => {
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  await chat.finish((await chat.start(first.id, "sess_1")).task, "Cut the first half to 1:52.", LARGE);
  const followUp = await chat.send("Now do the same for the second half", { threadId: first.id });
  const { task: run } = await chat.start(followUp.id, "sess_2");
  await chat.ask(run, "Cut the sponsor read at 1:10 too?", "No, never cut the sponsor read.");
  const { task: failing } = await chat.start(followUp.id, "sess_2");
  await chat.fail(failing);
  const between = await chat.send("Lower the music", { threadId: first.id });
  await chat.finish((await chat.start(between.id, "sess_3")).task, "Lowered the music.", LARGE);
  const again = await chat.retry(failing);
  const told = async () => instructionOf((await api<TaskPrompt>("GET", `/tasks/${again.id}/prompt`)).body);
  expect(await told()).toBe(`This continues an earlier request in the same thread.
- Asked: Tighten the interview
  You replied: Cut the first half to 1:52.
- Asked: Lower the music
  You replied: Lowered the music.

Now: Now do the same for the second half
Agent asked: Cut the sponsor read at 1:10 too?
Editor answered: No, never cut the sponsor read.`);
  // Given new words before it starts, it asks something else, and its first try is an earlier request.
  await api("POST", `/tasks/${again.id}/reword`, { text: "Do it for the whole video" });
  expect(await told()).toBe(`This continues an earlier request in the same thread.
- Asked: Tighten the interview
  You replied: Cut the first half to 1:52.
- Asked: Now do the same for the second half
  Asked editor: Cut the sponsor read at 1:10 too?
  Editor answered: No, never cut the sponsor read.
- Asked: Lower the music
  You replied: Lowered the music.

Now: Do it for the whole video`);
});

it("tells the request a conversation began with, tried again, what was asked in it since", async () => {
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  const { task: failing } = await chat.start(first.id, "sess_1");
  const followUp = await chat.send("Lower the music", { threadId: first.id });
  await chat.fail(failing);
  await chat.finish((await chat.start(followUp.id, "sess_2")).task, "Lowered the music.", LARGE);

  const again = await chat.start((await chat.retry(failing)).id, "sess_3");
  expect(instructionOf(again.told)).toBe(`This continues an earlier request in the same thread.
- Asked: Lower the music
  You replied: Lowered the music.

Now: Tighten the interview`);
  // Its session holds that from then on.
  await chat.finish(again.task, "Cut it to 1:52.");
  const { told } = await chat.start((await chat.send("Add a title", { threadId: first.id })).id, "sess_3");
  expect(told.resumeSession).toBe("sess_3");
  expect(instructionOf(told)).toBe("Add a title");
  expect(chatOf(told)).toBe("");
});

it("tells a follow-up each time Scarlet closed a request that ended without its transcripts and was carried on", async () => {
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  let { task: run } = await chat.start(first.id, "sess_1");
  await chat.finishWithout(run, "The opening is tight. The rest waits for the camera's transcript. Should the sponsor read stay?");
  // The editor replies to that while another request works, and the first goes on before the reply's turn comes.
  const { task: music } = await chat.start((await chat.send("Lower the music")).id, "sess_2");
  const reply = await chat.send("Yes, keep it", { threadId: first.id });
  const again = await chat.retry(run);
  await chat.finish(music, "Lowered the music.");
  ({ task: run } = await chat.start(again.id, "sess_3"));
  await chat.ask(run, "Cut the second take of the intro?", "Yes, cut it.");
  ({ task: run } = await chat.start(again.id, "sess_3"));
  await chat.finish(run, "Tightened the rest.", LARGE);

  const { task: next, told } = await chat.start(reply.id, "sess_4");
  expect(told.resumeSession).toBeUndefined();
  expect(instructionOf(told)).toBe(`This continues an earlier request in the same thread.
- Asked: Tighten the interview
  You replied: The opening is tight. The rest waits for the camera's transcript. Should the sponsor read stay?
  Asked editor: Cut the second take of the intro?
  Editor answered: Yes, cut it.
  You replied: Tightened the rest.

Now: Yes, keep it`);
  // A new conversation is told both too.
  await chat.finish(next, "It stays.", LARGE);
  expect(chatOf((await chat.start((await chat.send("Add captions")).id, "sess_5")).told)).toContain(`. The editor asked: "Tighten the interview"
   You told them: The opening is tight. The rest waits for the camera's transcript. Should the sponsor read stay?
   You asked them: "Cut the second take of the intro?"
   They answered: "Yes, cut it."
   You closed with: Tightened the rest.`);
});

it("tells the session that carried a pass on how it had closed before, once", async () => {
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  const { task: run } = await chat.start(first.id, "sess_1");
  // A pass closes with Scarlet's receipt. Its own words are kept beside that, and handed on to the try that carries it on.
  const pass = chat.save(run, "Cut the repeats", "approved", `chg_${"a".repeat(64)}_applied`);
  app.ctx.repos.tasks.put({ ...app.ctx.repos.tasks.get(run.id)!, changeIds: [pass] });
  await chat.say(run, "Listening to the first half.");
  await chat.finishWithout(run, "The rest waits for the camera's transcript. Should the sponsor read stay?");
  const { task: music } = await chat.start((await chat.send("Lower the music")).id, "sess_2");
  const reply = await chat.send("Yes, keep it", { threadId: first.id });
  const elsewhere = await chat.send("Brighten the picture");
  const later = await chat.send("Tighten the outro too", { threadId: first.id });
  const again = await chat.retry(run);
  await chat.finish(music, "Lowered the music.");
  await chat.finish((await chat.start(again.id, "sess_3")).task, "Tightened the rest.");

  const next = await chat.start(reply.id, "sess_3");
  expect(next.told.resumeSession).toBe("sess_3");
  expect(instructionOf(next.told)).toBe("Yes, keep it");
  expect(chatOf(next.told)).toContain(`
1. The editor asked: "Tighten the interview"
   You told them: The rest waits for the camera's transcript. Should the sponsor read stay?
2. The editor asked: "Lower the music"`);
  await chat.finish(next.task, "It stays.");
  // The session has heard it now.
  const between = await chat.start(elsewhere.id, "sess_3");
  expect(between.told.resumeSession).toBe("sess_3");
  expect(chatOf(between.told)).toBe("");
  await chat.finish(between.task, "Brightened it.");
  // Back from another conversation, a follow-up is told its thread: what the session ran itself is only named.
  const { told } = await chat.start(later.id, "sess_3");
  expect(told.resumeSession).toBe("sess_3");
  expect(instructionOf(told)).toBe(`This continues an earlier request in the same thread.
- Asked: Tighten the interview
  You replied: Applied the reviewed dialogue edit.
  Your reply to the editor: The rest waits for the camera's transcript. Should the sponsor read stay?
- Asked: Yes, keep it
Latest change: "Cut the repeats" (approved).

Now: Tighten the outro too`);
});

it("tells a follow-up what Scarlet said and was answered last, in a request carried on after three later ones", async () => {
  const chat = await conversation();
  const first = await chat.send("Find links for the claims");
  const { task: stopped } = await chat.start(first.id, "sess_1");
  await api("POST", `/tasks/${stopped.id}/cancel`);
  for (const [i, words] of ["Lower the music", "Brighten the picture", "Warm the colors"].entries()) {
    const { id } = await chat.send(words, { threadId: first.id });
    let { task } = await chat.start(id, `sess_1${i}`);
    for (const question of ["All of it?", "By how much?"]) {
      await chat.ask(task, question, "You choose.");
      ({ task } = await chat.start(id, `sess_1${i}`));
    }
    await chat.finish(task, "Done.", LARGE);
  }
  let { task: run } = await chat.start((await chat.retry(stopped)).id, "sess_2");
  await chat.say(run, "The links are example.org/a and example.org/b.");
  await chat.ask(run, "Are two enough?", "Two is plenty.");
  ({ task: run } = await chat.start(run.id, "sess_2"));
  await chat.finish(run, "I shared the links above.", LARGE);

  const { told } = await chat.start((await chat.send("Open the second one", { threadId: first.id })).id, "sess_3");
  expect(instructionOf(told)).toContain(`
- Asked: Find links for the claims
  You told the editor: The links are example.org/a and example.org/b.
  Asked editor: Are two enough?
  Editor answered: Two is plenty.
  You replied: I shared the links above.
- Asked: Lower the music
`);
});

it("tells a follow-up its thread as it stands in a session kept from another conversation", async () => {
  const chat = await conversation();
  const first = await chat.send("Add captions throughout");
  const { task: run } = await chat.start(first.id, "sess_1");
  const followUp = await chat.send("Make them smaller", { threadId: first.id });
  const beside = await chat.send("Add a chapter card here", { time: 20 });
  const { task: spot } = await chat.start(beside.id, "sess_2");
  await chat.finish(run, "Captioned the whole video in white.");
  await chat.finish(spot, "Added the chapter card.");
  const { told } = await chat.start(followUp.id, "sess_2");
  expect(told.resumeSession).toBe("sess_2");
  expect(instructionOf(told)).toBe(`This continues an earlier request in the same thread.
- Asked: Add captions throughout
  You replied: Captioned the whole video in white.

Now: Make them smaller`);
  expect(chatOf(told)).toBe("");
});

it("tells a request that continues a kept session what ran beside that session's last request", async () => {
  const chat = await conversation();
  const cards = await chat.send("Add chapter cards throughout");
  const { task: run } = await chat.start(cards.id, "sess_1");
  // A moment of its own, and an edit the cards' request has already made. Both run beside it, and its session never hears.
  const beside = await chat.send("Add a lower third for Ana. Keep them all yellow.", { time: 125 });
  const { task: spot } = await chat.start(beside.id, "sess_2");
  const reply = await chat.send("Use the logo on it", { threadId: cards.id, changeId: chat.save(run, "Chapter card"), editIndex: 0 });
  const { task: revision } = await chat.start(reply.id, "sess_3");
  await chat.finish(spot, "Added Ana's lower third in yellow.");
  await chat.finish(revision, "Put the logo on the card.");
  await chat.finish(run, "Added the chapter cards.");

  // Sent to the same conversation, so only its words go to the session, and the chat holds the reply too.
  const next = await chat.start((await chat.send("Make the cards bigger", { threadId: cards.id })).id, "sess_1");
  expect(next.told.resumeSession).toBe("sess_1");
  expect(instructionOf(next.told)).toBe("Make the cards bigger");
  expect(chatOf(next.told)).toContain(`
1. The editor asked: "Add a lower third for Ana. Keep them all yellow."
   You closed with: Added Ana's lower third in yellow.
2. The editor asked: "Use the logo on it"
   You closed with: Put the logo on the card.`);
  expect(next.told.instruction).not.toContain("Add chapter cards throughout");
  await chat.finish(next.task, "Made the cards bigger.");
  const after = await chat.start((await chat.send("Add one for Ben here", { time: 190 })).id, "sess_1");
  expect(after.told.resumeSession).toBe("sess_1");
  expect(chatOf(after.told)).toBe("");
});

it("tells a kept session how a request beside it ended while it waited for the editor's answer", async () => {
  const chat = await conversation();
  const captions = await chat.send("Add captions throughout");
  let { task: run } = await chat.start(captions.id, "sess_1");
  const card = await chat.send("Add a chapter card here", { time: 20 });
  let { task: spot, told } = await chat.start(card.id, "sess_2");
  expect(chatOf(told)).toContain('1. The editor asked: "Add captions throughout"\n   It hasn’t finished yet.');
  await chat.ask(run, "Does the logo stay under them?", "The logo stays on screen throughout, always.");
  ({ task: run } = await chat.start(captions.id, "sess_1"));
  await chat.ask(spot, "Which font?", "The one the captions have.");
  await chat.finish(run, "Captioned the whole video.");
  ({ task: spot } = await chat.start(card.id, "sess_2"));
  await chat.finish(spot, "Added the chapter card.");

  ({ told } = await chat.start((await chat.send("Lower the music")).id, "sess_2"));
  expect(told.resumeSession).toBe("sess_2");
  expect(chatOf(told)).toContain(`
1. The editor asked: "Add captions throughout"
   You asked them: "Does the logo stay under them?"
   They answered: "The logo stays on screen throughout, always."
   You closed with: Captioned the whole video.`);
  expect(told.instruction).not.toContain("Add a chapter card here");
});

it("tells a kept session how a request beside it ended that finished while the session was opening", async () => {
  const chat = await conversation();
  const { task: title } = await chat.start((await chat.send("Add a title here", { time: 20 })).id, "sess_1");
  const cough = await chat.send("Cut the cough here", { time: 200 });
  const opened = await chat.start(cough.id, "sess_2", () => chat.finish(title, "The title says Hello."));
  expect(chatOf(opened.told)).toContain('1. The editor asked: "Add a title here"\n   It hasn’t finished yet.');
  await chat.ask(opened.task, "The breath too?", "Yes.");
  await chat.finish((await chat.start(cough.id, "sess_2")).task, "Cut both.");

  const { told } = await chat.start((await chat.send("Make the title bigger")).id, "sess_2");
  expect(told.resumeSession).toBe("sess_2");
  expect(chatOf(told)).toContain('1. The editor asked: "Add a title here"\n   You closed with: The title says Hello.');
});

it("tells a follow-up its thread in a session kept from revisions sent from an edit's card, which are told their own words", async () => {
  // A revision suggests no next request. With suggestions off a follow-up has the same standing prompt, and its session.
  await api("PATCH", "/settings", { promptSuggestions: false });
  const chat = await conversation();
  const first = await chat.send("Tighten the interview");
  let { task: run } = await chat.start(first.id, "sess_1");
  await chat.ask(run, "Cut the sponsor read at 1:10 too?", "No, never cut the sponsor read.");
  ({ task: run } = await chat.start(first.id, "sess_1"));
  const staged = [chat.save(run, "Cut four pauses", "ready"), chat.save(run, "Cut two ums", "ready")];
  await chat.finish(run, "Cut the first half to 1:52.", LARGE);
  for (const [i, id] of staged.entries()) {
    const revision = await chat.start((await chat.revise(id, "Cut a fifth one")).id, "sess_2");
    expect(revision.told.resumeSession).toBe(i ? "sess_2" : undefined);
    expect(chatOf(revision.told)).toBe("");
    await chat.finish(revision.task, "Cut a fifth.");
  }

  const { told } = await chat.start((await chat.send("Now do the second half", { threadId: first.id })).id, "sess_2");
  expect(told.resumeSession).toBe("sess_2");
  expect(instructionOf(told)).toBe("Now do the second half");
  expect(chatOf(told)).toContain(`
1. The editor asked: "Tighten the interview"
   You asked them: "Cut the sponsor read at 1:10 too?"
   They answered: "No, never cut the sponsor read."
   You closed with: Cut the first half to 1:52.`);
  expect(chatOf(told)).not.toContain("Cut a fifth one");
});

it("tells a request tried again in a session kept from another edit's revision what it was answered", async () => {
  const chat = await conversation();
  const { task: run } = await chat.start((await chat.send("Tighten the interview")).id, "sess_1");
  const staged = [chat.save(run, "Cut four pauses", "ready"), chat.save(run, "Cut two ums", "ready")];
  await chat.finish(run, "Cut the first half to 1:52.", LARGE);
  const revision = await chat.revise(staged[0]!, "Keep the last one");
  let { task: failing } = await chat.start(revision.id, "sess_2");
  await chat.ask(failing, "Which one is last?", "The one before the punchline.");
  ({ task: failing } = await chat.start(revision.id, "sess_2"));
  await chat.fail(failing);
  await chat.finish((await chat.start((await chat.revise(staged[1]!, "Keep the first um")).id, "sess_3")).task, "Kept it.");

  const { told } = await chat.start((await chat.retry(failing)).id, "sess_3");
  expect(told.resumeSession).toBe("sess_3");
  expect(instructionOf(told)).toBe(`Keep the last one
Agent asked: Which one is last?
Editor answered: The one before the punchline.`);
});

it("tells an approved edit that has to be made again why, in the session kept from the request that made it", async () => {
  await api("PATCH", "/settings", { promptSuggestions: false });
  app.ctx.repos.projects.putMedia(project.id, { id: "cam", name: "Camera", kind: "video", path: "cam.mov", duration: 30 }, "ready");
  const { version } = storeVersion(app.ctx, project.id, timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 30 }]), { parent: null });
  app.ctx.repos.projects.update(project.id, { head: version });
  const cut = (description: string, start: number, end: number, more: object) => proposeChange(app.ctx, localUser(app.ctx), project.id,
    { description, fromVersion: version, skipRender: true, intent: "suggestion", ops: [{ op: "rippleDelete", start, end }], ...more }).change;
  const chat = await conversation();
  const { task: run } = await chat.start((await chat.send("Tighten the interview")).id, "sess_1");
  const staged = cut("Cut the second take", 12, 18, { taskId: run.id, author: { type: "agent", id: "claude", name: "Claude" } });
  await chat.finish(run, "One cut to check.");
  // The editor's own cut over the same footage goes in first.
  cut("Cut here", 14, 22, { intent: "requested", autoApprove: true });
  const { body } = await api<{ outcome: string; task: Task }>("POST", `/changes/${staged.id}/approve`, {});
  expect(body.outcome).toBe("sent_back");

  const { told } = await chat.start(body.task.id, "sess_1");
  expect(told.resumeSession).toBe("sess_1");
  expect(instructionOf(told)).toMatch(/^Redo this change on the current edit: "Cut the second take"\. It was approved, but .* it overlaps with a change approved since/);
});

it("tells a kept session nothing it holds already, however the requests were sent", async () => {
  const chat = await conversation();
  // All sent at once. The first is another model's, and the rest take turns in one session.
  const music = await chat.send("Lower the music", undefined, "codex");
  const sent = [music];
  for (const words of ["Simplify the graphics", "Brighten the picture", "Warm the colors"]) sent.push(await chat.send(words));
  const later = await chat.send("Lower them once more", { threadId: sent[1]!.id });
  await chat.finish((await chat.start(music.id, "sess_codex")).task, "Lowered the music.");
  // The session is told of the other model's request as it opens, and of nothing again after that.
  const opened = await chat.start(sent[1]!.id, "sess_1");
  expect(opened.told.resumeSession).toBeUndefined();
  expect(chatOf(opened.told)).toContain('1. The editor asked: "Lower the music"\n   You closed with: Lowered the music.');
  await chat.finish(opened.task, "Simplified the graphics.");
  for (const task of sent.slice(2)) {
    const { task: run, told } = await chat.start(task.id, "sess_1");
    expect(told.resumeSession).toBe("sess_1");
    expect(chatOf(told)).toBe("");
    await chat.finish(run, "Done.");
  }
  // Back in an earlier conversation, its words say which request they follow. The session did that one itself.
  const { told } = await chat.start(later.id, "sess_1");
  expect(told.resumeSession).toBe("sess_1");
  expect(instructionOf(told)).toBe(`This continues an earlier request in the same thread.
- Asked: Simplify the graphics

Now: Lower them once more`);
  expect(chatOf(told)).toBe("");
});

it("keeps the history of one edit through rewording and revisions, separate from its parent, siblings and project chat", async () => {
  const send = async (instruction: string, context?: Task["context"]) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, context })).body.task;
  const finish = (task: Task, reply: string) => saveTask(app.ctx, { ...task, state: "done", reply });
  const other = await send("Unrelated project discussion");
  finish({ ...other, createdAt: "2026-01-01T00:00:00.000Z" }, "Unrelated project reply");
  const parent = await send("Run the entire workflow");
  finish(parent, "Parent recap");
  const threadId = parent.id;
  const ts = new Date().toISOString();
  const change = (id: string, timelineEdits: Change["timelineEdits"]) => app.ctx.repos.changes.put({
    id, threadId, projectId: project.id, fromVersion: "v1", toVersion: "v2", description: "Two graphics", timelineEdits,
    author: { type: "agent", name: "Claude" }, noteIds: [], ranges: [], state: "approved", renders: [], createdAt: ts, updatedAt: ts,
  } as Change);
  change("chg_pair", [{ label: "Opening graphic", range: { start: 2, end: 3 } }, { label: "Closing graphic", range: { start: 6, end: 7 } }]);
  const opening = { threadId, changeId: "chg_pair", editIndex: 0 };
  const closing = { ...opening, editIndex: 1 };
  const first = await send("Move the opening higher", opening);
  expect(first.instruction).toBe("Move the opening higher");
  const sibling = await send("Use green on the closing", closing);
  finish(sibling, "Changed the closing to green");
  const second = await send("Try it again", opening);
  const reworded = (await api<{ task: Task }>("POST", `/tasks/${second.id}/reword`, { text: "A little higher" })).body.task;
  expect(reworded.instruction).toBe("A little higher");
  // The earlier turn can finish after the follow-up was queued.
  const question = appendTaskEvent(app.ctx, first, { type: "question", text: "Above the title?" });
  const answer = appendTaskEvent(app.ctx, question.task, { type: "answer", text: "Yes, just above" });
  finish(answer.task, "Moved the opening up");
  const later = await send("Later request about the opening", opening);
  const prompt = (t: Task) => taskPrompt(app.ctx, t, { fresh: true }).instruction;
  const told = prompt(reworded);
  expect(told).toContain("Opening graphic");
  expect(told).toContain("Move the opening higher");
  expect(told).toContain("Moved the opening up");
  expect(told).toContain("Above the title?");
  expect(told).toContain("Yes, just above");
  expect(told).toContain("A little higher");
  expect(told).not.toMatch(/Unrelated project|entire workflow|Parent recap|green|Try it again|Later request|Earlier in this chat/);
  expect(prompt(sibling)).not.toContain("Move the opening higher");
  // A pre-update queued reply already has the original thread baked into its saved instruction.
  expect(prompt({ ...later, instruction: "This continues an earlier request in the same thread.\n- Asked: Parent recap\n\nNow: Later request about the opening" }))
    .not.toContain("Parent recap");
  change("chg_v2", [{ label: "Revised opening", range: { start: 2, end: 3 }, replaces: { changeId: "chg_pair", spot: 0 } }]);
  const revision = await send("Keep that position", { threadId, changeId: "chg_v2", editIndex: 0 });
  expect(prompt(revision)).toContain("Moved the opening up");
  expect(prompt(revision)).not.toContain("green");
  // Changing the leading member of a grouped row keeps the same conversation.
  const together = await send("Match this pair", { ...opening, momentEdits: [{ changeId: "chg_pair", spot: 1 }] });
  const reordered = await send("Try the pair again", { ...closing, momentEdits: [{ changeId: "chg_pair", spot: 0 }] });
  expect(prompt(reordered)).toContain("Match this pair");
  expect(prompt(await send("Just the opening", opening))).not.toContain(together.instruction);
});

it("resumes an edit's own question but rebuilds an answer that inherited the original session before the update", () => {
  const threadId = "tsk_original";
  const reply = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Resize the title",
    createdBy: { type: "human", name: "Editor" }, context: { threadId, changeId: "chg_title", editIndex: 0, message: "Resize the title" } });
  const question = appendTaskEvent(app.ctx, reply, { type: "question", text: "How much smaller?" });
  const { task } = appendTaskEvent(app.ctx, question.task, { type: "answer", text: "Half the size" });
  const session = { agent: task.agent, id: "sess_title" };
  expect(taskPrompt(app.ctx, { ...task, session }).resumeSession).toBe(session.id);
  const old = { ...task, session, sessionWorkspaceId: threadId,
    instruction: "This continues an earlier request in the same thread.\n- Asked: Shared history\n\nNow: Resize the title" };
  const fresh = taskPrompt(app.ctx, old);
  expect(fresh.resumeSession).toBeUndefined();
  expect(fresh.sessionWorkspaceId).toBe(task.id);
  expect(fresh.instruction).toContain("Resize the title");
  expect(fresh.instruction).toContain("Half the size");
  expect(fresh.instruction).not.toContain("Shared history");
});

it("keeps a staged cut's conversation when another cut takes its old number", () => {
  const ts = new Date().toISOString();
  const threadId = "tsk_pass";
  const pass = (id: string, starts: number[], replacedBy?: string) => app.ctx.repos.changes.put({
    id, threadId, projectId: project.id, fromVersion: "ver_a", toVersion: `ver_${id}`,
    description: "Dialogue pass", author: { type: "agent", name: "Claude" }, intent: "suggestion", noteIds: [], ranges: [], renders: [],
    cutReasons: starts.map(start => ({ start, end: start + 1, reason: "Stumble" })), createdAt: ts, updatedAt: ts,
    state: replacedBy ? "rejected" : "ready", replacedBy,
  } as Change);
  pass("chg_first", [10, 20], "chg_next");
  pass("chg_next", [5, 10, 20]);
  const reply = (changeId: string, cutIndex: number, instruction: string) => createTask(app.ctx, {
    projectId: project.id, kind: "revise", agent: "claude", instruction, createdBy: { type: "human", name: "Editor" },
    context: { threadId, changeId, cutIndex, message: instruction },
  });
  reply("chg_first", 0, "Leave a breath here");
  reply("chg_first", 1, "Remove the whole pause");
  const told = taskPrompt(app.ctx, reply("chg_next", 1, "Just a little more")).instruction;
  expect(told).toContain("Leave a breath here");
  expect(told).not.toContain("Remove the whole pause");
  // Only the second staged cut was applied. It is now the first applied spot.
  app.ctx.repos.changes.put({ ...app.ctx.repos.changes.get("chg_next")!, state: "approved",
    appliedReview: { originalVersion: "ver_a", originalDuration: 30, duration: 29, joins: [{ at: 10, removed: { start: 10, end: 11 }, reviewIndex: 1 }] } });
  const applied = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Why this cut?",
    createdBy: { type: "human", name: "Editor" }, context: { threadId, changeId: "chg_next", editIndex: 0 } });
  const after = taskPrompt(app.ctx, applied).instruction;
  expect(after).toContain("Leave a breath here");
  expect(after).toContain("Just a little more");
  expect(after).not.toContain("Remove the whole pause");
});

it("does not reopen a project or sibling model session when replying to an edit", async () => {
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const run = async (instruction: string, context?: Task["context"]) => {
    const { body } = await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, context });
    const { body: { task } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id });
    const prompt = taskPrompt(app.ctx, task);
    await api("POST", `/tasks/${task.id}/events`, { startedAt: task.startedAt, type: "log", text: "Started", data: { kind: "init", sessionId: "sess_" + task.id } });
    const done = (await api<{ task: Task }>("POST", `/tasks/${task.id}/complete`, { state: "done", summary: "Done" })).body.task;
    return { done, prompt };
  };
  const parent = (await run("Original full project run")).done;
  expect(parent.sessionWarmUntil).toBeDefined();
  const target = { threadId: parent.id, changeId: "chg_graphics", editIndex: 0 };
  const a = await run("Make the first graphic blue", target);
  expect(a.prompt.resumeSession).toBeUndefined();
  expect(a.prompt.sessionWorkspaceId).toBeUndefined();
  const b = await run("Make the second graphic bigger", { ...target, editIndex: 1 });
  expect(b.prompt.resumeSession).toBeUndefined();
  expect(b.prompt.instruction).not.toMatch(/Original full project run|first graphic blue/);
  const again = await run("Darker", target);
  expect(again.prompt.instruction).toContain("Make the first graphic blue");
  expect(again.prompt.instruction).not.toContain("second graphic bigger");
});

it("names the staged cut a request is about from the pass that waits when it runs, after the editor's words as said", () => {
  const editor = { type: "human" as const, name: "Editor" };
  const ts = new Date().toISOString();
  const pass = (id: string, reason: string, extra: object) => app.ctx.repos.changes.put({ id, projectId: project.id, fromVersion: "ver_a", toVersion: `ver_${id}`,
    description: "Dialogue pass", author: { type: "agent", name: "Claude" }, intent: "suggestion", noteIds: [], timelineEdits: [], ranges: [], renders: [],
    cutReasons: [{ start: 10, end: 12, reason, summary: "Took out a false start" }], createdAt: ts, updatedAt: ts, ...extra } as unknown as Change);
  // The editor sent the words about the pass they saw. A revision of another call replaced that pass before this ran.
  pass("chg_seen", "The first take stumbles.", { state: "rejected", rejectReason: "Replaced by a later revision of the same cut.", replacedBy: "chg_now" });
  pass("chg_now", "The second take is cleaner.", { state: "ready" });
  const sent = createTask(app.ctx, { projectId: project.id, kind: "revise", agent: "claude", instruction: "Leave more air before it",
    context: { changeId: "chg_seen", cutIndex: 0, time: 10, end: 12, message: "Leave more air before it" }, createdBy: editor });
  expect(sent.instruction).toBe("Leave more air before it");
  const told = taskPrompt(app.ctx, sent).instruction;
  const instrSection = told.slice(told.indexOf("## Instruction"), told.indexOf("## Context"));
  expect(instrSection).toContain("Leave more air before it\n\nThis feedback is about one staged cut only: cut index 0 of change chg_now, removing 10.00–12.00 s.");
  expect(instrSection).toContain('Why this cut was proposed: "The second take is cleaner."');
  expect(instrSection).not.toContain("chg_seen");
  // A request saved before the reference was built at run time has it in its words already, and keeps it as it was.
  const frozen = createTask(app.ctx, { projectId: project.id, kind: "revise", agent: "claude",
    instruction: "Leave more air before it\n\nThis feedback is about one staged cut only: cut index 0 of change chg_seen.",
    context: { changeId: "chg_seen", cutIndex: 0, time: 10, end: 12, message: "Leave more air before it" }, createdBy: editor });
  expect(taskPrompt(app.ctx, frozen).instruction.match(/This feedback is about/g)).toHaveLength(1);
});

it("tells a run its host relaunched without its harness's shell that it has none", async () => {
  const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Make a lower third", createdBy: { type: "human", name: "Editor" } });
  const shell = "Beside Scarlet's tools you have your harness's own: a shell";
  expect(taskPrompt(app.ctx, task, { workDir: "/run/artifacts" }).systemPrompt).toContain(shell);
  const without = taskPrompt(app.ctx, task, { workDir: "/run/artifacts", shell: false });
  expect(without.systemPrompt).not.toContain(shell);
  expect(without.instruction).toContain("Your task artifact directory is: /run/artifacts");
  // Hosts ask for it by the prompt's address.
  const asked = await app.app.request(`/api/tasks/${task.id}/prompt?workDir=%2Frun%2Fartifacts&shell=0`, { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
  expect(((await asked.json()) as TaskPrompt).systemPrompt).not.toContain(shell);
});

it("validates referenced project mediaIds on create and answer, and includes them in the prompt", async () => {
  const { body: { project: own } } = await api<{ project: Project }>("POST", "/projects", { name: "Media refs" });
  const { body: { project: other } } = await api<{ project: Project }>("POST", "/projects", { name: "Other project" });
  app.ctx.repos.projects.putMedia(own.id, { id: "med_a", kind: "video", name: "a-cam.mov", path: "media/a-cam.mov", hash: "h1", duration: 12.5 }, "ready");
  app.ctx.repos.projects.putMedia(own.id, { id: "med_logo", kind: "image", name: "logo.png", path: "media/logo.png", hash: "h2", width: 512, height: 512 }, "ready");
  app.ctx.repos.projects.putMedia(other.id, { id: "med_other", kind: "video", name: "foreign.mov", path: "media/foreign.mov", hash: "h3", duration: 5 }, "ready");

  // Rejects media from another project.
  const bad = await api<{ error: string }>("POST", `/projects/${own.id}/tasks`, {
    kind: "edit", agent: "claude", instruction: "Use this clip", context: { mediaIds: ["med_other"] },
  });
  expect(bad.status).toBe(400);

  // Accepts and deduplicates project mediaIds, and includes them in the prompt.
  const created = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, {
    kind: "edit", agent: "claude", instruction: "Use this clip", context: { mediaIds: ["med_a", "med_a"] },
  });
  expect(created.status).toBe(201);
  expect(created.body.task.context.mediaIds).toEqual(["med_a"]);

  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const { body: { task: active } } = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: created.body.task.id });
  const initialPrompt = (await api<TaskPrompt>("GET", `/tasks/${active.id}/prompt`)).body;
  expect(initialPrompt.instruction).toContain('- Project media referenced by the editor: "a-cam.mov" (video, 12.5 s), mediaId med_a');

  // Answering a question with dragged project media merges mediaIds and tells a resumed session.
  await api("POST", `/tasks/${active.id}/question`, { startedAt: active.startedAt, text: "Which logo?", sessionId: "sess_1" });
  const answered = await api<{ task: Task }>("POST", `/tasks/${active.id}/answer`, { text: "Use this one", mediaIds: ["med_logo"] });
  expect(answered.status).toBe(200);
  expect(answered.body.task.context.mediaIds).toEqual(["med_a", "med_logo"]);
  const resumedPrompt = (await api<TaskPrompt>("GET", `/tasks/${active.id}/prompt`)).body;
  expect(resumedPrompt.resumeSession).toBe("sess_1");
  expect(resumedPrompt.instruction).toContain('Project media referenced with this answer: "logo.png" (image, mediaId med_logo).');
});

it("claims non-conflicting highlighted spot edits beside a whole-video run, and holds conflicting ones", async () => {
  const send = async (instruction: string, body: Record<string, unknown> = {}) =>
    (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, { kind: "edit", agent: "claude", instruction, ...body })).body.task;
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const claim = async () => {
    for (;;) {
      const { task } = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {})).body;
      if (task?.kind !== "learning_check") return task?.id ?? null;
    }
  };
  const ts = new Date().toISOString();

  // Whole-video graphics cleanup starts first.
  const graphics = await send("Simplify all graphics waiting for review");
  expect(await claim()).toBe(graphics.id);

  // A highlighted spot cut at 1:59–2:00 is claimed right away in parallel, and a second far-away spot at 5:00–5:02 too.
  const spot1 = await send("1:59 – 2:00 cut this", { kind: "note", context: { time: 119, end: 120 } });
  const spotOverlap = await send("1:58 – 2:02 tighten this", { kind: "note", context: { time: 118, end: 122 } });
  const spotFar = await send("5:00 – 5:02 cut this", { kind: "note", context: { time: 300, end: 302 } });
  expect(await claim()).toBe(spot1.id);
  // Overlapping spot waits behind spot1, while the distant spot starts immediately.
  expect((await readQueue()).wait(spotOverlap.id)).toMatchObject({ kind: "run", task: { id: spot1.id } });
  expect(await claim()).toBe(spotFar.id);
  expect(await claim()).toBeNull();

  // Finish the spot edits, then attach an overlapping change to the running graphics pass: a new spot there now waits.
  await api("POST", `/tasks/${spot1.id}/complete`, { state: "done" });
  expect(await claim()).toBe(spotOverlap.id);
  await api("POST", `/tasks/${spotOverlap.id}/complete`, { state: "done" });
  await api("POST", `/tasks/${spotFar.id}/complete`, { state: "done" });

  app.ctx.repos.changes.put({
    id: "chg_gfx_overlap", projectId: project.id, fromVersion: "v1", toVersion: "v2",
    description: "Simplified graphic", author: { type: "agent", name: "Claude" }, noteIds: [],
    timelineEdits: [{ label: "P = NP graphic", range: { start: 116, end: 122 } }],
    ranges: [{ start: 116, end: 122 }], state: "approved", renders: [], createdAt: ts, updatedAt: ts,
  } as never);
  const runningGfx = app.ctx.repos.tasks.get(graphics.id)!;
  saveTask(app.ctx, { ...runningGfx, changeIds: ["chg_gfx_overlap"] });

  const spotNowConflicting = await send("1:59 – 2:00 cut this", { kind: "note", context: { time: 119, end: 120 } });
  expect((await readQueue()).wait(spotNowConflicting.id)).toMatchObject({ kind: "run", task: { id: graphics.id } });
  expect(await claim()).toBeNull();

  // Once graphics finishes, a broad dialogue-cut pass also blocks spot edits.
  await api("POST", `/tasks/${graphics.id}/complete`, { state: "done" });
  expect(await claim()).toBe(spotNowConflicting.id);
  await api("POST", `/tasks/${spotNowConflicting.id}/complete`, { state: "done" });

  const dialoguePass = await send("Cut out all repeats and silences");
  expect(await claim()).toBe(dialoguePass.id);
  const spotDuringDialogue = await send("3:10 – 3:12 cut this", { kind: "note", context: { time: 190, end: 192 } });
  expect((await readQueue()).wait(spotDuringDialogue.id)).toMatchObject({ kind: "run", task: { id: dialoguePass.id } });
  expect(await claim()).toBeNull();
});

it("freezes the static systemPrompt in task_prompt_snapshots across resumes even when settings change mid-run", async () => {
  const task = await claimed("claude", "Tighten the intro");
  const initial = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  // Ask a question with a session id, then mutate a global setting that would normally change systemPrompt.
  await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Keep the laugh?", sessionId: "sess_frozen" });
  expect((await api("PATCH", "/settings", { talkingToYou: "Use super short sentences." })).status).toBe(200);
  await api("POST", `/tasks/${task.id}/answer`, { text: "Yes, keep it" });

  const resumed = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt`)).body;
  expect(resumed.resumeSession).toBe("sess_frozen");
  expect(resumed.extendedCacheTtl).toBe(true);
  // Resumed prompt must stay byte-identical to initial snapshot so provider caches don't bust.
  expect(resumed.systemPrompt).toBe(initial.systemPrompt);
  expect(resumed.systemPrompt).not.toContain("Use super short sentences.");

  // A fresh fallback (?fresh=1) rebuilds with current settings instead of the stale snapshot.
  const fresh = (await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt?fresh=1`)).body;
  expect(fresh.resumeSession).toBeUndefined();
  expect(fresh.systemPrompt).toContain("Use super short sentences.");
  app.ctx.repos.settings.update({ talkingToYou: "" });
});

it("keeps a clean short session warm for a matching follow-up and skips reuse on bust conditions", async () => {
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Warm session fixture" });
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const start = async (instruction: string, extra?: Record<string, unknown>) => {
    const { body } = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent: "claude", model: "opus", instruction, ...extra });
    const claimedRes = await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id });
    return claimedRes.body.task;
  };

  // Turn 1: prompt snapshot saved + session id recorded via init event + low peak context (< 120k) -> completes warm.
  const t1 = await start("Tighten the intro");
  const p1 = (await api<TaskPrompt>("GET", `/tasks/${t1.id}/prompt?workDir=%2Ftmp%2Fw1`)).body;
  expect(p1.resumeSession).toBeUndefined();
  expect(p1.extendedCacheTtl).toBeUndefined();
  await api("POST", `/tasks/${t1.id}/events`, { startedAt: t1.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_w1" } });
  appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(t1.id)!, { type: "log", text: "", data: { kind: "usage_steps", steps: 2, peakContext: 35_000, misses: [], missedTokens: 0 } });
  const done1 = (await api<{ task: Task }>("POST", `/tasks/${t1.id}/complete`, { state: "done", summary: "Tightened." })).body.task;
  expect(done1.sessionWarmUntil).toBeDefined();
  expect(done1.sessionWorkspaceId).toBe(t1.id);

  // Turn 2 (immediate follow-up on same project/model/prompt): reuses warm session and workspace with delta instruction.
  const t2 = await start("Now tighten the outro too");
  const p2 = (await api<TaskPrompt>("GET", `/tasks/${t2.id}/prompt?workDir=%2Ftmp%2Fw2`)).body;
  expect(p2.resumeSession).toBe("sess_w1");
  expect(p2.sessionWorkspaceId).toBe(t1.id);
  expect(p2.systemPrompt).toBe(p1.systemPrompt);
  expect(p2.extendedCacheTtl).toBe(true);
  expect(p2.instruction).toContain("Now tighten the outro too");
  expect(p2.instruction).not.toContain("Your task artifact directory is:");
  expect(p2.instruction).not.toContain("# Earlier in this chat");

  // Asking with ?fresh=1 falls back to a fresh session and clears sessionWorkspaceId.
  const p2Fresh = (await api<TaskPrompt>("GET", `/tasks/${t2.id}/prompt?fresh=1`)).body;
  expect(p2Fresh.resumeSession).toBeUndefined();
  expect(p2Fresh.sessionWorkspaceId).toBeUndefined();

  // Complete turn 2 with high peak context (>= 120k): must NOT stay warm.
  await api("POST", `/tasks/${t2.id}/events`, { startedAt: t2.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_w2" } });
  appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(t2.id)!, { type: "log", text: "", data: { kind: "usage_steps", steps: 4, peakContext: 125_000, misses: [], missedTokens: 0 } });
  const done2 = (await api<{ task: Task }>("POST", `/tasks/${t2.id}/complete`, { state: "done", summary: "Done." })).body.task;
  expect(done2.sessionWarmUntil).toBeUndefined();

  const t3 = await start("One more trim");
  const p3 = (await api<TaskPrompt>("GET", `/tasks/${t3.id}/prompt`)).body;
  expect(p3.resumeSession).toBeUndefined();

  // Complete turn 3 warm, then mutate talkingToYou (changes systemPrompt): turn 4 must NOT reuse the stale warm session.
  await api("POST", `/tasks/${t3.id}/events`, { startedAt: t3.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_w3" } });
  const done3 = (await api<{ task: Task }>("POST", `/tasks/${t3.id}/complete`, { state: "done", summary: "Trimmed." })).body.task;
  expect(done3.sessionWarmUntil).toBeDefined();
  expect((await api("PATCH", "/settings", { talkingToYou: "Be playful." })).status).toBe(200);
  const t4 = await start("Check the audio");
  const p4 = (await api<TaskPrompt>("GET", `/tasks/${t4.id}/prompt`)).body;
  expect(p4.resumeSession).toBeUndefined();
  expect(p4.systemPrompt).toContain("Be playful.");
  app.ctx.repos.settings.update({ talkingToYou: "" });
});

it("sets extendedCacheTtl selectively for first-cut runs and omits it on short plain edits", async () => {
  const plain = await claimed("claude", "Add a lower third");
  expect((await api<TaskPrompt>("GET", `/tasks/${plain.id}/prompt`)).body.extendedCacheTtl).toBeUndefined();
  const firstCut = await claimed("claude", "/first-cut-dialogue", { dialogueOperation: "first-cut" });
  expect((await api<TaskPrompt>("GET", `/tasks/${firstCut.id}/prompt`)).body.extendedCacheTtl).toBe(true);
});

it("blocks concurrent or out-of-order reuse of a warm session and chains cleanly after completion", async () => {
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Warm concurrency fixture" });
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const enqueue = async (instruction: string) =>
    (await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent: "claude", model: "opus", instruction })).body.task;
  const claimTask = async (taskId: string) =>
    (await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId })).body.task;

  const t1 = await enqueue("Tighten the intro");
  const c1 = await claimTask(t1.id);
  // Simulate an earlier-created task sitting in the queue while t1 and t2 execute ahead of it.
  const t0Raw = await enqueue("Queued earlier task");
  const t0 = saveTask(app.ctx, { ...t0Raw, createdAt: "2020-01-01T00:00:00.000Z" });
  const p1 = (await api<TaskPrompt>("GET", `/tasks/${c1.id}/prompt?workDir=%2Ftmp%2Fc1`)).body;
  await api("POST", `/tasks/${c1.id}/events`, { startedAt: c1.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_c1" } });
  const done1 = (await api<{ task: Task }>("POST", `/tasks/${c1.id}/complete`, { state: "done", summary: "Done 1." })).body.task;
  expect(done1.sessionWarmUntil).toBeDefined();

  // Turn 2 claims t1's warm session; a concurrent sibling t3 must NOT also grab t1's warm session.
  const t2 = await enqueue("Tighten the middle");
  const t3 = await enqueue("Adjust the audio");
  const c2 = saveTask(app.ctx, { ...app.ctx.repos.tasks.get(t2.id)!, state: "running", hostId: host.id, startedAt: new Date().toISOString() });
  const p2 = (await api<TaskPrompt>("GET", `/tasks/${c2.id}/prompt?workDir=%2Ftmp%2Fc2`)).body;
  expect(p2.resumeSession).toBe("sess_c1");
  expect(p2.sessionWorkspaceId).toBe(c1.id);
  // Simulate a parallel-layer claim on t3 while t2 is still running in t1's warm workspace.
  saveTask(app.ctx, { ...app.ctx.repos.tasks.get(t3.id)!, state: "running", hostId: host.id, startedAt: new Date().toISOString() });
  const p3 = (await api<TaskPrompt>("GET", `/tasks/${t3.id}/prompt?workDir=%2Ftmp%2Fc3`)).body;
  expect(p3.resumeSession).toBeUndefined();
  expect(p3.sessionWorkspaceId).toBeUndefined();
  // Cleanly cancel t3 and fail t2 after mutating t1's session -> earlier-created t0 must NOT skip past t2 to grab t1.
  await api("POST", `/tasks/${t3.id}/complete`, { state: "cancelled", summary: "Cancelled." });
  await api("POST", `/tasks/${c2.id}/complete`, { state: "failed", error: "boom" });
  const c0 = await claimTask(t0.id);
  const p0 = (await api<TaskPrompt>("GET", `/tasks/${c0.id}/prompt?workDir=%2Ftmp%2Fc0`)).body;
  expect(p0.resumeSession).toBeUndefined();
  expect(p0.sessionWorkspaceId).toBeUndefined();
  // Completing c0 warm lets a subsequent follow-up chain cleanly onto c0 (and t4 -> t5 chain cleanly across turns).
  await api("POST", `/tasks/${c0.id}/events`, { startedAt: c0.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_c0" } });
  const done0 = (await api<{ task: Task }>("POST", `/tasks/${c0.id}/complete`, { state: "done", summary: "Done 0." })).body.task;
  expect(done0.sessionWarmUntil).toBeDefined();
  const t4 = await claimTask((await enqueue("Follow up 1")).id);
  const p4 = (await api<TaskPrompt>("GET", `/tasks/${t4.id}/prompt?workDir=%2Ftmp%2Fc4`)).body;
  expect(p4.resumeSession).toBe("sess_c0");
  expect(p4.sessionWorkspaceId).toBe(c0.id);
  expect(p4.systemPrompt).toBe(p1.systemPrompt);
  await api("POST", `/tasks/${t4.id}/events`, { startedAt: t4.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_c0" } });
  const done4 = (await api<{ task: Task }>("POST", `/tasks/${t4.id}/complete`, { state: "done", summary: "Done 4." })).body.task;
  expect(done4.sessionWarmUntil).toBeDefined();
  expect(done4.sessionWorkspaceId).toBe(c0.id);
  const t5 = await claimTask((await enqueue("Follow up 2")).id);
  const p5 = (await api<TaskPrompt>("GET", `/tasks/${t5.id}/prompt?workDir=%2Ftmp%2Fc5`)).body;
  expect(p5.resumeSession).toBe("sess_c0");
  expect(p5.sessionWorkspaceId).toBe(c0.id);
});

it("preserves warm sessionWorkspaceId across resumes, avoids leaking it after fresh fallback, and blocks warm reuse after prior-attempt compaction", async () => {
  const { body: { project: own } } = await api<{ project: { id: string } }>("POST", "/projects", { name: "Warm resume fixture" });
  const { body: { host } } = await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "claude", installed: true }] });
  const start = async (instruction: string) => {
    const { body } = await api<{ task: Task }>("POST", `/projects/${own.id}/tasks`, { kind: "edit", agent: "claude", model: "opus", instruction });
    return (await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: body.task.id })).body.task;
  };

  // Turn 1 finishes warm.
  const t1 = await start("Tighten the intro");
  const p1 = (await api<TaskPrompt>("GET", `/tasks/${t1.id}/prompt?workDir=%2Ftmp%2Fr1`)).body;
  await api("POST", `/tasks/${t1.id}/events`, { startedAt: t1.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_r1" } });
  await api("POST", `/tasks/${t1.id}/complete`, { state: "done", summary: "Done." });

  // Turn 2 reuses t1's warm session, then gets interrupted mid-run.
  const t2 = await start("Add captions");
  const p2 = (await api<TaskPrompt>("GET", `/tasks/${t2.id}/prompt?workDir=%2Ftmp%2Fr2`)).body;
  expect(p2.resumeSession).toBe("sess_r1");
  expect(p2.sessionWorkspaceId).toBe(t1.id);
  await api("POST", `/tasks/${t2.id}/events`, { startedAt: t2.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "sess_r1" } });
  await api("POST", `/tasks/${t2.id}/complete`, { state: "failed", interrupted: true, error: "interrupted", sessionId: "sess_r1" });

  // Resuming t2 as t3 carries sessionWorkspaceId = t1.id forward and keeps t3 warm when it finishes cleanly.
  const t3Queued = (await api<{ task: Task }>("POST", `/tasks/${t2.id}/retry`, {})).body.task;
  expect(t3Queued.sessionWorkspaceId).toBe(t1.id);
  const t3 = (await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: t3Queued.id })).body.task;
  const p3 = (await api<TaskPrompt>("GET", `/tasks/${t3.id}/prompt`)).body;
  expect(p3.resumeSession).toBe("sess_r1");
  expect(p3.sessionWorkspaceId).toBe(t1.id);
  expect(p3.systemPrompt).toBe(p1.systemPrompt);
  const done3 = (await api<{ task: Task }>("POST", `/tasks/${t3.id}/complete`, { state: "done", summary: "Finished captions.", sessionId: "sess_r1" })).body.task;
  expect(done3.sessionWarmUntil).toBeDefined();
  expect(done3.sessionWorkspaceId).toBe(t1.id);

  // If a resumed warm follow-up falls back to ?fresh=1 and later asks a question, answering it must NOT inherit the old t1 workspace.
  const t4 = await start("Tighten outro");
  expect((await api<TaskPrompt>("GET", `/tasks/${t4.id}/prompt?workDir=%2Ftmp%2Fr4`)).body.sessionWorkspaceId).toBe(t1.id);
  // Record compaction on attempt 1 (t4) before interruption; resumed attempt 2 (t5) must NOT stay warm on completion.
  appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(t4.id)!, { type: "log", text: "Context compacted", data: { kind: "compaction" } });
  await api("POST", `/tasks/${t4.id}/complete`, { state: "failed", interrupted: true, error: "interrupted", sessionId: "sess_r1" });
  const t5Queued = (await api<{ task: Task }>("POST", `/tasks/${t4.id}/retry`, {})).body.task;
  const t5 = (await api<{ task: Task }>("POST", `/hosts/${host.id}/claim`, { taskId: t5Queued.id })).body.task;
  expect((await api("PATCH", "/settings", { talkingToYou: "Keep replies crisp." })).status).toBe(200);
  const p5Fresh = (await api<TaskPrompt>("GET", `/tasks/${t5.id}/prompt?fresh=1`)).body;
  expect(p5Fresh.resumeSession).toBeUndefined();
  expect(p5Fresh.sessionWorkspaceId).toBeUndefined();
  expect(p5Fresh.systemPrompt).toContain("Keep replies crisp.");
  await api("POST", `/tasks/${t5.id}/question`, { startedAt: t5.startedAt, text: "Cut the final beat?", sessionId: "sess_r5_fresh" });
  await api("POST", `/tasks/${t5.id}/answer`, { text: "Yes" });
  const p5Answered = (await api<TaskPrompt>("GET", `/tasks/${t5.id}/prompt`)).body;
  expect(p5Answered.resumeSession).toBe("sess_r5_fresh");
  expect(p5Answered.sessionWorkspaceId).toBeUndefined();
  expect(p5Answered.systemPrompt).toBe(p5Fresh.systemPrompt);
  const done5 = (await api<{ task: Task }>("POST", `/tasks/${t5.id}/complete`, { state: "done", summary: "Done.", sessionId: "sess_r5_fresh" })).body.task;
  expect(done5.sessionWarmUntil).toBeUndefined();
  app.ctx.repos.settings.update({ talkingToYou: "" });
});

it("holds a re-queued session for its linked computer when online and idle, and falls back when offline, busy, or expired", async () => {
  const { ctx } = app;
  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 10 * 60_000).toISOString();
  const agents = [{ id: "codex" as const, installed: true, loggedIn: true }];
  const owner = localUser(ctx);
  const putHost = (id: string, lastSeenAt = nowIso) =>
    ctx.repos.hosts.put({ id, name: id, userId: owner.id, platform: "darwin", agents, online: lastSeenAt === nowIso, lastSeenAt });
  const local = putHost("local_host");
  const linked = putHost("linked_peer1");

  const claimEdit = (host: typeof local) => claimTask(ctx, host, undefined, ["codex"], undefined, []);
  const makeEdit = (instruction: string) =>
    createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction, createdBy: { type: "human", name: owner.name } });

  // A brand-new edit with no session still gives the local host first refusal.
  const fresh = makeEdit("Start fresh");
  expect(claimEdit(linked)).toBeNull();
  const claimedFresh = claimEdit(local);
  expect(claimedFresh?.id).toBe(fresh.id);
  completeTask(ctx, claimedFresh!, { state: "cancelled" });

  // A task with a live session started on the linked computer (while local is offline) parks on a hand-off and wakes up via settleHandOffs.
  const parent = makeEdit("Edit video");
  putHost(local.id, staleIso);
  const onLinked = claimEdit(linked)!;
  expect(onLinked.id).toBe(parent.id);
  putHost(local.id, nowIso);
  const initialized = appendTaskEvent(ctx, onLinked, { type: "log", text: "init", data: { kind: "init", sessionId: "sess_linked_1" } }).task;
  expect(initialized.sessionHostId).toBe(linked.id);
  const child = createTask(ctx, { projectId: project.id, kind: "hand_off", agent: "codex", context: { checksTaskId: parent.id }, instruction: "Draw title", createdBy: { type: "scarlet", name: "Scarlet" } });
  const parked = completeTask(ctx, initialized, { state: "done", summary: "Waiting on title." });
  expect(parked.sessionHostId).toBe(linked.id);
  completeTask(ctx, child, { state: "done", summary: "Title ready." });
  const queued = ctx.repos.tasks.get(parent.id)!;
  expect(queued.state).toBe("queued");
  expect(queued.sessionHostId).toBe(linked.id);
  expect(queued.sessionHoldUntil).toBeDefined();

  // While the linked computer is online and idle, local waits and linked reclaims despite local being online.
  expect(claimEdit(local)).toBeNull();
  const reclaimed = claimEdit(linked)!;
  expect(reclaimed.id).toBe(parent.id);
  expect(reclaimed.hostId).toBe(linked.id);
  expect(reclaimed.sessionHoldUntil).toBeUndefined();

  // Re-park via a question + answer and test the three fallback paths.
  const asked = appendTaskEvent(ctx, reclaimed, { type: "question", text: "Keep intro?" }).task;
  const answered = appendTaskEvent(ctx, asked, { type: "answer", text: "Yes" }).task;
  expect(answered.sessionHostId).toBe(linked.id);
  expect(answered.sessionHoldUntil).toBeDefined();

  // 1. Offline linked host -> local claims immediately.
  putHost(linked.id, staleIso);
  const afterOffline = claimEdit(local)!;
  expect(afterOffline.id).toBe(parent.id);
  expect(afterOffline.hostId).toBe(local.id);

  // Restore queued state held for linked.
  const holdFuture = new Date(Date.now() + 60_000).toISOString();
  const restoreHeld = (sessionHoldUntil = holdFuture) =>
    saveTask(ctx, { ...afterOffline, state: "queued", hostId: null, session: { agent: "codex", id: "sess_linked_1" }, sessionHostId: linked.id, sessionHoldUntil });

  // 2. Busy linked host (running another non-aside codex task) -> local claims immediately.
  putHost(linked.id, nowIso);
  restoreHeld();
  const otherProject = ctx.repos.projects.insert(createProject("Other"));
  const blocker = createTask(ctx, { projectId: otherProject.id, kind: "edit", agent: "codex", instruction: "Busy", createdBy: { type: "human", name: owner.name } });
  saveTask(ctx, { ...blocker, state: "running", hostId: linked.id });
  const afterBusy = claimEdit(local)!;
  expect(afterBusy.id).toBe(parent.id);
  completeTask(ctx, ctx.repos.tasks.get(blocker.id)!, { state: "done" });

  // 3. Expired hold -> local claims immediately.
  restoreHeld(new Date(Date.now() - 1_000).toISOString());
  const afterExpiry = claimEdit(local)!;
  expect(afterExpiry.id).toBe(parent.id);
});

// 2026-12-24: an update restarted Scarlet mid-edit. Its computer was back 13 s later without its models, so a linked
// computer took the edit and started it over.
it("waits for the computer that was running an edit to come back after a restart", () => {
  const { ctx } = app;
  const owner = localUser(ctx);
  const agents = [{ id: "codex" as const, installed: true, loggedIn: true }];
  const putHost = (id: string, found = agents, lastSeenAt = new Date().toISOString()) =>
    ctx.repos.hosts.put({ id, name: id, userId: owner.id, platform: "darwin", agents: found, online: true, lastSeenAt });
  const claimEdit = (host: ReturnType<typeof putHost>) => claimTask(ctx, host, undefined, ["codex"], undefined, []);
  const local = putHost("local_host");
  const linked = putHost("linked_peer1");
  const edit = createTask(ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction: "Edit video", createdBy: { type: "human", name: owner.name } });
  const running = appendTaskEvent(ctx, claimEdit(local)!, { type: "log", text: "init", data: { kind: "init", sessionId: "sess_1" } }).task;
  expect(running.id).toBe(edit.id);

  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    // Scarlet quits for an update that takes longer than the hold, and opens again.
    interruptTask(ctx, edit.id);
    vi.setSystemTime(Date.now() + 3 * 60_000);
    putHost(linked.id);
    recoverTasks(ctx, true);
    const resumed = ctx.repos.tasks.get(ctx.repos.tasks.get(edit.id)!.retryTaskId!)!;
    expect(resumed).toMatchObject({ state: "queued", session: { id: "sess_1" }, sessionHostId: local.id });

    // Its own computer hasn't reported back, then has, but is still looking for its models.
    expect(claimEdit(linked)).toBeNull();
    vi.setSystemTime(Date.now() + 13_000);
    putHost(local.id, []);
    expect(claimEdit(linked)).toBeNull();
    const back = claimEdit(putHost(local.id))!;
    expect(back).toMatchObject({ id: resumed.id, hostId: local.id, session: { id: "sess_1" } });

    // One that doesn't come back gives the edit up after a minute.
    interruptTask(ctx, back.id);
    vi.setSystemTime(Date.now() + 3 * 60_000);
    recoverTasks(ctx, true);
    expect(claimEdit(putHost(linked.id))).toBeNull();
    vi.setSystemTime(Date.now() + 61_000);
    expect(claimEdit(putHost(linked.id))?.hostId).toBe(linked.id);
  } finally {
    vi.useRealTimers();
  }
});

it("queues one follow-up final check when an edit, timestamped request, or revision with doubleCheck finishes with saved changes", async () => {
  const { ctx } = app;
  const owner = localUser(ctx);
  await api("POST", "/hosts/register", { name: "test", platform: "test", agents: [{ id: "codex", installed: true }] });
  ctx.repos.projects.putMedia(project.id, { id: "cam", name: "Camera", kind: "video", path: "cam.mov", duration: 30 }, "ready");
  const { version: head } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 30 }]), { parent: null });
  ctx.repos.projects.update(project.id, { head });
  const finalChecks = () => ctx.repos.tasks.select(
    "project_id = ? AND kind = 'edit' AND json_extract(json, '$.context.finalReview') = 1",
    [project.id],
    "rowid",
  );

  // Completed with no changes -> skipped.
  const noChange = createTask(ctx, {
    projectId: project.id, kind: "edit", agent: "codex", model: "sample-model",
    instruction: "Check if anything needs cutting", context: { doubleCheck: true },
    createdBy: { type: "human", name: owner.name }, wordsRead: true,
  });
  saveTask(ctx, { ...noChange, state: "running" });
  completeTask(ctx, ctx.repos.tasks.get(noChange.id)!, { state: "done" });
  expect(finalChecks()).toEqual([]);

  // Failed -> skipped.
  const failed = createTask(ctx, {
    projectId: project.id, kind: "edit", agent: "codex", model: "sample-model",
    instruction: "Edit whole video", context: { doubleCheck: true },
    createdBy: { type: "human", name: owner.name }, wordsRead: true,
  });
  saveTask(ctx, { ...failed, state: "running", changeIds: ["chg_1"] });
  completeTask(ctx, ctx.repos.tasks.get(failed.id)!, { state: "failed", error: "stopped" });
  expect(finalChecks()).toEqual([]);

  // Timestamped edit via the notes endpoint -> preserves doubleCheck and queues one scoped check anchored to the requested version even if head advances.
  const noteRes = await api<{ task?: Task }>("POST", `/projects/${project.id}/notes`, {
    time: 12, end: 18, text: "Trim here", version: head, assignTo: "codex:sample-model", doubleCheck: true,
  });
  expect(noteRes.status).toBe(201);
  const spotted = noteRes.body.task!;
  expect(spotted.context.doubleCheck).toBe(true);
  const { version: nextHead } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 24 }]), { parent: head });
  ctx.repos.projects.update(project.id, { head: nextHead });
  saveTask(ctx, { ...spotted, state: "running", changeIds: ["chg_2"] });
  completeTask(ctx, ctx.repos.tasks.get(spotted.id)!, { state: "done" });
  expect(finalChecks()).toHaveLength(1);
  expect(finalChecks()[0]).toMatchObject({
    kind: "edit", state: "queued", agent: "codex", model: "sample-model",
    context: { finalReview: true, message: "Final check", checksTaskId: spotted.id, threadId: spotted.id, version: head, time: 12, end: 18 },
  });
  expect(finalChecks()[0]!.instruction).toContain("Double-check the edit just made");

  // Revision of a staged change via the revise endpoint -> preserves doubleCheck and queues one scoped check even when a resumed attempt only carries an earlier ready save.
  const staged = proposeChange(ctx, owner, project.id, {
    fromVersion: nextHead, description: "Tighten ending", intent: "suggestion", autoApprove: false,
    ops: [{ op: "rippleDelete", start: 20, end: 22 }],
  }).change;
  const revRes = await api<{ task: Task }>("POST", `/changes/${staged.id}/revise`, {
    text: "Keep a little more tail", assignTo: "codex:sample-model", doubleCheck: true,
    position: { time: 20, end: 22, clipIds: [], version: nextHead },
  });
  expect(revRes.status).toBe(200);
  const revision = revRes.body.task;
  expect(revision.context.doubleCheck).toBe(true);
  proposeChange(ctx, owner, project.id, {
    fromVersion: nextHead, description: "Tighten ending v2", intent: "suggestion", autoApprove: false,
    ops: [{ op: "rippleDelete", start: 20.5, end: 22 }], taskId: revision.id,
  });
  const resumed = createTask(ctx, {
    projectId: project.id, kind: "revise", agent: "codex", model: "sample-model",
    instruction: "Resume revision", resumeRootId: revision.id, context: revision.context,
    createdBy: { type: "human", name: owner.name }, wordsRead: true,
  });
  saveTask(ctx, { ...revision, state: "failed", retryTaskId: resumed.id });
  saveTask(ctx, { ...resumed, state: "running" });
  completeTask(ctx, ctx.repos.tasks.get(resumed.id)!, { state: "done" });
  expect(finalChecks()).toHaveLength(2);
  expect(finalChecks()[1]).toMatchObject({
    kind: "edit", state: "queued",
    context: { finalReview: true, message: "Final check", checksTaskId: resumed.id, threadId: revision.context.threadId, changeId: staged.id, time: 20, end: 22, version: nextHead },
  });
  expect(finalChecks()[1]!.instruction).toContain("Double-check the edit just made");

  // Revision of an applied edit -> queues one scoped check preserving changeId and editIndex.
  const editRevision = createTask(ctx, {
    projectId: project.id, kind: "edit", agent: "codex", model: "sample-model",
    instruction: "Make the zoom subtler",
    context: { doubleCheck: true, changeId: "chg_applied", editIndex: 1, time: 6, version: nextHead, threadId: "thr_edit" },
    createdBy: { type: "human", name: owner.name }, wordsRead: true,
  });
  saveTask(ctx, { ...editRevision, state: "running", changeIds: ["chg_applied_v2"] });
  completeTask(ctx, ctx.repos.tasks.get(editRevision.id)!, { state: "done" });
  expect(finalChecks()).toHaveLength(3);
  expect(finalChecks()[2]).toMatchObject({
    context: { finalReview: true, checksTaskId: editRevision.id, threadId: "thr_edit", changeId: "chg_applied", editIndex: 1, time: 6, version: nextHead },
  });

  // Whole-video edit with saved change -> queues exactly one whole-video final check inheriting thread, head version, and model.
  const big = createTask(ctx, {
    projectId: project.id, kind: "edit", agent: "codex", model: "sample-model", effort: "medium",
    instruction: "Edit the whole interview", context: { doubleCheck: true, skillIds: ["sk_1"] },
    createdBy: { type: "human", name: owner.name }, wordsRead: true,
  });
  saveTask(ctx, { ...big, state: "running", changeIds: ["chg_3"] });
  completeTask(ctx, ctx.repos.tasks.get(big.id)!, { state: "done" });
  const queued = finalChecks();
  expect(queued).toHaveLength(4);
  expect(queued[3]).toMatchObject({
    kind: "edit", state: "queued", agent: "codex", model: "sample-model", effort: "medium",
    createdBy: { type: "human", name: owner.name },
    context: { finalReview: true, message: "Final check", checksTaskId: big.id, threadId: big.id, version: nextHead, skillIds: ["sk_1"] },
  });
  expect(queued[3]!.instruction).toContain("current video");

  // Completing a final check itself does not chain another check.
  saveTask(ctx, { ...queued[3]!, state: "running", changeIds: ["chg_4"] });
  completeTask(ctx, ctx.repos.tasks.get(queued[3]!.id)!, { state: "done" });
  expect(finalChecks()).toHaveLength(4);
});

it("batches open side-check lookups with an indexed state filter while preserving cancellation rules and order", () => {
  const { ctx } = app;
  const scarlet = { type: "scarlet", name: "Scarlet" } as const;
  const editor = { type: "human", name: "Editor" } as const;
  const base = Date.parse("2026-06-01T00:00:00.000Z");
  const put = (id: string, kind: Task["kind"], state: Task["state"], offsetSec: number, checksTaskId?: string) => ctx.repos.tasks.put({
    id,
    projectId: project.id,
    kind,
    agent: kind === "edit" || kind === "hand_off" ? "codex" : "gemini",
    model: "sample-model",
    state,
    instruction: id,
    context: { branch: "main", ...(checksTaskId ? { checksTaskId } : {}) },
    createdAt: new Date(base + offsetSec * 1000).toISOString(),
    ...(state === "running" || state === "claimed" ? { startedAt: new Date(base + offsetSec * 1000).toISOString() } : {}),
    createdBy: kind === "edit" ? editor : scarlet,
    hostId: null,
    changeIds: [],
    question: null,
    summary: null,
  });

  const recordCheckQueries = (fn: () => void) => {
    const sqls: string[] = [];
    const orig = ctx.db.prepare.bind(ctx.db);
    const spy = vi.spyOn(ctx.db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("checksTaskId")) sqls.push(sql);
      return orig(sql);
    });
    const updated: string[] = [];
    const queued: string[] = [];
    const pub = vi.spyOn(ctx.bus, "publish").mockImplementation((event: WsEvent) => {
      if (event.type === "task.updated" && event.task.state === "cancelled") updated.push(event.task.id);
    });
    const tq = vi.spyOn(ctx.bus, "taskQueued").mockImplementation((ev: { taskId: string }) => {
      queued.push(ev.taskId);
    });
    try { fn(); } finally { spy.mockRestore(); pub.mockRestore(); tq.mockRestore(); }
    return { sqls, updated, queued };
  };

  // (a) & (c): dropWaitingLooks uses 1 query on tasks_project_state (project_id=? AND state=?) and spares running area_check.
  const finished = put("tsk_done", "edit", "done", 0);
  // Seed timestamps in reverse kind order to prove per-kind grouping overrides created_at across kinds.
  put("tsk_drop_layer_late", "layer_check", "queued", 2, finished.id);
  put("tsk_drop_layer_early", "layer_check", "queued", 1, finished.id);
  put("tsk_drop_handoff", "hand_off", "running", 3, finished.id);
  put("tsk_drop_img", "image_generate", "waiting_for_user", 4, finished.id);
  put("tsk_drop_watch", "watch_review_check", "claimed", 5, finished.id);
  put("tsk_drop_listen", "listen_check", "running", 6, finished.id);
  put("tsk_drop_area_run", "area_check", "running", 7, finished.id);
  put("tsk_drop_area_q", "area_check", "queued", 8, finished.id);
  put("tsk_drop_learn", "learning_check", "queued", 9, finished.id);
  put("tsk_drop_instr", "instruction_check", "queued", 10, finished.id);
  put("tsk_drop_layout", "layout_check", "queued", 11, finished.id);
  put("tsk_drop_already_done", "listen_check", "done", 12, finished.id);

  const keepRun = recordCheckQueries(() => dropWaitingLooks(ctx, finished, { keepHandOffs: true }));
  expect(keepRun.sqls).toHaveLength(1);
  expect(keepRun.sqls[0]).toContain("state IN ('queued', 'claimed', 'running', 'waiting_for_user')");
  const keepPlan = (ctx.db.prepare(`EXPLAIN QUERY PLAN ${keepRun.sqls[0]}`).all() as { detail: string }[]).map(r => r.detail);
  expect(keepPlan).toContain("SEARCH tasks USING INDEX tasks_project_state (project_id=? AND state=?)");
  expect(keepRun.updated).toEqual([
    "tsk_drop_area_q",
    "tsk_drop_listen",
    "tsk_drop_watch",
    "tsk_drop_img",
    "tsk_drop_layer_early",
    "tsk_drop_layer_late",
  ]);
  expect(keepRun.queued).toEqual(keepRun.updated);
  expect(ctx.repos.tasks.get("tsk_drop_area_run")?.state).toBe("running");
  expect(ctx.repos.tasks.get("tsk_drop_handoff")?.state).toBe("running");
  expect(ctx.repos.tasks.get("tsk_drop_learn")?.state).toBe("queued");
  expect(ctx.repos.tasks.get("tsk_drop_instr")?.state).toBe("queued");
  expect(ctx.repos.tasks.get("tsk_drop_layout")?.state).toBe("queued");
  expect(ctx.repos.tasks.get("tsk_drop_already_done")?.state).toBe("done");

  // Default dropWaitingLooks cancels hand_off between image_generate and layer_check in 1 query for parent (+1 when recursing into hand_off).
  put("tsk_drop_img_2", "image_generate", "queued", 14, finished.id);
  put("tsk_drop_layer_2", "layer_check", "queued", 13, finished.id);
  const dropRun = recordCheckQueries(() => dropWaitingLooks(ctx, finished));
  expect(dropRun.sqls).toHaveLength(2);
  expect(dropRun.updated).toEqual(["tsk_drop_img_2", "tsk_drop_handoff", "tsk_drop_layer_2"]);
  expect(ctx.repos.tasks.get("tsk_drop_area_run")?.state).toBe("running");

  // (b): cancelTask preserves exact per-kind order (and created_at ASC within each kind) and handles nested hand_off in 1 query per parent.
  const withdrawn = put("tsk_w", "edit", "running", 20);
  put("tsk_w_layer", "layer_check", "queued", 21, withdrawn.id);
  const handOff = put("tsk_w_handoff", "hand_off", "running", 22, withdrawn.id);
  put("tsk_w_ho_area", "area_check", "queued", 23, handOff.id);
  put("tsk_w_img", "image_generate", "queued", 24, withdrawn.id);
  put("tsk_w_watch", "watch_review_check", "queued", 25, withdrawn.id);
  put("tsk_w_listen_2", "listen_check", "running", 27, withdrawn.id);
  put("tsk_w_listen_1", "listen_check", "queued", 26, withdrawn.id);
  put("tsk_w_area_run", "area_check", "running", 29, withdrawn.id);
  put("tsk_w_area_q", "area_check", "queued", 28, withdrawn.id);
  put("tsk_w_learn", "learning_check", "running", 30, withdrawn.id);

  const cancelWithdrawn = recordCheckQueries(() => cancelTask(ctx, withdrawn, { withdrawn: true }));
  expect(cancelWithdrawn.sqls).toHaveLength(2);
  for (const sql of cancelWithdrawn.sqls) {
    const plan = (ctx.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(r => r.detail);
    expect(plan).toContain("SEARCH tasks USING INDEX tasks_project_state (project_id=? AND state=?)");
  }
  expect(cancelWithdrawn.updated).toEqual([
    "tsk_w",
    "tsk_w_learn",
    "tsk_w_area_q",
    "tsk_w_area_run",
    "tsk_w_listen_1",
    "tsk_w_listen_2",
    "tsk_w_watch",
    "tsk_w_img",
    "tsk_w_handoff",
    "tsk_w_ho_area",
    "tsk_w_layer",
  ]);
  expect(cancelWithdrawn.queued).toEqual([
    "tsk_w_learn",
    "tsk_w_area_q",
    "tsk_w_area_run",
    "tsk_w_listen_1",
    "tsk_w_listen_2",
    "tsk_w_watch",
    "tsk_w_img",
    "tsk_w_ho_area",
    "tsk_w_handoff",
    "tsk_w_layer",
    "tsk_w",
  ]);

  // (d): learning_check is cancelled only when withdrawn or pre-cancel state is queued.
  for (const state of ["claimed", "running", "waiting_for_user"] as const) {
    const stopped = put(`tsk_${state}_stop`, "edit", state, 40);
    put(`tsk_${state}_learn`, "learning_check", "queued", 41, stopped.id);
    put(`tsk_${state}_area`, "area_check", "running", 42, stopped.id);
    const res = recordCheckQueries(() => cancelTask(ctx, stopped));
    expect(res.sqls).toHaveLength(1);
    expect(ctx.repos.tasks.get(`tsk_${state}_learn`)?.state).toBe("queued");
    expect(ctx.repos.tasks.get(`tsk_${state}_area`)?.state).toBe("cancelled");
  }

  const stoppedQueued = put("tsk_q_stop", "edit", "queued", 50);
  put("tsk_q_stop_learn", "learning_check", "running", 51, stoppedQueued.id);
  put("tsk_q_stop_area", "area_check", "queued", 52, stoppedQueued.id);
  const stopQueued = recordCheckQueries(() => cancelTask(ctx, stoppedQueued));
  expect(stopQueued.sqls).toHaveLength(1);
  expect(stopQueued.updated).toEqual(["tsk_q_stop", "tsk_q_stop_learn", "tsk_q_stop_area"]);
  expect(ctx.repos.tasks.get("tsk_q_stop_learn")?.state).toBe("cancelled");

  // Guard against corrupt self-referential checksTaskId on a hand_off.
  const selfRef = put("tsk_self_ho", "hand_off", "running", 60, "tsk_self_ho");
  const selfRun = recordCheckQueries(() => dropWaitingLooks(ctx, selfRef));
  expect(selfRun.sqls).toHaveLength(1);
  expect(selfRun.updated).toEqual([]);
  expect(ctx.repos.tasks.get("tsk_self_ho")?.state).toBe("running");
});
