import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, type MediaAsset } from "@scarlet/timeline";
import { taskCapabilities } from "@scarlet/shared";
import { createApp } from "../app.js";
import { accessToken } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { watchFor } from "./listening.js";
import * as machine from "./machine.js";
import { handOff, unavailableHandOffTypes } from "./taskModels.js";
import * as color from "./sourceColor.js";
import { hostTaskPrompt, taskPrompt } from "./taskPrompts.js";
import { createTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";

let dir: string;
let app: ReturnType<typeof createApp>["app"];
let ctx: Ctx;
let projectId: string;
let token: string;

const media: MediaAsset = {
  id: "med_cam",
  name: "Interview.mp4",
  path: "cam.mp4",
  kind: "video",
  duration: 30,
  fps: 30,
  width: 1920,
  height: 1080,
  hasAudio: true,
};

function registerHost(agents: Array<{ id: "claude" | "codex" | "gemini"; installed: boolean; loggedIn?: boolean; model?: string; models?: string[]; modelLabels?: Record<string, string> }>) {
  const host = {
    id: "hst_studio",
    userId: "usr_local",
    name: "Mac Studio",
    platform: "darwin",
    agents,
    lastSeenAt: now(),
    online: true,
  };
  ctx.repos.hosts.put(host);
  ctx.bus.publish({ type: "host.updated", host });
  return host;
}

async function postTask(body: Record<string, unknown>) {
  return app.request(`/api/projects/${projectId}/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-model-val-"));
  const created = createApp({ dataDir: dir });
  app = created.app;
  ctx = created.ctx;
  token = accessToken(ctx);
  const project = ctx.repos.projects.insert(createProject("Remote Edit"));
  projectId = project.id;
  ctx.repos.projects.putMedia(projectId, media, "ready");
  storeVersion(ctx, projectId, emptyTimeline(projectId), { parent: null, message: "Init" });
});

afterEach(async () => {
  await ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("selected model validation and non-silent failures", () => {
  it("keeps measurements and image tools on OpenCode without building a sheet its opening message cannot carry", async ({ onTestFinished }) => {
    const cut = emptyTimeline(projectId);
    cut.tracks[0]!.clips = [makeMediaClip(media.id, 0, 30, 0)];
    const { version } = storeVersion(ctx, projectId, cut, { parent: null });
    ctx.repos.projects.initializeHead(projectId, null, version);
    const read = vi.spyOn(color, "readSourceColor").mockResolvedValue({ frames: [{
      time: 12, width: 96, height: 54, jpeg: "/9j/", mean: .5, p01: .1, p10: .2, p50: .5, p90: .8, p99: .9,
      meanRGB: [.5, .5, .5], saturation: 0, nearBlackPct: 0, nearWhitePct: 0, whitePct: 0, shadowContrast: null,
    }] });
    const pack = vi.spyOn(color, "packSourcePictures").mockResolvedValue({ columns: 1, timestamps: [12], jpeg: "/9j/" });
    onTestFinished(() => { read.mockRestore(); pack.mockRestore(); });
    const task = { ...createTask(ctx, { projectId, kind: "edit", agent: "opencode", instruction: "Improve the footage.",
      context: { layers: ["look"] }, createdBy: { type: "human", name: "Editor" } }), inputModalities: ["text", "image"] };
    expect(taskCapabilities(task).images).toBe(true);
    const prompt = await hostTaskPrompt(ctx, task);
    expect(pack).not.toHaveBeenCalled();
    expect(prompt.promptJpeg).toBeUndefined();
    expect(prompt.instruction).not.toContain("Opening picture sheet");
    expect(prompt.instruction).toContain('[12,"med_cam",12,');
    expect((await hostTaskPrompt(ctx, { ...task, agent: "openrouter" })).promptJpeg).toBe("/9j/");
    expect(pack).toHaveBeenCalledOnce();
  });

  it("blocks task creation with 409 when the selected main model is signed out on the online host", async () => {
    registerHost([
      { id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] },
      { id: "gemini", installed: true, loggedIn: false, models: [] },
    ]);

    const res = await postTask({ kind: "edit", agent: "gemini", model: "gemini-4-neon", instruction: "Trim intro" });
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error.code).toBe("selected_model_unavailable");
    expect(json.error.message).toContain("Gemini is signed out");
  });

  it("blocks task creation with 409 when an explicitly selected Vision model is signed out, unless allowUnavailableHelpers is set", async () => {
    registerHost([
      { id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] },
      { id: "gemini", installed: true, loggedIn: false, models: [] },
    ]);
    ctx.repos.settings.update({ watching: "gemini:gemini-4-neon" });

    const blocked = await postTask({ kind: "edit", agent: "claude", model: "claude-opus-4-6", instruction: "Watch and tighten" });
    expect(blocked.status).toBe(409);
    const body = await blocked.json();
    expect(body.error.code).toBe("selected_model_unavailable");
    expect(body.error.message).toContain("Gemini is signed out");
    expect(body.error.message).toContain("Vision");

    // Explicit opt-out allows sending without Vision.
    const allowed = await postTask({
      kind: "edit",
      agent: "claude",
      model: "claude-opus-4-6",
      instruction: "Trim the pause",
      context: { allowUnavailableHelpers: true },
    });
    expect(allowed.status).toBe(201);
  });

  it("cancels a queued watch check immediately and records a visible warning event when Gemini signs out mid-wait", async ({ onTestFinished }) => {
    const memory = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    onTestFinished(() => { memory.mockRestore(); });
    registerHost([
      { id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] },
      { id: "gemini", installed: true, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"] },
    ]);
    ctx.repos.settings.update({ watching: "gemini:gemini-4-neon" });
    const asker = createTask(ctx, {
      projectId,
      kind: "edit",
      agent: "claude",
      model: "claude-opus-4-6",
      instruction: "Watch the demo",
      createdBy: { type: "human", name: "Editor" },
    });

    const waiting = watchFor(ctx, asker.id, { mediaId: media.id, from: 0, to: 10, question: "What happens?" }, 5_000);
    await new Promise((r) => setTimeout(r, 40));

    // Gemini signs out while the watch check is still queued.
    registerHost([
      { id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] },
      { id: "gemini", installed: true, loggedIn: false, models: [] },
    ]);

    const result = await waiting;
    expect(result.state).toBe("unavailable");
    if (result.state === "unavailable") {
      expect(result.reason).toContain("Gemini is signed out");
    }
    const checks = ctx.repos.tasks.select("project_id = ? AND kind = 'listen_check'", [projectId]);
    expect(checks[0]?.state).toBe("cancelled");

    const events = ctx.repos.taskEvents.list(asker.id, "conversation");
    expect(events.some((e) => e.type === "log" && e.data?.warning === "model_unavailable" && e.text.includes("Gemini is signed out"))).toBe(true);
  });

  it("surfaces unavailable selected editing task models in the prompt and records a warning on hand_off", async () => {
    registerHost([
      { id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] },
      { id: "gemini", installed: true, loggedIn: false, models: [] },
    ]);
    ctx.repos.settings.update({
      taskModels: [{ id: "motion-graphics", name: "Motion graphics", description: "Titles", model: "gemini:gemini-4-neon" }],
    });
    const asker = createTask(ctx, {
      projectId,
      kind: "edit",
      agent: "claude",
      model: "claude-opus-4-6",
      instruction: "Add a lower third",
      createdBy: { type: "human", name: "Editor" },
    });

    const unavailable = unavailableHandOffTypes(ctx, asker);
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]?.name).toBe("Motion graphics");

    const prompt = taskPrompt(ctx, asker);
    expect(prompt.instruction).toContain("Selected task models currently unavailable");
    expect(prompt.instruction).toContain("Motion graphics");

    const handOffRes = await handOff(ctx, asker.id, { type: "Motion graphics", brief: "Add title" }, 0);
    expect(handOffRes.state).toBe("unavailable");
    if (handOffRes.state === "unavailable") {
      expect(handOffRes.reason).toContain("isn't signed in");
      expect(handOffRes.reason).not.toContain("Do it yourself,");
    }
    const events = ctx.repos.taskEvents.list(asker.id, "conversation");
    expect(events.some((e) => e.type === "log" && e.data?.warning === "model_unavailable")).toBe(true);
  });

  it("allows queuing for another provider when only a partial single-agent host is online, but blocks after a full provider scan", async () => {
    registerHost([{ id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] }]);
    const partialRes = await postTask({ kind: "edit", agent: "codex", instruction: "Edit with Codex" });
    expect(partialRes.status).toBe(201);

    // Once a host publishes all primary providers, an unconfigured extra provider is rejected cleanly.
    registerHost([
      { id: "claude", installed: true, loggedIn: true, model: "claude-opus-4-6", models: ["claude-opus-4-6"] },
      { id: "codex", installed: true, loggedIn: true, model: "gpt-5.4", models: ["gpt-5.4"] },
      { id: "gemini", installed: true, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"] },
    ]);
    const extraRes = await postTask({ kind: "edit", agent: "ollama", model: "qwen3:8b", instruction: "Run locally" });
    expect(extraRes.status).toBe(409);
  });
});
