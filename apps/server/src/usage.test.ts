import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { ScarletApiError, ScarletClient, type WsEvent } from "@scarlet/shared";
import { accessToken } from "./auth.js";
import { createApp, type ScarletApp } from "./app.js";
import { removeTrashed } from "./services/trash.js";

let dir: string, workspace: ScarletApp, api: ScarletClient;
const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-usage-"));
  workspace = createApp({ dataDir: dir, env: {}, log: () => {} });
  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(workspace.app.request(input, init));
  api = new ScarletClient({ baseUrl: "https://fixture.test", token: accessToken(workspace.ctx), fetch });
});

afterAll(async () => {
  await workspace?.ctx.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** A claim of the task starting at `at`, as a host's claim starts one. Tokens are reported for a claim. */
function claimAt(taskId: string, at = new Date().toISOString()): string {
  workspace.ctx.repos.tasks.put({ ...workspace.ctx.repos.tasks.get(taskId)!, startedAt: at });
  return at;
}

it("records each run and totals an edit with its follow-ups, by agent and across projects", async () => {
  const project = (await api.createProject({ name: "Usage" })).project.id;
  const other = (await api.createProject({ name: "Other" })).project.id;
  const { task: edit } = await api.createTask(project, { instruction: "First cut", kind: "edit", agent: "claude", model: "opus" });
  const { task: followUp } = await api.createTask(project, { instruction: "Tighten it", kind: "edit", agent: "codex", context: { threadId: edit.id } });
  const { task: elsewhere } = await api.createTask(other, { instruction: "Captions", kind: "edit", agent: "gemini" });

  // The first run paused for a question; the resumed run is a second report for the same task.
  await api.recordTaskUsage(edit.id, { inputTokens: 10, outputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 50, startedAt: claimAt(edit.id, "2026-11-05T10:00:00.000Z") });
  await api.recordTaskUsage(edit.id, { inputTokens: 5, outputTokens: 20, startedAt: claimAt(edit.id, "2026-11-05T10:05:00.000Z") });
  // A lost response is retried with the same claim and replaces the first report.
  await api.recordTaskUsage(edit.id, { inputTokens: 5, outputTokens: 30, startedAt: "2026-11-05T10:05:00.000Z" });
  await api.recordTaskUsage(followUp.id, { model: "gpt-5.5-codex", inputTokens: 200, outputTokens: 40, cacheReadTokens: 800, reasoningTokens: 15, startedAt: claimAt(followUp.id) });
  await api.recordTaskUsage(elsewhere.id, { inputTokens: 7, outputTokens: 3, startedAt: claimAt(elsewhere.id) });

  const byThread = await api.projectUsage(project);
  expect(byThread.by).toBe("thread");
  expect(byThread.total).toMatchObject({
    runs: 3, inputTokens: 215, outputTokens: 170, cacheReadTokens: 1800, cacheWriteTokens: 50, reasoningTokens: 15,
    totalTokens: 2235,
  });
  expect(byThread.total).not.toHaveProperty("costUsd");
  expect(byThread.groups).toEqual([expect.objectContaining({ key: edit.id, runs: 3, totalTokens: 2235 })]);

  const byAgent = await api.projectUsage(project, "agent");
  expect(Object.fromEntries(byAgent.groups.map(g => [g.key, g.totalTokens]))).toEqual({ claude: 1195, codex: 1040 });
  const byModel = await api.projectUsage(project, "model");
  expect(byModel.groups.map(g => g.key).sort()).toEqual(["gpt-5.5-codex", "opus"]);

  const all = await api.usage();
  expect(Object.fromEntries(all.groups.map(g => [g.key, g.totalTokens]))).toEqual({ [project]: 2235, [other]: 10 });
  expect((await api.usage("day")).groups).toEqual([expect.objectContaining({ key: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), runs: 4 })]);

  await api.createProject({ name: "No usage" });
  const report = await api.usage("project", { report: true });
  expect(all).not.toHaveProperty("projects");
  expect(report).toMatchObject(all);
  expect(report.entries).toBeUndefined();
  expect(report.projects?.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { id: other, name: "Other", trashed: false }, { id: project, name: "Usage", trashed: false },
  ]);
  for (const by of ["agent", "model", "day"] as const) {
    expect(report.breakdowns?.[by]).toEqual((await api.usage(by)).groups);
  }
  const combined = await api.usage("project", { includeRuns: true, report: true });
  expect(combined.entries).toEqual((await api.usage("project", { includeRuns: true })).entries);
  expect(combined.breakdowns).toBeUndefined();
  expect(combined.projects).toHaveLength(2);
});

it("prices each run at its model's API rates and tells open windows the new totals", async () => {
  const project = (await api.createProject({ name: "Live" })).project.id;
  const { task } = await api.createTask(project, { instruction: "x", kind: "edit", agent: "codex" });
  const seen: WsEvent[] = [];
  const listen = (event: WsEvent) => void seen.push(event);
  workspace.ctx.bus.on("ws", listen);
  try {
    await api.recordTaskUsage(task.id, { model: "gpt-5.4", inputTokens: 10, outputTokens: 5, reasoningTokens: 2,
      startedAt: claimAt(task.id, "2026-11-05T10:00:00.000Z") });
    await api.recordTaskUsage(task.id, { model: "gpt-6.1-sol", inputTokens: 1, cacheReadTokens: 100, cacheWriteTokens: 20,
      startedAt: claimAt(task.id, "2026-11-05T10:05:00.000Z") });
    await api.recordTaskUsage(task.id, { inputTokens: 1, cacheReadTokens: 200, cacheWriteTokens: 20,
      startedAt: "2026-11-05T10:05:00.000Z" });
    expect((await api.projectUsage(project, "task")).groups).toEqual([
      expect.objectContaining({ key: task.id, totalTokens: 236, models: ["gpt-5.4", "gpt-6.1-sol"], estimatedApiCostUsd: expect.closeTo(0.000172, 12) }),
    ]);
    await api.recordTaskUsage(task.id, { model: "unpriced-model", outputTokens: 1, startedAt: claimAt(task.id, "2026-11-05T10:06:00.000Z") });
  } finally {
    workspace.ctx.bus.off("ws", listen);
  }
  const updates = seen.filter(e => e.type === "task.usage");
  expect(updates.map(e => [e.projectId, e.taskId, e.usage.runs, e.usage.totalTokens, e.usage.models, e.usage.estimatedApiCostUsd])).toEqual([
    [project, task.id, 1, 15, ["gpt-5.4"], expect.closeTo(0.0001, 12)],
    [project, task.id, 2, 136, ["gpt-5.4", "gpt-6.1-sol"], expect.closeTo(0.000162, 12)],
    [project, task.id, 2, 236, ["gpt-5.4", "gpt-6.1-sol"], expect.closeTo(0.000172, 12)],
    [project, task.id, 3, 237, ["gpt-5.4", "gpt-6.1-sol", "unpriced-model"], null],
  ]);
  expect((await api.projectUsage(project, "task")).groups).toEqual([
    expect.objectContaining({ key: task.id, totalTokens: 237, estimatedApiCostUsd: null, unpricedModels: ["unpriced-model"] }),
  ]);
});

// The chat shows the request alone, so what a hand-off used is in the request's count, as it is in the thread's.
it("counts the tokens of work handed to another model on the request that handed it over", async () => {
  const project = (await api.createProject({ name: "Handed" })).project.id;
  const { task } = await api.createTask(project, { instruction: "Add a title", kind: "edit", agent: "claude" });
  const handOff = workspace.ctx.repos.tasks.put({ ...workspace.ctx.repos.tasks.get(task.id)!, id: "task_handed_off", kind: "hand_off", agent: "gemini",
    context: { checksTaskId: task.id, threadId: task.context.threadId ?? task.id, handOff: { typeId: "motion-graphics", name: "Motion graphics", brief: "A title" } } });
  const seen: WsEvent[] = [];
  const listen = (event: WsEvent) => void seen.push(event);
  workspace.ctx.bus.on("ws", listen);
  try {
    await api.recordTaskUsage(task.id, { inputTokens: 100, startedAt: claimAt(task.id, "2026-11-24T10:00:00.000Z") });
    await api.recordTaskUsage(handOff.id, { inputTokens: 40, startedAt: claimAt(handOff.id, "2026-11-24T10:01:00.000Z") });
  } finally {
    workspace.ctx.bus.off("ws", listen);
  }
  expect((await api.projectUsage(project, "task")).groups).toEqual([expect.objectContaining({ key: task.id, totalTokens: 140, runs: 2 })]);
  expect((await api.projectUsage(project, "thread")).total.totalTokens).toBe(140);
  const told = seen.filter(e => e.type === "task.usage").map(e => [e.taskId, e.usage.totalTokens]);
  expect(told).toEqual([[task.id, 100], [handOff.id, 40], [task.id, 140]]);
});

it("tags per-task usage for background and helper tasks while leaving edit requests and unknown tasks plain", async () => {
  const project = (await api.createProject({ name: "Categories" })).project.id;
  const { task: edit } = await api.createTask(project, { instruction: "Trim intro", kind: "edit", agent: "claude", model: "sample-model" });
  const base = workspace.ctx.repos.tasks.get(edit.id)!;
  const hearing = workspace.ctx.repos.tasks.put({ ...base, id: "task_cat_hear", kind: "listen_check", context: { checksTaskId: edit.id } });
  const vision = workspace.ctx.repos.tasks.put({ ...base, id: "task_cat_watch", kind: "listen_check", context: { checksTaskId: edit.id, watchCheck: { from: 0, to: 4, question: "Check shot" } } });
  const review = workspace.ctx.repos.tasks.put({ ...base, id: "task_cat_review", kind: "watch_review_check", context: { checksTaskId: edit.id } });
  const learning = workspace.ctx.repos.tasks.put({ ...base, id: "task_cat_learn", kind: "learning_check", context: { checksTaskId: edit.id } });
  const seen: WsEvent[] = [];
  const listen = (event: WsEvent) => void seen.push(event);
  workspace.ctx.bus.on("ws", listen);
  try {
    for (const [t, n] of [[edit, 10], [hearing, 20], [vision, 30], [review, 40], [learning, 50]] as const) {
      await api.recordTaskUsage(t.id, { inputTokens: n, startedAt: claimAt(t.id) });
    }
  } finally {
    workspace.ctx.bus.off("ws", listen);
  }
  const byKey = Object.fromEntries((await api.projectUsage(project, "task")).groups.map(g => [g.key, g]));
  expect(byKey[edit.id]).not.toHaveProperty("category");
  expect(byKey[hearing.id]?.category).toBe("hearing");
  expect(byKey[vision.id]?.category).toBe("vision");
  expect(byKey[review.id]?.category).toBe("final_review");
  expect(byKey[learning.id]?.category).toBe("learning_check");
  const live = Object.fromEntries(seen.filter(e => e.type === "task.usage").map(e => [e.taskId, e.usage.category]));
  expect(live).toEqual({
    [edit.id]: undefined,
    [hearing.id]: "hearing",
    [vision.id]: "vision",
    [review.id]: "final_review",
    [learning.id]: "learning_check",
  });
  workspace.ctx.db.prepare("DELETE FROM tasks WHERE id = ?").run(learning.id);
  const afterDelete = Object.fromEntries((await api.projectUsage(project, "task")).groups.map(g => [g.key, g]));
  expect(afterDelete[learning.id]).not.toHaveProperty("category");
});

it("prices a run at the speed its edit was asked at, and names a speed it has no price for", async () => {
  const project = (await api.createProject({ name: "Speeds" })).project.id;
  const fast = (await api.createTask(project, { instruction: "x", kind: "edit", agent: "codex", model: "gpt-6.2-sol", serviceTier: "priority" })).task;
  const ultra = (await api.createTask(project, { instruction: "x", kind: "edit", agent: "codex", model: "gpt-6.2-sol", serviceTier: "warp" })).task;
  for (const task of [fast, ultra]) await api.recordTaskUsage(task.id, { model: "gpt-6.2-sol", inputTokens: 1_000_000, outputTokens: 1_000_000, startedAt: claimAt(task.id) });
  const groups = Object.fromEntries((await api.projectUsage(project, "task")).groups.map(g => [g.key, g]));
  expect(groups[fast.id]).toMatchObject({ estimatedApiCostUsd: expect.closeTo(24, 9) });
  expect(groups[fast.id]?.unpricedModels).toBeUndefined();
  expect(groups[ultra.id]).toMatchObject({ estimatedApiCostUsd: null, unpricedModels: ["gpt-6.2-sol at warp speed"] });
});

it("rejects bad counts, unknown tasks and unknown groupings, and is empty for a new project", async () => {
  const project = (await api.createProject({ name: "Empty" })).project.id;
  expect((await api.projectUsage(project)).total).toMatchObject({ ...zero, runs: 0, totalTokens: 0, firstAt: null });
  const { task } = await api.createTask(project, { instruction: "x", kind: "edit", agent: "claude" });
  await expect(api.recordTaskUsage(task.id, { inputTokens: -1 })).rejects.toBeInstanceOf(ScarletApiError);
  await expect(api.recordTaskUsage(task.id, { inputTokens: 1.5 })).rejects.toBeInstanceOf(ScarletApiError);
  await expect(api.recordTaskUsage("task_missing", { inputTokens: 1 })).rejects.toMatchObject({ status: 404 });
  await expect(api.usage("week" as never)).rejects.toMatchObject({ status: 400 });
});

it("keeps a claim's largest total, so a late snapshot can't undo the final one, and takes tokens only for a claim of the task", async () => {
  const project = (await api.createProject({ name: "Late" })).project.id;
  const { task } = await api.createTask(project, { instruction: "x", kind: "edit", agent: "codex" });
  const first = claimAt(task.id, "2026-11-05T10:00:00.000Z");
  // The final total, then a live snapshot of the same claim that was still on its way.
  await api.recordTaskUsage(task.id, { inputTokens: 50, outputTokens: 20, cacheReadTokens: 4000, startedAt: first });
  await api.recordTaskUsage(task.id, { inputTokens: 30, outputTokens: 5, cacheReadTokens: 1000, startedAt: first });
  expect((await api.projectUsage(project)).total).toMatchObject({ runs: 1, totalTokens: 4070 });
  // The next claim's tokens are its own; the earlier claim can still finish reporting once it's over.
  const second = claimAt(task.id, "2026-11-05T10:05:00.000Z");
  await api.recordTaskUsage(task.id, { inputTokens: 1, startedAt: second });
  await api.recordTaskUsage(task.id, { inputTokens: 60, outputTokens: 20, cacheReadTokens: 4000, startedAt: first });
  expect((await api.projectUsage(project)).total).toMatchObject({ runs: 2, totalTokens: 4081 });
  // A report must say which claim it is: without one, each snapshot was counted as a run of its own.
  await expect(api.recordTaskUsage(task.id, { inputTokens: 9 })).rejects.toMatchObject({ status: 400 });
  await expect(api.recordTaskUsage(task.id, { inputTokens: 9, startedAt: "2026-11-05T09:00:00.000Z" })).rejects.toMatchObject({ status: 409 });
  expect((await api.projectUsage(project)).total).toMatchObject({ runs: 2, totalTokens: 4081 });
});

it("waits for the drive only for the tokens of a run that is over, since a working one saves more behind each report", async () => {
  const { ctx } = workspace, { usage, tasks } = ctx.repos, record = usage.record.bind(usage), waits: boolean[] = [];
  // 1 is a save that leaves the drive to catch up, 2 one that waits for it.
  const saving = vi.spyOn(usage, "record").mockImplementation((...report) => {
    waits.push(ctx.db.pragma("synchronous", { simple: true }) === 2);
    record(...report);
  });
  try {
    const project = (await api.createProject({ name: "Live" })).project.id;
    const { task } = await api.createTask(project, { instruction: "x", kind: "edit", agent: "claude" });
    const startedAt = claimAt(task.id);
    for (const [state, inputTokens] of [["claimed", 1], ["running", 2], ["waiting_for_user", 3], ["done", 4], ["cancelled", 5]] as const) {
      tasks.put({ ...tasks.get(task.id)!, state });
      await api.recordTaskUsage(task.id, { inputTokens, startedAt });
      expect(usage.taskTotals(task.id).inputTokens).toBe(inputTokens);
    }
    expect(waits).toEqual([false, false, true, true, true]);
    expect(ctx.db.pragma("synchronous", { simple: true })).toBe(2);
  } finally { saving.mockRestore(); }
});

it("still records a cancelled run, and removes usage with its project from the trash", async () => {
  const project = (await api.createProject({ name: "Trashed" })).project.id;
  const { task } = await api.createTask(project, { instruction: "x", kind: "edit", agent: "claude" });
  const startedAt = claimAt(task.id);
  await api.cancelTask(task.id);
  await api.recordTaskUsage(task.id, { inputTokens: 4, outputTokens: 2, startedAt });
  expect((await api.projectUsage(project)).total.runs).toBe(1);

  await api.deleteProject(project);
  expect((await api.usage("project", { report: true })).projects).toContainEqual({ id: project, name: "Trashed", trashed: true });
  const trashed = workspace.ctx.repos.projects.listDeleted().filter(p => p.id === project);
  removeTrashed(workspace.ctx, trashed);
  expect(workspace.ctx.db.prepare("SELECT count(*) AS n FROM task_usage WHERE project_id = ?").get(project)).toEqual({ n: 0 });
});
