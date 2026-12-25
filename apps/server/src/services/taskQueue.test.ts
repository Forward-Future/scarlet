import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { AgentHost, ModelOptions } from "@scarlet/shared";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import * as machine from "./machine.js";
import { claimTask } from "./taskQueue.js";
import { createTask, saveTask } from "./tasks.js";

let dataDir: string;
let ctx: Ctx;
const by = { type: "human", name: "Editor" } as const;

function modelOptions(efforts: string[], speeds = ["standard"]): ModelOptions {
  return {
    efforts: efforts.map(id => ({ id })),
    speeds: speeds.map(id => ({ id })),
    defaultEffort: "medium",
    defaultSpeed: "standard",
  };
}

function putHost(id: string, efforts = ["low", "medium", "high"], speeds = ["standard"], seenAgoMs = 0): AgentHost {
  return ctx.repos.hosts.put({
    id,
    name: id,
    userId: "user_1",
    platform: "darwin",
    online: true,
    lastSeenAt: new Date(Date.now() - seenAgoMs).toISOString(),
    agents: [{
      id: "claude",
      installed: true,
      loggedIn: true,
      model: "sample-model",
      models: ["sample-model"],
      modelOptions: { "sample-model": modelOptions(efforts, speeds) },
    }],
  });
}

beforeEach(async () => {
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-task-queue-"));
  ({ ctx } = createApp({ dataDir, skillsSeedDir: join(dataDir, "empty-seed"), env: {}, log: () => {} }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

it("skips host table reads across queued tasks when unheld, local, and tuning matches", () => {
  const local = putHost("host_local");
  const project = ctx.repos.projects.insert(createProject("Queue"));
  const active = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", model: "sample-model", instruction: "Active", context: {}, createdBy: by });
  saveTask(ctx, { ...active, state: "running", hostId: local.id });
  for (let i = 0; i < 6; i++) {
    createTask(ctx, {
      projectId: project.id, kind: "edit", agent: "claude", model: "sample-model",
      effort: "medium", serviceTier: "standard", instruction: `Queued ${i}`, context: {}, createdBy: by,
    });
  }
  const selectSpy = vi.spyOn(ctx.repos.hosts, "select");
  expect(claimTask(ctx, local)).toBeNull();
  expect(selectSpy).toHaveBeenCalledTimes(0);

  // A standalone queued task on another project is also claimed with zero host table reads.
  const other = ctx.repos.projects.insert(createProject("Ready"));
  const ready = createTask(ctx, {
    projectId: other.id, kind: "edit", agent: "claude", model: "sample-model",
    effort: "medium", serviceTier: "standard", instruction: "Ready", context: {}, createdBy: by,
  });
  expect(claimTask(ctx, local)?.id).toBe(ready.id);
  expect(selectSpy).toHaveBeenCalledTimes(0);
});

it("reads the host table at most once per claim when tasks are held, linked, or mismatch tuning", () => {
  const local = putHost("host_local", ["low", "medium", "high"], ["standard"]);
  putHost("host_peer", ["low", "medium", "high", "max"], ["standard", "fast"]);
  const linked = putHost("linked_peer", ["low", "medium", "high"], ["standard"]);
  const future = new Date(Date.now() + 600_000).toISOString();

  // Held by online peer across multiple projects.
  const heldProjects: string[] = [];
  for (let i = 0; i < 4; i++) {
    const project = ctx.repos.projects.insert(createProject(`Held ${i}`));
    heldProjects.push(project.id);
    const task = createTask(ctx, {
      projectId: project.id, kind: "edit", agent: "claude", model: "sample-model",
      effort: "medium", instruction: `Held ${i}`, context: {}, createdBy: by,
    });
    saveTask(ctx, { ...task, session: { agent: "claude", id: `sess-${i}` }, sessionHostId: "host_peer", sessionHoldUntil: future });
  }
  const selectSpy = vi.spyOn(ctx.repos.hosts, "select");
  expect(claimTask(ctx, local)).toBeNull();
  expect(selectSpy).toHaveBeenCalledTimes(1);

  for (const id of heldProjects) ctx.db.prepare("DELETE FROM tasks WHERE project_id = ?").run(id);

  // Tuning mismatch across multiple projects (local lacks max/fast; online peer offers it).
  const tunedTasks = Array.from({ length: 4 }, (_, i) => {
    const project = ctx.repos.projects.insert(createProject(`Tuned ${i}`));
    return createTask(ctx, {
      projectId: project.id, kind: "edit", agent: "claude", model: "sample-model",
      effort: "max", serviceTier: "fast", instruction: `Tuned ${i}`, context: {}, createdBy: by,
    });
  });
  selectSpy.mockClear();
  expect(claimTask(ctx, local)).toBeNull();
  expect(selectSpy).toHaveBeenCalledTimes(1);

  // Specific taskId claim with tuning mismatch when peer goes offline re-reads once (no cross-call cache) and falls back.
  putHost("host_peer", ["low", "medium", "high", "max"], ["standard", "fast"], 120_000);
  selectSpy.mockClear();
  expect(claimTask(ctx, local, tunedTasks[0]!.id)?.id).toBe(tunedTasks[0]!.id);
  expect(selectSpy).toHaveBeenCalledTimes(1);

  // Linked host defers to online local host across multiple queued tasks with a single read.
  ctx.db.prepare("DELETE FROM tasks").run();
  for (let i = 0; i < 4; i++) {
    const project = ctx.repos.projects.insert(createProject(`Linked ${i}`));
    createTask(ctx, {
      projectId: project.id, kind: "edit", agent: "claude", model: "sample-model",
      effort: "medium", instruction: `Linked ${i}`, context: {}, createdBy: by,
    });
  }
  selectSpy.mockClear();
  expect(claimTask(ctx, linked)).toBeNull();
  expect(selectSpy).toHaveBeenCalledTimes(1);
});
