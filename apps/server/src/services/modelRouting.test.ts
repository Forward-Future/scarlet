import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { AgentHost } from "@scarlet/shared";
import { createApp } from "../app.js";
import { createTask } from "./tasks.js";
import { claimTask } from "./taskQueue.js";

it("leaves a tuned task for the online host that offers both its options", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-routing-"));
  const { ctx } = createApp({ dataDir, env: {}, log: () => {} });
  try {
    const host: AgentHost = {
      id: "host", name: "Test", userId: "user", platform: "test", online: true,
      agents: [{ id: "codex", installed: true, models: ["sample"], modelOptions: {
        sample: { efforts: [{ id: "ultra" }], speeds: [] },
      } }],
    };
    // Separate projects: within one project the untuned request would wait its turn behind the tuned one.
    const input = (name: string) => ({ projectId: ctx.repos.projects.insert(createProject(name)).id, kind: "edit", agent: "codex", model: "sample",
      instruction: "Edit", createdBy: { type: "scarlet", name: "Scarlet" } }) as const;
    const tuned = createTask(ctx, { ...input("Tuned"), effort: "ultra", serviceTier: "priority" });
    ctx.repos.hosts.put({ ...host, id: "faster", name: "Faster", lastSeenAt: new Date().toISOString(),
      agents: [{ ...host.agents[0]!, modelOptions: { sample: { efforts: [{ id: "ultra" }], speeds: [{ id: "priority" }] } } }] });
    const untuned = createTask(ctx, input("Untuned"));
    expect(() => claimTask(ctx, host, tuned.id)).toThrow();
    expect(claimTask(ctx, host)?.id).toBe(untuned.id);
    host.agents[0]!.modelOptions!.sample!.speeds.push({ id: "priority" });
    expect(claimTask(ctx, host)).toMatchObject({ id: tuned.id, effort: "ultra", serviceTier: "priority" });
  } finally {
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("runs a tuned task as it was sent on a host that couldn't read its model list, unless another online host offers its options", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "scarlet-routing-"));
  const { ctx } = createApp({ dataDir, env: {}, log: () => {} });
  try {
    // How the desktop app registers when the assistant's list couldn't be read as Scarlet started.
    const host: AgentHost = { id: "host", name: "Test", userId: "user", platform: "test", online: true, agents: [{ id: "codex", installed: true, loggedIn: true }] };
    const input = (name: string) => ({ projectId: ctx.repos.projects.insert(createProject(name)).id, kind: "edit", agent: "codex", model: "sample", effort: "high",
      instruction: "Edit", createdBy: { type: "scarlet", name: "Scarlet" } }) as const;
    const alone = createTask(ctx, input("Alone"));
    expect(claimTask(ctx, host)).toMatchObject({ id: alone.id, effort: "high" });
    // A list that was read and lacks the model is another matter: this host can't run it.
    const elsewhere = createTask(ctx, input("Elsewhere"));
    expect(claimTask(ctx, { ...host, agents: [{ ...host.agents[0]!, models: ["another"], modelOptions: {} }] })).toBeNull();
    ctx.repos.hosts.put({ ...host, id: "listed", name: "Listed", lastSeenAt: new Date().toISOString(),
      agents: [{ ...host.agents[0]!, models: ["sample"], modelOptions: { sample: { efforts: [{ id: "high" }], speeds: [] } } }] });
    expect(claimTask(ctx, host)).toBeNull();
    expect(ctx.repos.tasks.get(elsewhere.id)?.state).toBe("queued");
  } finally {
    await ctx.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
