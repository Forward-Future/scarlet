import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import type { Task } from "@scarlet/shared";
import * as promptModule from "@scarlet/mcp/prompt";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { HttpError } from "../errors.js";
import { createStyleGuide } from "./styleGuides.js";
import { createTask, saveTask } from "./tasks.js";
import { earlierRequests, followUpInstruction, hostTaskPrompt, savePromptSnapshot, taskPrompt } from "./taskPrompts.js";
import { storeVersion } from "./timeline.js";

vi.mock("@scarlet/mcp/prompt", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@scarlet/mcp/prompt")>();
  return { ...actual, buildPromptParts: vi.fn(actual.buildPromptParts) };
});

let dataDir: string;
let app: ScarletApp;
let project: Project;
let headVersion: string;
let evSeq = 0;

const actor = () => {
  const user = localUser(app.ctx);
  return { type: "human" as const, id: user.id, name: user.name };
};

function addEvent(taskId: string, ev: { type: "log" | "question" | "answer"; text: string; data?: Record<string, unknown> }) {
  evSeq++;
  app.ctx.repos.taskEvents.append({
    id: `tp_ev_${evSeq}`,
    taskId,
    at: `2026-12-10T00:${String(Math.floor(evSeq / 60)).padStart(2, "0")}:${String(evSeq % 60).padStart(2, "0")}.000Z`,
    ...ev,
  });
}

function makeTask(overrides: Partial<Task> & { id?: string; instruction: string; kind?: Task["kind"] }): Task {
  const base = createTask(app.ctx, {
    projectId: overrides.projectId ?? project.id,
    kind: overrides.kind ?? "edit",
    agent: overrides.agent ?? "claude",
    model: overrides.model ?? "opus",
    instruction: overrides.instruction,
    context: overrides.context ?? { branch: "main", branchId: project.branchId },
    createdBy: overrides.createdBy ?? actor(),
    resumeRootId: overrides.resumeRootId,
  });
  if (overrides.id && overrides.id !== base.id) {
    app.ctx.repos.tasks.remove(base.id);
  }
  return saveTask(app.ctx, { ...base, ...overrides, id: overrides.id ?? base.id });
}

beforeEach(async () => {
  evSeq = 0;
  vi.clearAllMocks();
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-task-prompts-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Task prompts test"));
  app.ctx.repos.projects.putMedia(project.id, {
    id: "m_cam",
    kind: "video",
    name: "cam.mp4",
    path: "media/cam.mp4",
    duration: 30,
  }, "ready");
  app.ctx.repos.projects.putMedia(project.id, {
    id: "m_logo",
    kind: "image",
    name: "logo.png",
    path: "media/logo.png",
    width: 256,
    height: 256,
  }, "ready");
  const tl = storeVersion(app.ctx, project.id, timelineFromKeepRanges(project.id, "m_cam", [{ start: 0, end: 30 }]), { parent: null });
  headVersion = tl.version;
  project = app.ctx.repos.projects.update(project.id, { head: headVersion });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("resume fast path", () => {
  it("short-circuits with frozen snapshot, skips full project/style/workspace loads, persists inherited workspace, and loads only referenced answer media", async () => {
    const { ctx } = app;
    createStyleGuide(ctx, localUser(ctx), { name: "default-style", description: "Default", instructions: "Clean", isDefault: true });
    const wsOwner = makeTask({ instruction: "Earlier warm owner", state: "done" });
    const root = makeTask({
      instruction: "Tighten intro",
      state: "failed",
      session: { agent: "claude", id: "sess_1" },
      sessionWorkspaceId: wsOwner.id,
    });
    const resumed = makeTask({
      instruction: "Tighten intro",
      state: "running",
      resumeRootId: root.id,
      session: { agent: "claude", id: "sess_1" },
    });
    saveTask(ctx, { ...root, retryTaskId: resumed.id });
    addEvent(resumed.id, { type: "question", text: "Which asset?" });
    addEvent(resumed.id, { type: "answer", text: "Use the logo", data: { mediaIds: ["m_logo"] } });

    const withMediaSpy = vi.spyOn(ctx.repos.projects, "withMedia");
    const listMediaSpy = vi.spyOn(ctx.repos.projects, "listMedia");
    const assetsSpy = vi.spyOn(ctx.repos.projects, "assets");
    const stylesSpy = vi.spyOn(ctx.repos.styleGuides, "select");
    const versionGetSpy = vi.spyOn(ctx.repos.versions, "get");
    const changesSharedSpy = vi.spyOn(ctx.repos.changes, "shared");
    const buildSpy = vi.mocked(promptModule.buildPromptParts);

    // Without snapshot: full path runs and computes the baseline prompt.
    const baseline = await hostTaskPrompt(ctx, resumed, { workDir: "/tmp/w" });
    expect(baseline.resumeSession).toBe("sess_1");
    expect(buildSpy).toHaveBeenCalledTimes(1);
    expect(withMediaSpy).toHaveBeenCalledTimes(1);

    // Reset persisted workspace id and save the frozen snapshot under the inherited workspace key.
    saveTask(ctx, { ...resumed, sessionWorkspaceId: undefined });
    savePromptSnapshot(ctx, wsOwner.id, baseline.systemPrompt);

    withMediaSpy.mockClear();
    listMediaSpy.mockClear();
    assetsSpy.mockClear();
    stylesSpy.mockClear();
    versionGetSpy.mockClear();
    changesSharedSpy.mockClear();
    buildSpy.mockClear();

    const fast = await hostTaskPrompt(ctx, { ...resumed, sessionWorkspaceId: undefined }, { workDir: "/tmp/w" });
    expect(fast).toEqual(baseline);
    expect(fast.instruction).toContain('"logo.png" (image, mediaId m_logo)');
    expect(fast.sessionWorkspaceId).toBe(wsOwner.id);
    expect(ctx.repos.tasks.get(resumed.id)?.sessionWorkspaceId).toBe(wsOwner.id);
    expect(withMediaSpy).not.toHaveBeenCalled();
    expect(listMediaSpy).not.toHaveBeenCalled();
    expect(stylesSpy).not.toHaveBeenCalled();
    expect(versionGetSpy).not.toHaveBeenCalled();
    expect(changesSharedSpy).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();
    expect(assetsSpy).toHaveBeenCalledTimes(1);
    expect([...assetsSpy.mock.calls[0]![1]]).toEqual(["m_logo"]);
  });

  it("treats an empty-string snapshot as a hit and skips assets when answer has no mediaIds", async () => {
    const { ctx } = app;
    const task = makeTask({ instruction: "Edit clip", state: "running", session: { agent: "claude", id: "sess_empty" } });
    addEvent(task.id, { type: "question", text: "Continue?" });
    addEvent(task.id, { type: "answer", text: "Yes" });
    savePromptSnapshot(ctx, task.id, "");

    const assetsSpy = vi.spyOn(ctx.repos.projects, "assets");
    const buildSpy = vi.mocked(promptModule.buildPromptParts);
    const out = await hostTaskPrompt(ctx, task);
    expect(out.systemPrompt).toBe("");
    expect(out.resumeSession).toBe("sess_empty");
    expect(out.extendedCacheTtl).toBe(true);
    expect(assetsSpy).not.toHaveBeenCalled();
    expect(buildSpy).not.toHaveBeenCalled();
  });

  it("falls through cleanly when no snapshot exists, shares resumeRootId reads, and re-reads task.id when resumeRootId is unset", () => {
    const { ctx } = app;
    const root = makeTask({
      instruction: "Original ask",
      state: "failed",
      session: { agent: "claude", id: "sess_miss" },
      sessionWorkspaceId: "ws_miss",
    });
    const retry = makeTask({
      instruction: "Stale retry text",
      state: "running",
      resumeRootId: root.id,
      session: { agent: "claude", id: "sess_miss" },
    });
    const getSpy = vi.spyOn(ctx.repos.tasks, "get");
    const out = taskPrompt(ctx, retry);
    expect(out.resumeSession).toBe("sess_miss");
    expect(out.sessionWorkspaceId).toBe("ws_miss");
    expect(getSpy.mock.calls.filter(([id]) => id === root.id)).toHaveLength(1);

    // Without resumeRootId, carriesOn intentionally re-reads task.id from SQLite.
    // Also verify endedHandOffs: [] preserves the existing truthy endedHandOffsInstruction behavior.
    const solo = makeTask({
      instruction: "From DB",
      state: "running",
      session: { agent: "claude", id: "sess_solo" },
    });
    getSpy.mockClear();
    const soloOut = taskPrompt(ctx, { ...solo, instruction: "Passed in memory", endedHandOffs: [] });
    expect(soloOut.resumeSession).toBe("sess_solo");
    expect(soloOut.instruction).toContain("The work you handed off has ended:");
    expect(getSpy.mock.calls.some(([id]) => id === solo.id)).toBe(true);
  });

  it("preserves 404/409 guards and never persists sessionWorkspaceId before throwing on fast-path resume", () => {
    const { ctx } = app;
    const wsOwner = makeTask({ instruction: "Owner", state: "done" });
    const root = makeTask({
      instruction: "Root",
      state: "failed",
      session: { agent: "claude", id: "sess_err" },
      sessionWorkspaceId: wsOwner.id,
    });
    savePromptSnapshot(ctx, wsOwner.id, "FROZEN");

    const makeResuming = (overrides: Partial<Task> & { kind?: Task["kind"] }) => {
      const t = makeTask({
        instruction: "Resume me",
        state: "running",
        resumeRootId: root.id,
        session: { agent: "claude", id: "sess_err" },
        ...overrides,
      });
      addEvent(t.id, { type: "question", text: "Q?" });
      addEvent(t.id, { type: "answer", text: "A" });
      return t;
    };

    const expectThrowsStatus = (task: Task, status: number, code?: string) => {
      let caught: unknown;
      try {
        taskPrompt(ctx, task);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(status);
      if (code) expect((caught as HttpError).code).toBe(code);
      expect(ctx.repos.tasks.get(task.id)?.sessionWorkspaceId).toBeUndefined();
    };

    expectThrowsStatus(makeResuming({ kind: "skill_edit", context: { skillId: "missing_skill" } }), 404);
    expectThrowsStatus(makeResuming({ kind: "style_guide_edit", context: { styleGuideId: "missing_guide" } }), 404);
    expectThrowsStatus(makeResuming({ kind: "learn_from_video", context: { learnSessionId: "missing_learn" } }), 404);
    expectThrowsStatus(makeResuming({ context: { branch: "deleted-mix" } }), 409, "branch_deleted");
    expectThrowsStatus(makeResuming({ kind: "learning_check", context: { checksTaskId: "missing_owner" } }), 404);
    expect(() => taskPrompt(ctx, makeResuming({ kind: "instruction_check", context: { checksTaskId: "missing_owner" } }))).toThrow("Missing review request");
    expect(() => taskPrompt(ctx, makeResuming({ kind: "watch_review_check", context: { checksTaskId: "missing_owner" } }))).toThrow("Missing review request");

    // Missing head version on non-aside task
    const badHeadTask = makeResuming({});
    ctx.db.prepare("UPDATE projects SET head = ? WHERE id = ?").run("ver_missing", project.id);
    expectThrowsStatus(badHeadTask, 404);
    ctx.db.prepare("UPDATE projects SET head = ? WHERE id = ?").run(headVersion, project.id);

    // Deleted project
    const deletedProjTask = makeResuming({});
    ctx.repos.projects.softDelete(project.id);
    expectThrowsStatus(deletedProjTask, 404);
    ctx.repos.projects.restore(project.id);
  });
});

describe("style guides and notes", () => {
  it("still checks unknownGraphics when evidenceOnly is true and avoids duplicate style guide loads otherwise", () => {
    const { ctx } = app;
    const owner = makeTask({ instruction: "Add graphics", state: "running" });
    const evidenceHandOff = makeTask({
      kind: "hand_off",
      instruction: "Render gfx_missing_card on the intro",
      state: "running",
      context: {
        branch: "main",
        branchId: project.branchId,
        checksTaskId: owner.id,
        evidenceOnly: true,
        handOff: { typeId: "graphics", name: "Graphics", brief: "Render gfx_missing_card" },
      },
    });
    const evidencePrompt = taskPrompt(ctx, evidenceHandOff);
    expect(evidencePrompt.instruction).toContain("gfx_missing_card");

    // Non-evidence hand-off with default + mentioned alt style queries style_guides.select once (for resolvePromptStyleGuides)
    // and reads only the default guide's id/name via SQL without calling listStyleGuides again.
    createStyleGuide(ctx, localUser(ctx), { name: "brand-default", description: "Default", instructions: "Default", isDefault: true });
    createStyleGuide(ctx, localUser(ctx), { name: "brand-alt", description: "Alt", instructions: "Alt", isDefault: false });
    const ownerAlt = makeTask({ instruction: "Use @brand-alt", state: "running" });
    const normalHandOff = makeTask({
      kind: "hand_off",
      instruction: "Render gfx_unknown_badge",
      state: "running",
      context: {
        branch: "main",
        branchId: project.branchId,
        checksTaskId: ownerAlt.id,
        handOff: { typeId: "graphics", name: "Graphics", brief: "Render gfx_unknown_badge" },
      },
    });
    const selectSpy = vi.spyOn(ctx.repos.styleGuides, "select");
    const countSpy = vi.spyOn(ctx.repos.notes, "count");
    const normalPrompt = taskPrompt(ctx, normalHandOff);
    expect(selectSpy).toHaveBeenCalledTimes(1);
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(normalPrompt.systemPrompt).toContain("brand-default");
    expect(normalPrompt.systemPrompt).toContain("brand-alt");
  });
});

describe("warm session deferral", () => {
  it("runs buildPromptParts once on warm miss (no candidate) and once on warm hit, and falls back to full asked on prompt mismatch", () => {
    const { ctx } = app;
    const hostId = "host_1";
    const threadRoot = makeTask({
      instruction: "First turn",
      state: "done",
      summary: "Done first turn",
      createdAt: "2026-12-10T01:00:00.000Z",
      finishedAt: "2026-12-10T01:01:00.000Z",
    });
    const prev = makeTask({
      instruction: "Second turn",
      state: "done",
      summary: "Done second turn",
      hostId,
      session: { agent: "claude", id: "sess_warm" },
      sessionWarmUntil: "2020-01-01T00:00:00.000Z",
      context: { branch: "main", branchId: project.branchId, threadId: threadRoot.id, asked: "Second turn" },
      createdAt: "2026-12-10T02:00:00.000Z",
      finishedAt: "2026-12-10T02:01:00.000Z",
    });
    saveTask(ctx, { ...prev, sessionWorkspaceId: prev.id });
    const next = makeTask({
      instruction: "This continues an earlier request in the same thread.\n\nNow: Third turn",
      state: "running",
      hostId,
      context: { branch: "main", branchId: project.branchId, threadId: threadRoot.id, asked: "Third turn" },
      createdAt: "2026-12-10T03:00:00.000Z",
    });

    const buildSpy = vi.mocked(promptModule.buildPromptParts);
    // 1. No warm candidate (expired TTL): buildPromptParts runs exactly once.
    const cold = taskPrompt(ctx, next, { workDir: "/tmp/w" });
    expect(cold.resumeSession).toBeUndefined();
    expect(cold.instruction).toContain("First turn");
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // 2. Warm candidate with matching snapshot: buildPromptParts runs exactly once and skips full thread recap.
    savePromptSnapshot(ctx, prev.id, cold.systemPrompt);
    saveTask(ctx, { ...prev, sessionWorkspaceId: prev.id, sessionWarmUntil: "2099-01-01T00:00:00.000Z" });
    buildSpy.mockClear();
    const hit = taskPrompt(ctx, { ...next, sessionWorkspaceId: undefined }, { workDir: "/tmp/w" });
    expect(hit.resumeSession).toBe("sess_warm");
    expect(hit.systemPrompt).toBe(cold.systemPrompt);
    expect(hit.instruction).toContain("## Instruction\nThird turn");
    expect(hit.instruction).not.toContain("This continues an earlier request in the same thread.");
    expect(hit.instruction).not.toContain("Second turn");
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // 3. Warm candidate with mismatched snapshot: falls back to full asked (identical to cold).
    saveTask(ctx, { ...next, sessionWorkspaceId: undefined });
    savePromptSnapshot(ctx, prev.id, cold.systemPrompt + "\nSTALE");
    buildSpy.mockClear();
    const mismatch = taskPrompt(ctx, { ...next, sessionWorkspaceId: undefined }, { workDir: "/tmp/w" });
    expect(mismatch).toEqual(cold);
    expect(mismatch.instruction).toContain("This continues an earlier request in the same thread.");
    expect(mismatch.instruction).toContain("Second turn");
    expect(buildSpy).toHaveBeenCalledTimes(2);
  });
});

describe("earlierRequests and followUpInstruction batching", () => {
  it("keeps Q&A paired per attempt, preserves attempt order regardless of task id, and skips conversations when ran in kept session", () => {
    const { ctx } = app;
    // First attempt has lexicographically larger id than second attempt.
    const a1 = makeTask({
      id: "tsk_z_first",
      instruction: "Older task",
      state: "failed",
      createdAt: "2026-12-10T01:00:00.000Z",
      finishedAt: "2026-12-10T01:01:00.000Z",
    });
    const a2 = makeTask({
      id: "tsk_a_second",
      instruction: "Older task",
      state: "done",
      resumeRootId: a1.id,
      session: { agent: "claude", id: "sess_kept" },
      summary: "Done older",
      createdAt: "2026-12-10T01:02:00.000Z",
      finishedAt: "2026-12-10T01:03:00.000Z",
    });
    saveTask(ctx, { ...a1, retryTaskId: a2.id });
    addEvent(a1.id, { type: "log", text: "Step one", data: { kind: "editor_progress" } });
    // Unanswered question on attempt 1 + stray answer on attempt 2 must NOT pair across attempts.
    addEvent(a1.id, { type: "question", text: "Unanswered?" });
    addEvent(a2.id, { type: "log", text: "Step two", data: { kind: "editor_progress" } });
    addEvent(a2.id, { type: "answer", text: "Stray answer" });
    addEvent(a2.id, { type: "question", text: "Real Q?" });
    addEvent(a2.id, { type: "answer", text: "Real A" });

    const current = makeTask({ instruction: "New task", state: "running", createdAt: "2026-12-10T02:00:00.000Z" });
    const convSpy = vi.spyOn(ctx.repos.taskEvents, "conversations");
    const listSpy = vi.spyOn(ctx.repos.taskEvents, "list");
    const earlier = earlierRequests(ctx, current);
    expect(earlier).toHaveLength(1);
    expect(earlier[0]!.told).toEqual(["Step one", "Step two"]);
    expect(earlier[0]!.answers).toEqual([{ question: "Real Q?", answer: "Real A" }]);
    expect(convSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();

    // When kept session ran the last attempt, conversations is skipped completely.
    convSpy.mockClear();
    const skipped = earlierRequests(ctx, current, a2);
    expect(skipped).toEqual([]);
    expect(convSpy).not.toHaveBeenCalled();
  });

  it("skips projects.get when no mediaIds exist, hides media of soft-deleted projects, and batches conversations only for recent non-ran tasks", () => {
    const { ctx } = app;
    const t1 = makeTask({ instruction: "Turn 1", state: "done", summary: "S1", createdAt: "2026-12-10T01:00:00.000Z" });
    const t2 = makeTask({ instruction: "Turn 2", state: "done", summary: "S2", context: { branch: "main", threadId: t1.id, asked: "Turn 2" }, createdAt: "2026-12-10T02:00:00.000Z" });
    const t3 = makeTask({ instruction: "Turn 3", state: "done", summary: "S3", context: { branch: "main", threadId: t1.id, asked: "Turn 3" }, createdAt: "2026-12-10T03:00:00.000Z" });
    const t4 = makeTask({ instruction: "Turn 4", state: "done", summary: "S4", session: { agent: "claude", id: "sess_live" }, context: { branch: "main", threadId: t1.id, asked: "Turn 4" }, createdAt: "2026-12-10T04:00:00.000Z" });
    for (const [idx, t] of [t1, t2, t3, t4].entries()) {
      addEvent(t.id, { type: "log", text: `Progress ${idx + 1}`, data: { kind: "editor_progress" } });
      addEvent(t.id, { type: "question", text: `Q${idx + 1}` });
      addEvent(t.id, { type: "answer", text: `A${idx + 1}` });
    }

    const getProjSpy = vi.spyOn(ctx.repos.projects, "get");
    const assetsSpy = vi.spyOn(ctx.repos.projects, "assets");
    const headerSpy = vi.spyOn(ctx.repos.projects, "header");
    const convSpy = vi.spyOn(ctx.repos.taskEvents, "conversations");

    const text = followUpInstruction(ctx, project.id, t1.id, "Turn 5", undefined, undefined, "sess_live");
    expect(getProjSpy).not.toHaveBeenCalled();
    expect(assetsSpy).not.toHaveBeenCalled();
    expect(headerSpy).not.toHaveBeenCalled();
    // Recent 3 are t2, t3, t4; t4 was ran in sess_live so only t2 and t3 should be batched into conversations.
    expect(convSpy).toHaveBeenCalledTimes(1);
    expect(convSpy.mock.calls[0]![0]).toEqual([t2.id, t3.id]);
    expect(text).toContain("Progress 2");
    expect(text).toContain("Progress 3");
    expect(text).not.toContain("Progress 1");
    expect(text).not.toContain("Progress 4");
    expect(text).toContain("Editor answered: A1");

    // Standalone caller with mediaIds respects soft-deleted project filter (matching projects.get).
    saveTask(ctx, { ...t3, context: { ...t3.context, mediaIds: ["m_logo"] } });
    expect(followUpInstruction(ctx, project.id, t1.id, "Turn 5")).toContain('"logo.png" (image, mediaId m_logo)');
    ctx.repos.projects.softDelete(project.id);
    const deletedText = followUpInstruction(ctx, project.id, t1.id, "Turn 5");
    expect(deletedText).toContain("mediaId m_logo");
    expect(deletedText).not.toContain("logo.png");
    ctx.repos.projects.restore(project.id);
  });
});
