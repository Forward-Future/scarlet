import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTEMPT_HEADER,
  LIBRARY_PROJECT_ID,
  TASK_HEADER,
  type AgentHost,
  type LearnSession,
  type Skill,
  type StyleGuideRecord,
  type Task,
  type TaskPrompt,
  type UsageResponse,
  type WsEvent,
} from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { createTask } from "./tasks.js";

let directory: string;
let workspace: ScarletApp;
let token: string;
let host: AgentHost;

async function api<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const res = await workspace.app.request(`/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: (res.status === 204 ? undefined : await res.json()) as T };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-library-tasks-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), env: {} });
  token = accessToken(workspace.ctx);
  // Deliberately create zero local projects.
  host = (await api<{ host: AgentHost }>("POST", "/hosts/register", {
    name: "Local",
    platform: "darwin",
    agents: [
      { id: "claude", installed: true, loggedIn: true },
      { id: "gemini", installed: true, loggedIn: true },
    ],
  })).json.host;
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

describe("library tasks without any local project", () => {
  it("runs a skill chat end to end: queue, claim, prompt, unread guides, under-way, Q&A, save, and usage", async () => {
    const notifications: WsEvent[] = [];
    workspace.ctx.bus.on("ws", e => { if (e.type === "notification") notifications.push(e); });
    const { skill } = (await api<{ skill: Skill }>("POST", "/skills", {
      name: "talking-head",
      description: "Talking head rules",
      content: "---\nname: talking-head\ndescription: Talking head rules\n---\n\nCut dead air.\n",
    })).json;

    const created = await api<{ task: Task }>("POST", `/skills/${skill.id}/edit`, {
      prompt: "Keep framing steady mid-sentence.",
      agent: "claude",
    });
    expect(created.status).toBe(201);
    const task = created.json.task;
    expect(task.projectId).toBe(LIBRARY_PROJECT_ID);

    // The synthetic library id is not exposed as a real project.
    expect((await api("POST", `/projects/${LIBRARY_PROJECT_ID}/tasks`, { agent: "claude", instruction: "x" })).status).toBe(404);
    expect((await api("GET", `/projects/${LIBRARY_PROJECT_ID}/tasks`)).status).toBe(404);

    // Claimed without naming taskId, so the queue scan itself allows library tasks.
    const claimed = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {
      agents: ["claude"],
      checkAgents: ["claude"],
    })).json.task;
    expect(claimed?.id).toBe(task.id);

    // Counted by /under-way while running.
    expect((await api<{ edits: number }>("GET", "/under-way")).json.edits).toBe(1);

    // Prompt, project-scoped task lookup, and unread-guides work without a project row.
    expect((await api<{ task: Task }>("GET", `/projects/${LIBRARY_PROJECT_ID}/tasks/${claimed!.id}?events=none`)).status).toBe(200);
    const promptRes = await api<TaskPrompt>("GET", `/tasks/${claimed!.id}/prompt`);
    expect(promptRes.status).toBe(200);
    expect(promptRes.json.instruction).toContain("talking-head");
    expect((await api<{ guides: unknown[] }>("GET", `/tasks/${claimed!.id}/unread-guides`)).status).toBe(200);

    // Question notification omits broken project link; answer activity records null projectId.
    expect((await api<{ waiting: boolean }>("POST", `/tasks/${claimed!.id}/question`, {
      startedAt: claimed!.startedAt,
      text: "Allow an exception when your posture shifts?",
    })).json.waiting).toBe(true);
    expect(notifications.at(-1)).toEqual({
      type: "notification",
      title: expect.stringContaining("Allow an exception"),
      body: "Allow an exception when your posture shifts?",
      projectId: undefined,
      link: undefined,
    });
    expect((await api("POST", `/tasks/${claimed!.id}/answer`, { text: "Yes, allow that." })).status).toBe(200);

    const resumed = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {
      agents: ["claude"],
      checkAgents: ["claude"],
    })).json.task;
    expect(resumed?.id).toBe(claimed!.id);
    const resumedAttempt = { [TASK_HEADER]: resumed!.id, [ATTEMPT_HEADER]: resumed!.startedAt! };
    expect((await api<TaskPrompt>("GET", `/tasks/${resumed!.id}/prompt`)).status).toBe(200);

    // Save revision, report usage, and finish.
    expect((await api("POST", `/projects/${LIBRARY_PROJECT_ID}/tasks/${resumed!.id}/skill-edit`, {
      skillId: skill.id,
      hostId: host.id,
      description: "Talking head rules",
      instructions: "Cut dead air.\n\nKeep framing steady mid-sentence unless posture shifts.",
    }, resumedAttempt)).status).toBe(200);
    expect((await api("POST", `/tasks/${resumed!.id}/usage`, {
      startedAt: resumed!.startedAt,
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    })).status).toBe(200);
    expect((await api("POST", `/tasks/${resumed!.id}/complete`, {
      state: "done",
      summary: "Added the mid-sentence framing rule.",
    })).status).toBe(200);

    expect((await api<{ edits: number }>("GET", "/under-way")).json.edits).toBe(0);
    const report = (await api<UsageResponse>("GET", "/usage?by=project&report=1")).json;
    expect(report.projects).toContainEqual({ id: LIBRARY_PROJECT_ID, name: "Library", trashed: false });
    const badActivity = workspace.ctx.db.prepare("SELECT count(*) AS n FROM activity WHERE project_id = ?").get(LIBRARY_PROJECT_ID) as { n: number };
    expect(badActivity.n).toBe(0);
  });

  it("runs a style guide chat end to end with no local projects", async () => {
    const { styleGuide } = (await api<{ styleGuide: StyleGuideRecord }>("POST", "/style-guides", { name: "clean-look" })).json;
    const created = await api<{ task: Task }>("POST", `/style-guides/${styleGuide.id}/edit`, {
      prompt: "Warm cream captions.",
      agent: "claude",
    });
    expect(created.status).toBe(201);
    const claimed = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, { agents: ["claude"] })).json.task;
    expect(claimed?.id).toBe(created.json.task.id);
    expect((await api<TaskPrompt>("GET", `/tasks/${claimed!.id}/prompt`)).status).toBe(200);
    expect((await api("POST", `/projects/${LIBRARY_PROJECT_ID}/tasks/${claimed!.id}/style-guide-edit`, {
      styleGuideId: styleGuide.id,
      hostId: host.id,
      description: "Warm cream captions.",
    }, { [TASK_HEADER]: claimed!.id, [ATTEMPT_HEADER]: claimed!.startedAt! })).status).toBe(200);
    expect((await api("POST", `/tasks/${claimed!.id}/complete`, { state: "done", summary: "Updated." })).status).toBe(200);
  });

  it("runs a Learn chat and its video watch/listen helper with no local projects, without claiming stray checks", async () => {
    const { learnSession } = (await api<{ learnSession: LearnSession }>("POST", "/learn", { name: "ref-study" })).json;
    const created = await api<{ task: Task }>("POST", `/learn/${learnSession.id}/run`, {
      prompt: "Draft a crisp pacing style.",
      agent: "claude",
    });
    expect(created.status).toBe(201);
    const claimed = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, { agents: ["claude"] })).json.task;
    expect(claimed?.id).toBe(created.json.task.id);
    expect((await api<TaskPrompt>("GET", `/tasks/${claimed!.id}/prompt`)).status).toBe(200);

    // A Learn watch helper spawned under the library scope can be claimed and prompted while its Learn task runs.
    const helper = createTask(workspace.ctx, {
      projectId: LIBRARY_PROJECT_ID,
      kind: "listen_check",
      agent: "gemini",
      instruction: "Watch ref.mp4",
      context: {
        checksTaskId: claimed!.id,
        watchCheck: { learnSessionId: learnSession.id, learnVideoId: "lv_1", from: 0, to: 5, question: "How fast are cuts?" },
      },
      createdBy: { type: "human", name: "Editor" },
    });
    // A stray non-Learn listen_check in the library scope without an active learn_from_video asker is never claimed.
    const stray = createTask(workspace.ctx, {
      projectId: LIBRARY_PROJECT_ID,
      kind: "listen_check",
      agent: "gemini",
      instruction: "Stray",
      context: { listenCheck: { mediaId: "med_1", from: 0, to: 2, question: "?" } },
      createdBy: { type: "human", name: "Editor" },
    });
    const claimedHelper = (await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {
      agents: ["gemini"],
      checkAgents: ["gemini"],
    })).json.task;
    expect(claimedHelper?.id).toBe(helper.id);
    expect((await api<TaskPrompt>("GET", `/tasks/${claimedHelper!.id}/prompt`)).status).toBe(200);
    expect((await api<{ task: Task | null }>("POST", `/hosts/${host.id}/claim`, {
      agents: ["gemini"],
      checkAgents: ["gemini"],
    })).json.task).toBeNull();
    expect(workspace.ctx.repos.tasks.get(stray.id)?.state).toBe("queued");
  });
});
