import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Change, createProject, timelineFromKeepRanges, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, DialogueCutsRequest, queueWait, Render, TASK_HEADER, type Task, type EditActionResponse, type WorkspaceStateResponse } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { createVersionBranch } from "./branches.js";
import { proposeChange, saveCutAssessments, submitDialogueCuts } from "./changes.js";
import { createTask, saveTask } from "./tasks.js";
import { taskPrompt } from "./taskPrompts.js";
import { computeWorkspaceStateSummary } from "./workspaceState.js";
import { storeVersion } from "./timeline.js";

let dir: string;
let workspace: ScarletApp;
let project: Project;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-workspace-state-test-"));
  workspace = createApp({ dataDir: dir, skillsSeedDir: join(dir, "empty-seed"), env: {}, log: () => {} });
  workspace.ctx.speakers.beside = false;
  project = workspace.ctx.repos.projects.insert(createProject("Demo Video"));
  workspace.ctx.repos.projects.putMedia(project.id, {
    id: "m_cam",
    name: "interview.mp4",
    kind: "video",
    path: "interview.mp4",
    duration: 30,
    fps: 30,
    width: 1920,
    height: 1080,
    hasAudio: true,
  }, "ready");
  const initial = storeVersion(
    workspace.ctx,
    project.id,
    timelineFromKeepRanges(project.id, "m_cam", [{ start: 0, end: 30 }]),
    { parent: null, description: "Initial footage" },
  );
  project = workspace.ctx.repos.projects.update(project.id, { head: initial.version });
});

afterEach(async () => {
  await workspace.ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

async function api<T = unknown>(method: string, path: string, body?: unknown, headers?: Record<string, string>) {
  const res = await workspace.app.request("/api" + path, {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
    headers: {
      Authorization: `Bearer ${accessToken(workspace.ctx)}`,
      ...(body !== undefined && { "Content-Type": "application/json" }),
      ...headers,
    },
  });
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
}

const editorUser = () => workspace.ctx.repos.users.primary() ?? { id: "usr_editor", name: "Editor" };

it("counts exports through the final save and excludes playback previews and failed exports", () => {
  const { ctx } = workspace;
  const active = () => computeWorkspaceStateSummary(ctx, project.id).activeExports;
  const render = Render.parse({ id: "rnd_1", projectId: project.id, version: project.head, key: "final",
    kind: "export", quality: "delivery", state: "running", progress: 0.3,
    export: { owner: crypto.randomUUID(), name: "final.mp4", ticket: 1 } });
  ctx.repos.renders.put({ ...render, id: "rnd_preview", key: "preview", kind: "full", quality: "preview", export: undefined });
  expect(active()).toBe(0);
  ctx.repos.renders.put(render);
  expect(active()).toBe(1);
  ctx.repos.renders.put({ ...render, state: "done", progress: 1 });
  expect(active()).toBe(1);
  ctx.repos.renders.put({ ...render, state: "done", progress: 1, export: undefined });
  expect(active()).toBe(0);
  ctx.repos.renders.put({ ...render, kind: "full", state: "queued" });
  expect(active()).toBe(1);
  ctx.repos.renders.put({ ...render, kind: "full", state: "failed" });
  expect(active()).toBe(0);
});

it("counts exports from their own index, past every preview a long project has rendered", () => {
  const { ctx } = workspace;
  const active = () => computeWorkspaceStateSummary(ctx, project.id).activeExports;
  const render = Render.parse({ id: "rnd_1", projectId: project.id, version: project.head, key: "final",
    kind: "export", quality: "delivery", state: "running", progress: 0.3,
    export: { owner: crypto.randomUUID(), name: "final.mp4", ticket: 1 } });
  ctx.repos.renders.put(render);
  ctx.repos.renders.put({ ...render, id: "rnd_other", key: "other", projectId: ctx.repos.projects.insert(createProject("Another")).id });
  const prepare = vi.spyOn(ctx.db, "prepare");
  expect(active()).toBe(1);
  const counts = [...new Set(prepare.mock.calls.map(([sql]) => sql))].filter(sql => /FROM renders\b/.test(sql));
  prepare.mockRestore();
  expect(counts.flatMap(sql => (ctx.db.prepare("EXPLAIN QUERY PLAN " + sql).all(project.id) as { detail: string }[]).map(row => row.detail)))
    .toEqual(["SCAN renders USING INDEX renders_export"]);
  // A library another build has taken the index out of reads the same.
  ctx.db.exec("DROP INDEX renders_export");
  expect(active()).toBe(1);
});

function stageTwoCalls() {
  const { ctx } = workspace;
  const user = editorUser();

  const tPass = createTask(ctx, {
    projectId: project.id,
    kind: "edit",
    agent: "claude",
    instruction: "/first-cut-dialogue",
    createdBy: { type: "human", name: "Editor" },
    context: { branch: "main", message: "/first-cut-dialogue" },
  });
  saveTask(ctx, { ...tPass, state: "running" });

  const head = ctx.repos.projects.header(project.id)!.head!;
  const pass = proposeChange(ctx, user, project.id, {
    fromVersion: head,
    description: "Dialogue pass",
    intent: "suggestion",
    taskId: tPass.id,
    skipRender: true,
    ops: [
      { op: "rippleDelete", start: 18, end: 20 },
      { op: "rippleDelete", start: 5, end: 7 },
    ],
  });
  // Attach cutReasons & publish two calls
  const withReasons: Change = {
    ...pass.change,
    cutReasons: [
      { start: 5, end: 7, reason: "False start", summary: "False start" },
      { start: 18, end: 20, reason: "Long pause", summary: "Long pause" },
    ],
  };
  ctx.repos.changes.put(withReasons);
  saveCutAssessments(ctx, withReasons, tPass, {
    fromVersion: withReasons.fromVersion,
    toVersion: withReasons.toVersion,
    assessments: [
      { index: 0, start: 5, end: 7, verdict: "ask", reason: "Check false start", summary: "False start" },
      { index: 1, start: 18, end: 20, verdict: "ask", reason: "Check pause", summary: "Long pause" },
    ],
  });
  saveTask(ctx, { ...tPass, state: "done" });
  return { pass, tPass };
}

function editTask(instruction: string, context: Task["context"] = { branch: "main" }) {
  return createTask(workspace.ctx, { projectId: project.id, kind: "edit", agent: "codex", instruction, context,
    createdBy: { type: "human", name: "Editor" } });
}

function cut(start: number, check?: string) {
  const { ctx } = workspace;
  const task = editTask(`Remove pause at ${start}`);
  saveTask(ctx, { ...task, state: "running" });
  const { change } = proposeChange(ctx, editorUser(), project.id, {
    taskId: task.id, intent: "requested", description: task.instruction, autoApprove: true, skipRender: true,
    fromVersion: ctx.repos.projects.header(project.id)!.head!, ops: [{ op: "rippleDelete", start, end: start + 2 }],
    timelineEdits: [{ label: task.instruction, range: { start, end: start }, check }],
  });
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
  return { threadId: task.id, changeId: change.id, spot: 0 };
}

async function hostClaims() {
  const host = await api<{ host: { id: string } }>("POST", "/hosts/register", {
    name: "Test", platform: "test", agents: [{ id: "codex", installed: true }],
  });
  return async (task: Task) => (await api<{ task: Task | null }>("POST", `/hosts/${host.json.host.id}/claim`, { taskId: task.id })).json.task;
}

describe("workspace state and edit control", () => {
  it("retires a flagged cut when another request inserts footage between its sides and restores it on undo", async () => {
    const { ctx } = workspace;
    ctx.repos.projects.putMedia(project.id, { ...ctx.repos.projects.getMedia("m_cam")!, duration: 70 }, "ready");
    const first = cut(10, "Check the pause");
    const head = ctx.repos.projects.header(project.id)!.head!;
    const state = async () => (await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`)).json;
    const before = await state();
    const original = { changeId: first.changeId, section: "needs_review", at: 10, removed: { start: 10, end: 12 } };
    expect(before.edits!.items).toMatchObject([original]);

    const task = editTask("Insert the answer from later in the interview");
    saveTask(ctx, { ...task, state: "running" });
    const { change } = proposeChange(ctx, editorUser(), project.id, {
      fromVersion: head, taskId: task.id, intent: "requested", description: task.instruction, autoApprove: true, skipRender: true,
      timeline: timelineFromKeepRanges(project.id, "m_cam", [{ start: 0, end: 10 }, { start: 50, end: 70 }, { start: 12, end: 30 }]),
      timelineEdits: [{ label: "Inserted answer", range: { start: 10, end: 30 }, check: "Check the answer" }],
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    const after = await state();
    expect(after.edits!.items).toMatchObject([{ changeId: change.id, section: "needs_review" }]);
    expect(after.summary.counts.needsReview).toBe(1);

    const undo = await api("POST", `/projects/${project.id}/versions/${change.toVersion}/revert`, { expectedHead: change.toVersion, branch: "main" });
    expect(undo.status).toBe(200);
    const restored = await state();
    expect(restored.summary.counts.needsReview).toBe(1);
    expect(restored.edits!.items).toMatchObject([original]);
  });

  it("reuses placed edits across requests while counting current revisions and new cuts", () => {
    const { ctx } = workspace;
    const first = cut(2);
    cut(8);
    const summary = () => computeWorkspaceStateSummary(ctx, project.id);
    expect(summary().counts.done).toBe(2);
    const reads = vi.spyOn(ctx.repos.versions, "get");
    const queued = editTask("Change the ending");
    reads.mockClear();
    expect(summary()).toMatchObject({ counts: { done: 2 }, tasks: { queued: 1 } });
    expect(reads).not.toHaveBeenCalled();
    saveTask(ctx, { ...queued, state: "done" });
    const revision = editTask("Change this cut", { branch: "main", threadId: first.threadId, changeId: first.changeId, editIndex: 0 });
    expect(summary().counts).toMatchObject({ done: 1, working: 1 });
    saveTask(ctx, { ...revision, state: "cancelled" });
    expect(summary().counts).toMatchObject({ done: 2, working: 0 });
    cut(12);
    expect(summary().counts.done).toBe(3);
  });

  it("keeps a background request's format and timeline notes with its mix across switches", async () => {
    const { ctx } = workspace;
    const prefix = `/projects/${project.id}`;
    const { branch } = createVersionBranch(ctx, editorUser(), project.id, { name: "Short" });
    const claim = await hostClaims();
    const task = await claim(editTask("Make it vertical", { branch: branch.name, branchId: branch.branchId }));
    const headers = { [TASK_HEADER]: task!.id, [ATTEMPT_HEADER]: task!.startedAt! };
    const read = await api("GET", prefix + "?view=project", undefined, headers);
    expect(read.json).toMatchObject({ project: { branch: "Short" } });
    const patch = await api("PATCH", prefix, { name: "New name", settings: { aspect: "9:16" } }, headers);
    expect(patch.json).toMatchObject({ project: { name: "New name", branch: "Short", settings: { width: 1080, height: 1920 } } });
    expect(ctx.repos.projects.header(project.id)).toMatchObject({ name: "New name", branch: "main", settings: project.settings });
    const rename = await api("PATCH", prefix, { name: "Finished" }, headers);
    expect(rename.json).toMatchObject({ project: { name: "Finished", branch: "Short", settings: { aspect: "9:16" } } });
    const note = await api("POST", prefix + "/notes", { text: "Fix the title", time: 3 }, headers);
    expect(note.json).toMatchObject({ note: { branch: "Short", branchId: branch.branchId, version: branch.head } });
    const source = await api("POST", prefix + "/notes", { text: "Great take", mediaId: "m_cam", time: 2 }, headers);
    expect(source.json).toMatchObject({ note: { mediaId: "m_cam" } });
    expect(source.json).not.toHaveProperty("note.branch");
    for (const name of ["Short", "main"]) {
      const current = ctx.repos.projects.header(project.id)!;
      const switched = await api("POST", prefix + "/branches", { name, expectedHead: current.head, expectedBranch: current.branch });
      expect(switched.json).toMatchObject({ project: { branch: name, settings: { aspect: name === "Short" ? "9:16" : "16:9" } } });
    }
  });

  it("holds a mix while its edit waits for transcripts and releases it after Don't wait", async () => {
    const { ctx } = workspace;
    createVersionBranch(ctx, editorUser(), project.id, { name: "Short" });
    const task = editTask("Cut the interview", { branch: "Short" });
    saveTask(ctx, { ...task, state: "done", needsTranscripts: ["m_cam"], continueWhenReady: true });
    const remove = () => api("DELETE", `/projects/${project.id}/branches/Short`);
    expect(await remove()).toMatchObject({ status: 409, json: { error: { code: "branch_busy" } } });
    expect((await api("POST", `/tasks/${task.id}/continue-when-ready`, { on: false })).status).toBe(200);
    expect((await remove()).status).toBe(200);
  });

  it("keeps each requested moment in Needs review until the editor marks that one Done", async () => {
    const { ctx } = workspace;
    const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Show me both greetings",
      createdBy: { type: "human", name: "Editor" }, context: { branch: "main" } });
    saveTask(ctx, { ...task, state: "running" });
    const moments = [{ id: "one", time: 0, text: "First greeting" }, { id: "two", time: 11, end: 14, text: "Second greeting" }];
    const { change } = proposeChange(ctx, editorUser(), project.id, {
      taskId: task.id, description: "Found the greetings.", intent: "requested", skipRender: true,
      ops: moments.map(marker => ({ op: "addMarker", marker: { ...marker, kind: "agent" } })),
      timelineEdits: moments.map(({ time, end, text }) => ({ label: text, check: text, range: { start: time, end: end ?? time } })),
    });
    expect(change.state).toBe("approved");
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done", summary: "Found the greetings." });
    const waiting = async () => (await api<WorkspaceStateResponse>("GET",
      `/projects/${project.id}/workspace-state?section=needs_review`)).json.edits!.items;
    expect(await waiting()).toMatchObject([
      { label: "First greeting", at: 0, status: "flagged" },
      { label: "Second greeting", range: { start: 11, end: 14 }, status: "flagged" },
    ]);
    const done = await api("POST", `/projects/${project.id}/kept-edits`, { threadId: task.id, edits: [{ changeId: change.id, spot: 0 }] });
    expect(done.status).toBe(204);
    expect(await waiting()).toMatchObject([{ label: "Second greeting" }]);
  });

  it("classifies Needs review, Working, and Done across edits, calls, suggestions, questions, and mixes", async () => {
    const { ctx } = workspace;
    const user = editorUser();

    // Create a completed edit task with one flagged cut, one safe edit (zoom), and one to-do marker.
    const t1 = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Clean up opening and add zoom",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main", message: "Clean up opening and add zoom" },
    });
    saveTask(ctx, { ...t1, state: "running" });

    const head = ctx.repos.projects.header(project.id)!.head!;
    const headTl = ctx.repos.versions.get(project.id, head)!.timeline;
    const mainClip = headTl.tracks.find(t => t.kind === "video")!.clips[0]!;

    // 1) Applied change with 3 edits: flagged cut, safe zoom, and to-do marker.
    const applied = proposeChange(ctx, user, project.id, {
      fromVersion: head,
      description: "Opening cleanup and zoom",
      intent: "requested",
      taskId: t1.id,
      autoApprove: true,
      skipRender: true,
      ops: [
        { op: "rippleDelete", start: 2, end: 4 },
        { op: "updateClip", clipId: mainClip.id, patch: { transform: { scale: 1.15, x: 0, y: 0, rotation: 0 } } },
        { op: "addMarker", marker: { id: "mk_broll", time: 10, text: "Add B-roll of dashboard", color: "#eab308", kind: "todo" } },
      ],
      timelineEdits: [
        { label: "Cut pause at 0:02", range: { start: 2, end: 2 }, check: "Check the breath before 'welcome'", reason: "Tightened pause" },
        { label: "Zoom on speaker", range: { start: 6, end: 12 }, reason: "Emphasize key point" },
        { label: "Add B-roll of dashboard", range: { start: 10, end: 10 }, check: "Drop dashboard clip here", reason: "Visual support" },
      ],
    });
    expect(applied.change.state).toBe("approved");
    saveTask(ctx, { ...ctx.repos.tasks.get(t1.id)!, state: "done", summary: "Tightened opening and added zoom." });

    // 2) Active revising task targeting the zoom edit -> puts zoom in Working!
    const tRevise = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Make the zoom gentler",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main", threadId: t1.id, changeId: applied.change.id, editIndex: 1, message: "Make the zoom gentler" },
    });
    saveTask(ctx, { ...tRevise, state: "running" });

    // 3) Separate thread with a pending non-pass suggestion ready for approval.
    const tSug = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Try a cold open",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main", message: "Try a cold open" },
    });
    saveTask(ctx, { ...tSug, state: "running" });
    const sug = proposeChange(ctx, user, project.id, {
      fromVersion: ctx.repos.projects.header(project.id)!.head!,
      description: "Cold open preview",
      intent: "suggestion",
      taskId: tSug.id,
      skipRender: true,
      ops: [{ op: "addMarker", marker: { id: "mk_cold", time: 0.5, text: "Cold open", color: "#3b82f6" } }],
    });
    expect(sug.change.state).toBe("ready");
    saveTask(ctx, { ...ctx.repos.tasks.get(tSug.id)!, state: "done" });

    // 4) Waiting question in another thread.
    const tAsk = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Add music",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main", message: "Add music" },
    });
    saveTask(ctx, { ...tAsk, state: "waiting_for_user", question: "Which track mood?", questionChoices: ["Upbeat", "Ambient"] });

    // 5) Create a second vertical mix with its own edit.
    const createdMix = createVersionBranch(ctx, user, project.id, {
      name: "Vertical Short",
      settings: { aspect: "9:16" },
    });
    const tShort = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Trim short ending",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "Vertical Short", message: "Trim short ending", spawnedFromTaskId: t1.id },
    });
    saveTask(ctx, { ...tShort, state: "running" });
    proposeChange(ctx, user, project.id, {
      fromVersion: createdMix.branch.head!,
      description: "Trim short ending",
      intent: "requested",
      taskId: tShort.id,
      autoApprove: true,
      skipRender: true,
      ops: [{ op: "rippleDelete", start: 20, end: 25 }],
      timelineEdits: [{ label: "Trimmed ending", range: { start: 20, end: 20 }, reason: "Keep it snappy" }],
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(tShort.id)!, state: "done" });

    // Query main workspace state
    const res = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(res.status).toBe(200);
    expect(res.json.branch).toBe("main");
    expect(res.json.summary.mixes.map(m => m.name).sort()).toEqual(["Vertical Short", "main"]);
    const shortMix = res.json.summary.mixes.find(m => m.name === "Vertical Short")!;
    expect(shortMix.settings.aspect).toBe("9:16");
    expect(shortMix.counts.done).toBe(1);

    const items = res.json.edits!.items;
    expect(items.some(i => i.section === "needs_review" && i.label.includes("Cut pause") && i.status === "flagged")).toBe(true);
    expect(items.some(i => i.section === "needs_review" && i.itemType === "todo_marker" && i.status === "todo")).toBe(true);
    expect(items.some(i => i.section === "needs_review" && i.itemType === "pending_change" && i.changeId === sug.change.id)).toBe(true);
    expect(items.some(i => i.section === "needs_review" && i.itemType === "question" && i.question === "Which track mood?")).toBe(true);
    expect(items.some(i => i.section === "working" && i.taskId === tRevise.id && i.status === "revising")).toBe(true);

    // Filter by query and branch="all"
    const allRes = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state?branch=all&query=Trimmed`);
    expect(allRes.status).toBe(200);
    expect(allRes.json.edits!.items).toHaveLength(1);
    expect(allRes.json.edits!.items[0]!.branch).toBe("Vertical Short");

    // Verify taskPrompt receives compact workspace state
    const prompt = taskPrompt(ctx, t1).instruction;
    expect(prompt).toContain('Edits on "main":');
    expect(prompt).toContain('All mixes (`mix_list`):');
    expect(prompt).toContain('"Vertical Short" (9:16');
    expect(prompt).toContain("1 waiting for editor's answer");
  });

  it("lists every question a conversation waits on, about one of its edits or about the whole video", async () => {
    const { ctx } = workspace;
    const made = cut(10);
    const ask = (instruction: string, question: string, context: Task["context"] = {}) => saveTask(ctx, {
      ...editTask(instruction, { branch: "main", threadId: made.threadId, ...context }), state: "waiting_for_user", question });
    // A request about one edit works beside one about the whole video. The edit's question came first here.
    ask("Make this cut gentler", "How gentle?", { changeId: made.changeId, editIndex: made.spot });
    ask("Add music", "Which song?");
    const { edits, summary } = (await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`)).json;
    expect(edits!.items.map(i => [i.section, i.itemType, i.question])).toEqual([
      ["needs_review", "applied_edit", "How gentle?"], ["needs_review", "question", "Which song?"]]);
    expect(summary.mixes[0]!.counts).toMatchObject({ needsReview: 2, waitingQuestions: 2 });
  });

  it("supports keep, keep allSafe, unkeep, reject_edit, adjust_cut, and change lifecycle actions", async () => {
    const { ctx } = workspace;
    const user = editorUser();

    const t1 = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Cut two pauses",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main", message: "Cut two pauses" },
    });
    saveTask(ctx, { ...t1, state: "running" });

    const head = ctx.repos.projects.header(project.id)!.head!;
    const applied = proposeChange(ctx, user, project.id, {
      fromVersion: head,
      description: "Cut two pauses",
      intent: "requested",
      taskId: t1.id,
      autoApprove: true,
      skipRender: true,
      ops: [
        { op: "rippleDelete", start: 15, end: 18 },
        { op: "rippleDelete", start: 4, end: 7 },
      ],
      timelineEdits: [
        { label: "First pause", range: { start: 4, end: 4 }, check: "Check first cut", reason: "Long silence" },
        { label: "Second pause", range: { start: 12, end: 12 }, reason: "Long silence" },
      ],
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(t1.id)!, state: "done" });

    // The unflagged cut is already applied, so it appears in Done.
    const before = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(before.json.summary.counts).toMatchObject({ needsReview: 1, safeEdits: 1, working: 0, done: 1 });
    const done = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state?section=done`);
    expect(done.json.edits!.items).toMatchObject([{ section: "done", status: "applied", spot: 1 }]);
    const legacy = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state?section=safe_edits`);
    expect(legacy.json.edits!.items).toEqual(done.json.edits!.items);
    const summary = () => computeWorkspaceStateSummary(workspace.ctx, project.id);
    expect(summary().counts).toEqual(before.json.summary.counts);
    const flagged = before.json.edits!.items.find(i => i.section === "needs_review")!;

    // Keep all safe edits
    const keepSafe = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "keep",
      allSafe: true,
    });
    expect(keepSafe.status).toBe(200);
    expect(keepSafe.json.keptCount).toBe(1);
    const savedKeeps = () => Change.parse(ctx.repos.changes.get(applied.change.id)).kept!;
    expect(savedKeeps()).toMatchObject([{ spot: 1, automatic: true }]);

    const afterSafe = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(afterSafe.json.summary.counts).toMatchObject({ needsReview: 1, safeEdits: 0, done: 1 });
    expect(summary().counts).toEqual(afterSafe.json.summary.counts);
    const noSafe = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state?section=safe_edits`);
    expect(noSafe.json.edits!.items).toEqual([]);
    expect(afterSafe.json.edits!.items.find(i => i.spot === 1)).toMatchObject({ section: "done", status: "applied" });

    // Keep flagged edit explicitly
    const keepFlagged = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "keep",
      edits: [{ changeId: flagged.changeId!, spot: flagged.spot!, threadId: flagged.threadId }],
    });
    expect(keepFlagged.status).toBe(200);
    expect(keepFlagged.json.keptCount).toBe(1);
    expect(savedKeeps()).toMatchObject([{ spot: 1, automatic: true }, { spot: 0, automatic: true }]);

    // A direct Keep upgrades the same spot in place. Repeating a tool action cannot undo human approval.
    const ref = { changeId: flagged.changeId!, spot: flagged.spot! };
    const direct = await api("POST", `/projects/${project.id}/kept-edits`, { threadId: flagged.threadId, edits: [ref] });
    expect(direct.status).toBe(204);
    const reviewed = savedKeeps();
    expect(reviewed).toHaveLength(2);
    expect(reviewed[0]).toMatchObject({ spot: 1, automatic: true });
    expect(reviewed[1]).toMatchObject({ spot: 0, threadId: flagged.threadId });
    expect(reviewed[1]).not.toHaveProperty("automatic");
    const repeated = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "keep", edits: [{ ...ref, threadId: flagged.threadId }],
    });
    expect(repeated.json.keptCount).toBe(0);
    expect(savedKeeps()).toEqual(reviewed);

    const afterKeepAll = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(afterKeepAll.json.summary.counts).toMatchObject({ needsReview: 0, safeEdits: 0, done: 2 });
    expect(summary().counts).toEqual(afterKeepAll.json.summary.counts);

    // Unkeep flagged edit -> moves back to needs_review!
    const unkeep = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "unkeep",
      edits: [{ changeId: flagged.changeId!, spot: flagged.spot!, threadId: flagged.threadId }],
    });
    expect(unkeep.status).toBe(200);
    expect(unkeep.json.unkeptCount).toBe(1);

    const afterUnkeep = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(afterUnkeep.json.summary.counts).toMatchObject({ needsReview: 1, safeEdits: 0, done: 1 });

    // Adjust the flagged cut's edges directly (from 4..7 to 4.5..6.5 in beforeVersion clock)
    const adjust = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "adjust_cut",
      changeId: flagged.changeId!,
      spot: flagged.spot!,
      threadId: flagged.threadId,
      removed: { start: 4.5, end: 6.5 },
    });
    expect(adjust.status).toBe(200);
    expect(adjust.json.outcome).toBe("adjusted");
    expect(adjust.json.head).not.toBe(applied.change.toVersion);

    // Reject the adjusted cut -> puts footage back via engine and marks edit rejected in Done
    const latestState = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    const adjustedItem = latestState.json.edits!.items.find(i => i.changeId === adjust.json.changeId)!;
    const reject = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "reject_edit",
      edits: [{ changeId: adjustedItem.changeId!, spot: adjustedItem.spot!, threadId: adjustedItem.threadId }],
    });
    expect(reject.status).toBe(200);
    expect(reject.json.outcome).toBe("rejected");

    const afterReject = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(afterReject.json.edits!.items.some(i => i.section === "done" && i.status === "rejected")).toBe(true);
  });

  it("distinguishes tool approval from direct approval without changing the approval lifecycle", async () => {
    const { change } = proposeChange(workspace.ctx, editorUser(), project.id, {
      fromVersion: project.head!, description: "Trim a pause", intent: "suggestion", skipRender: true,
      ops: [{ op: "rippleDelete", start: 5, end: 7 }],
    });
    const saved = () => Change.parse(workspace.ctx.repos.changes.get(change.id));
    const action = (action: "approve_change" | "unapprove_change") =>
      api("POST", `/projects/${project.id}/edits/action`, { action, changeId: change.id });
    expect((await action("approve_change")).status).toBe(200);
    expect(saved()).toMatchObject({ state: "approved", approvedByTool: true, decidedBy: { type: "human" } });
    expect((await action("unapprove_change")).status).toBe(200);
    expect(saved().approvedByTool).toBeUndefined();
    expect((await api("POST", `/changes/${change.id}/approve`, {})).status).toBe(200);
    expect(saved()).toMatchObject({ state: "approved", decidedBy: { type: "human" } });
    expect(saved().approvedByTool).toBeUndefined();
  });

  it("preserves each call’s origin through full editor saves and a scheduled tool apply", async () => {
    const { pass: { change } } = stageTwoCalls();
    const tool = (index: number, applyWhenDone?: boolean) =>
      api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
        action: "decide_calls", changeId: change.id, choices: [{ index, choice: "cut" }], applyWhenDone,
      });
    expect((await tool(0)).status).toBe(200);
    const direct = await api("PUT", `/changes/${change.id}/cut-choices`, {
      fromVersion: change.fromVersion, toVersion: change.toVersion,
      choices: [{ index: 0, choice: "cut" }, { index: 1, choice: "cut" }],
    });
    expect(direct.status).toBe(200);
    const result = await tool(1, true);
    expect(result.json.applied).toBe(true);
    const saved = Change.parse(workspace.ctx.repos.changes.get(change.id));
    expect(saved.approvedByTool).toBe(true);
    expect(saved.cutChoices).toMatchObject([{ index: 0, automatic: true }, { index: 1, choice: "cut" }]);
    expect(saved.cutChoices![1]!.automatic).toBeUndefined();
  });

  it("supports deciding dialogue-pass calls and applying, plus approve/reject/reopen/unapprove changes", async () => {
    const { pass } = stageTwoCalls();

    // Workspace state should show both open staged calls in needs_review
    const before = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    const calls = before.json.edits!.items.filter(i => i.itemType === "staged_call");
    expect(calls).toHaveLength(2);
    expect(calls.every(c => c.section === "needs_review" && c.status === "call_open")).toBe(true);

    // Decide call 0 as cut first (partial)
    const first = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "decide_calls",
      changeId: pass.change.id,
      choices: [{ index: 0, choice: "cut" }],
    });
    expect(first.status).toBe(200);
    expect(first.json.applied).toBe(false);
    expect(first.json.remainingCalls).toBe(1);

    // Decide call 1 as keep and apply!
    const second = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "decide_calls",
      changeId: pass.change.id,
      choices: [{ index: 1, choice: "keep" }],
      apply: true,
    });
    expect(second.status).toBe(200);
    expect(second.json.applied).toBe(true);
    expect(second.json.remainingCalls).toBe(0);
    expect(Change.parse(workspace.ctx.repos.changes.get(pass.change.id))).toMatchObject({
      approvedByTool: true, cutChoices: [{ index: 0, automatic: true }, { index: 1, automatic: true }],
    });

    // Unapprove the applied pass, reject it, reopen it, and re-approve it
    const unapp = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "unapprove_change",
      changeId: pass.change.id,
    });
    expect(unapp.status).toBe(200);
    expect(unapp.json.outcome).toBe("ready");

    const rej = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "reject_change",
      changeId: pass.change.id,
      reason: "Try later",
    });
    expect(rej.status).toBe(200);
    expect(rej.json.outcome).toBe("rejected");

    const reopen = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "reopen_change",
      changeId: pass.change.id,
    });
    expect(reopen.status).toBe(200);
    expect(reopen.json.outcome).toBe("ready");
  });

  it("supports background mix settings updates, version history/restore, and stop-editing exceptTaskId", async () => {
    const { ctx } = workspace;
    const user = editorUser();

    const mix = createVersionBranch(ctx, user, project.id, {
      name: "Promo Cut",
      settings: { aspect: "16:9" },
    });

    // Update settings on background mix without switching active branch
    const patched = await api<{ project: Project }>("PATCH", `/projects/${project.id}/branches/Promo%20Cut`, {
      settings: { aspect: "9:16" },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.project.branch).toBe("main");
    expect(patched.json.project.settings.aspect).toBe("16:9");

    // Make an edit on background mix, check ?branch= versions, and restore earlier version on background mix
    const tBg = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Trim promo",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "Promo Cut", spawnedFromTaskId: "tsk_parent" },
    });
    saveTask(ctx, { ...tBg, state: "running" });
    const bgChange = proposeChange(ctx, user, project.id, {
      fromVersion: mix.branch.head!,
      description: "Trim promo",
      intent: "requested",
      taskId: tBg.id,
      autoApprove: true,
      skipRender: true,
      ops: [{ op: "rippleDelete", start: 10, end: 15 }],
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(tBg.id)!, state: "done" });

    const versionsRes = await api<{ versions: Array<{ version: string; isHead: boolean }> }>(
      "GET",
      `/projects/${project.id}/versions?branch=Promo%20Cut`,
    );
    expect(versionsRes.status).toBe(200);
    expect(versionsRes.json.versions.find(v => v.isHead)?.version).toBe(bgChange.change.toVersion);

    const restoreRes = await api<{ project: Project; change: Change }>(
      "POST",
      `/projects/${project.id}/versions/${mix.branch.head!}/restore`,
      { expectedHead: bgChange.change.toVersion, branch: "Promo Cut", allowBackgroundBranch: true },
    );
    expect(restoreRes.status).toBe(200);
    // Main UI stays on main!
    expect(ctx.repos.projects.header(project.id)!.branch).toBe("main");

    // stop-editing with exceptTaskId pauses editing & stops other active tasks while keeping caller running
    const caller = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Pause everything else",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "main" },
    });
    const other = createTask(ctx, {
      projectId: project.id,
      kind: "edit",
      agent: "claude",
      instruction: "Background edit",
      createdBy: { type: "human", name: "Editor" },
      context: { branch: "Promo Cut" },
    });
    saveTask(ctx, { ...caller, state: "running" });
    saveTask(ctx, { ...other, state: "running" });

    const stopped = await api<{ project: Project; tasks: Array<{ id: string; state: string }> }>(
      "POST",
      `/projects/${project.id}/stop-editing`,
      { exceptTaskId: caller.id },
      { [TASK_HEADER]: caller.id },
    );
    expect(stopped.status).toBe(200);
    expect(stopped.json.project.editingPaused).toBe(true);
    expect(ctx.repos.tasks.get(caller.id)!.state).toBe("running");
    expect(ctx.repos.tasks.get(other.id)!.state).toBe("cancelled");
  });

  it("keeps the work a request handed to another model running when that request pauses everything else", async () => {
    const { ctx } = workspace;
    const running = (task: Task) => saveTask(ctx, { ...task, state: "running" });
    const handOff = (asker: Task) => running(createTask(ctx, { projectId: project.id, kind: "hand_off", agent: "gemini", instruction: "Add a title",
      createdBy: asker.createdBy, context: { branch: "main", checksTaskId: asker.id, handOff: { typeId: "motion-graphics", name: "Motion graphics", brief: "Add a title" } } }));
    const caller = running(editTask("Add a title and pause everything else"));
    const other = running(editTask("Tighten the outro"));
    const [mine, theirs] = [handOff(caller), handOff(other)];
    const states = () => [caller, mine, other, theirs].map(task => ctx.repos.tasks.get(task.id)!.state);

    const stop = (body: object) => api("POST", `/projects/${project.id}/stop-editing`, body, { [TASK_HEADER]: caller.id });
    expect((await stop({ exceptTaskId: caller.id })).status).toBe(200);
    expect(states()).toEqual(["running", "running", "cancelled", "cancelled"]);
    // The editor's own pause spares no request, nor its handed-off work.
    expect((await stop({})).status).toBe(200);
    expect(states()).toEqual(["cancelled", "cancelled", "cancelled", "cancelled"]);
  });

  it("puts footage back across requests using the current location of each cut", async () => {
    const { ctx } = workspace;
    const edits = [cut(2), cut(12)];
    const response = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, { action: "reject_edit", edits });
    expect(response).toMatchObject({ status: 200, json: { outcome: "rejected" } });
    const state = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(state.json.edits!.items.filter(item => item.status === "rejected")).toHaveLength(2);
    expect(ctx.repos.versions.duration(project.id, response.json.head!)).toBe(30);
  });

  it("saves no version to keep, unkeep or adjust an edit, and only the ones its own request needs to reject one", async () => {
    const { ctx } = workspace;
    const action = (body: object) => api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, body);
    const saved = () => ctx.repos.versions.summaries(project.id, null).map(v => v.version);
    // Each cut but the last was made on a video that has changed since, so its Before would be a version of its own.
    const [first] = [cut(2, "Check the pause"), cut(8), cut(14)];
    const { change: louder } = proposeChange(ctx, editorUser(), project.id, {
      intent: "requested", description: "Louder", autoApprove: true, skipRender: true,
      ops: [{ op: "addTrack", track: { id: "titles", kind: "caption", name: "Titles", clips: [{ id: "title", kind: "caption", text: "Hello", timelineIn: 17, timelineOut: 20 }] } }],
      timelineEdits: [{ label: "Title", range: { start: 17, end: 20 } }],
    });

    const before = saved();
    expect(await action({ action: "keep", edits: [first] })).toMatchObject({ status: 200, json: { keptCount: 1 } });
    expect(Change.parse(ctx.repos.changes.get(first.changeId)).kept).toMatchObject([
      { spot: 0, threadId: first.threadId, automatic: true, label: "Remove pause at 2", check: "Check the pause", place: { version: louder.toVersion, range: { start: 0.5, end: 3.5 } } },
    ]);
    expect(await action({ action: "unkeep", edits: [first] })).toMatchObject({ status: 200, json: { unkeptCount: 1 } });
    expect(saved()).toEqual(before);

    const adjusted = await action({ action: "adjust_edit", changeId: louder.id, spot: 0, nextRange: { start: 17, end: 19 } });
    expect(adjusted).toMatchObject({ status: 200, json: { outcome: "adjusted" } });
    expect(saved().filter(v => !before.includes(v))).toEqual([adjusted.json.head]);

    const rejected = await action({ action: "reject_edit", edits: [first] });
    expect(rejected).toMatchObject({ status: 200, json: { outcome: "rejected" } });
    // The new video, and the Before of the cut put back: none for the two other requests' cuts.
    expect(saved().filter(v => !before.includes(v) && v !== adjusted.json.head)).toHaveLength(2);
  });

  it("returns a revised cut from Done to Needs review after each request, until kept", async () => {
    const { ctx } = workspace;
    const first = cut(2);
    const counts = () => computeWorkspaceStateSummary(ctx, project.id).counts;
    expect(counts()).toMatchObject({ needsReview: 0, done: 1 });
    let changeId = first.changeId;
    for (let i = 0; i < 2; i++) {
      const task = editTask("Cut a little more", { branch: "main", threadId: first.threadId, changeId, editIndex: 0 });
      saveTask(ctx, { ...task, state: "running" });
      expect(counts()).toMatchObject({ needsReview: 0, working: 1 });
      const { change } = proposeChange(ctx, editorUser(), project.id, {
        taskId: task.id, intent: "requested", description: task.instruction, autoApprove: true, skipRender: true,
        ops: [{ op: "rippleDelete", start: 2, end: 3 }],
        timelineEdits: [{ label: "Longer cut", range: { start: 2, end: 2 }, replaces: { changeId, spot: 0 } }],
      });
      saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
      expect(counts()).toMatchObject({ needsReview: 1, working: 0, done: 0 });
      changeId = change.id;
      const kept = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
        action: "keep", edits: [{ changeId, spot: 0 }],
      });
      expect(kept.json.keptCount).toBe(1);
      expect(counts()).toMatchObject({ needsReview: 0, done: 1 });
    }
  });

  it.each([undefined, "both"] as const)("honors the saved skill rule on hand adjustments to an applied dialogue cut (%s)", async skipManualReview => {
    const { ctx } = workspace;
    const task = editTask("Tighten the pauses");
    saveTask(ctx, { ...task, state: "running" });
    const body = DialogueCutsRequest.parse({
      taskId: task.id, fromVersion: project.head, description: "Shortened the pause", skipManualReview,
      cuts: [{ start: 4, end: 6, review: false, reason: "Long pause", summary: "Shortened the pause", kind: "pause" }],
    });
    const { changes: [cut] } = submitDialogueCuts(ctx, editorUser(), project.id, body);
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    expect(cut?.state).toBe("approved");
    const adjusted = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "adjust_cut", threadId: task.id, changeId: cut!.id, spot: 0, removed: { start: 4.5, end: 5.5 },
    });
    expect(adjusted.json.outcome).toBe("adjusted");
    const counts = computeWorkspaceStateSummary(ctx, project.id).counts;
    expect(counts.needsReview).toBe(skipManualReview ? 0 : 1);
    expect(counts.done).toBe(skipManualReview ? 1 : 0);
    // The same adjustment saved before this rule stays in Done.
    const saved = ctx.repos.changes.get(adjusted.json.changeId!)!;
    ctx.repos.changes.put({ ...saved, manualRevision: undefined });
    expect(computeWorkspaceStateSummary(ctx, project.id).counts).toMatchObject({ needsReview: 0, done: 1 });
  });

  it.each(["revision", "both"] as const)("skips routine review only for the scope saved by the skill (%s)", async skipManualReview => {
    const { ctx } = workspace;
    const first = cut(4, "Check the pause");
    const counts = () => computeWorkspaceStateSummary(ctx, project.id).counts;
    expect(counts().needsReview).toBe(1);
    const task = editTask("Cut a little more", { branch: "main", threadId: first.threadId, changeId: first.changeId, editIndex: 0 });
    saveTask(ctx, { ...task, state: "running" });
    const { change } = proposeChange(ctx, editorUser(), project.id, {
      taskId: task.id, intent: "requested", description: task.instruction, autoApprove: true, skipRender: true, skipManualReview,
      ops: [{ op: "rippleDelete", start: 4, end: 5 }],
      timelineEdits: [{ label: "Longer cut", range: { start: 4, end: 4 }, replaces: { changeId: first.changeId, spot: 0 } }],
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    expect(ctx.repos.changes.get(change.id)!.kept).toBeUndefined();
    expect(counts()).toMatchObject({ needsReview: 0, done: 1 });
    let changeId = change.id;
    for (const start of [4.25, 4.5]) {
      const adjusted = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
        action: "adjust_cut", threadId: first.threadId, changeId, spot: 0, removed: { start, end: 6.5 },
      });
      expect(adjusted.json.outcome).toBe("adjusted");
      changeId = adjusted.json.changeId!;
      expect(counts().needsReview).toBe(skipManualReview === "both" ? 0 : 1);
    }
  });

  it("finds an edit by the change that made it once another request has revised it", async () => {
    const { ctx } = workspace;
    const first = cut(2, "Check the pause");
    cut(8);
    const task = editTask("Cut a little more of the pause at 2");
    saveTask(ctx, { ...task, state: "running" });
    const { change } = proposeChange(ctx, editorUser(), project.id, {
      taskId: task.id, intent: "requested", description: task.instruction, autoApprove: true, skipRender: true,
      ops: [{ op: "rippleDelete", start: 2, end: 3 }],
      timelineEdits: [{ label: "Longer cut", range: { start: 2, end: 2 }, check: "Check it again", replaces: { changeId: first.changeId, spot: 0 } }],
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    const kept = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "keep", edits: [{ changeId: first.changeId, spot: 0 }],
    });
    expect(kept).toMatchObject({ status: 200, json: { keptCount: 1 } });
    expect(ctx.repos.changes.get(first.changeId)!.kept).toBeUndefined();
    expect(ctx.repos.changes.get(change.id)!.kept).toMatchObject([{ spot: 0, threadId: task.id, label: "Longer cut" }]);
  });

  it("rejects a section with more edits than a moment has", async () => {
    const { ctx } = workspace;
    const task = editTask("Caption every line");
    saveTask(ctx, { ...task, state: "running" });
    const lines = Array.from({ length: 33 }, (_, i) => ({ id: `line_${i}`, text: `Line ${i + 1}`, timelineIn: i / 2, timelineOut: i / 2 + 0.4 }));
    const { change } = proposeChange(ctx, editorUser(), project.id, {
      taskId: task.id, description: "Captions", intent: "requested", skipRender: true, autoApprove: true,
      ops: [{ op: "addTrack", track: { id: "captions", kind: "caption", name: "Captions",
        clips: lines.map(line => ({ kind: "caption", ...line })) } }],
      timelineEdits: lines.map(line => ({ label: line.text, range: { start: line.timelineIn, end: line.timelineOut } })),
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    const response = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "reject_edit", edits: lines.map((_, spot) => ({ threadId: task.id, changeId: change.id, spot })),
    });
    expect(response).toMatchObject({ status: 200, json: { outcome: "rejected" } });
    expect(ctx.repos.versions.get(project.id, response.json.head!)!.timeline.tracks.find(t => t.id === "captions")?.clips ?? []).toEqual([]);
  });

  it("rolls back a rejected batch and its notifications when a later edit needs Scarlet", async () => {
    const { ctx } = workspace;
    const first = cut(2);
    const task = editTask("Caption two moments");
    saveTask(ctx, { ...task, state: "running" });
    const lines = [{ id: "a", text: "Hello", timelineIn: 8, timelineOut: 10 }, { id: "b", text: "Bye", timelineIn: 15, timelineOut: 17 }];
    const { change } = proposeChange(ctx, editorUser(), project.id, {
      taskId: task.id, description: "Two captions", intent: "requested", skipRender: true, autoApprove: true,
      ops: [{ op: "addTrack", track: { id: "captions", kind: "caption", name: "Captions",
        clips: lines.map(line => ({ kind: "caption", ...line })) } }],
      timelineEdits: lines.map(line => ({ label: line.text, range: { start: line.timelineIn, end: line.timelineOut } })),
    });
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    const announced: string[] = [];
    ctx.bus.on("ws", ev => announced.push(ev.type));
    const response = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "reject_edit", edits: [first, { threadId: task.id, changeId: change.id, spot: 0 }],
    });
    expect(response).toMatchObject({ status: 200, json: { needsManualEdit: true, head: change.toVersion } });
    expect(ctx.repos.projects.header(project.id)?.head).toBe(change.toVersion);
    expect(ctx.repos.changes.select("project_id = ?", [project.id]).filter(c => c.rejects)).toHaveLength(0);
    expect(announced).not.toContain("change.updated");
    expect(announced).not.toContain("project.updated");
  });

  it("keeps a queued call revision open when the editor decides the other call", async () => {
    const { pass, tPass } = stageTwoCalls();
    const prefix = `/projects/${project.id}`;
    const revise = await api("POST", prefix + "/tasks", { kind: "edit", agent: "codex", instruction: "Revise the first pause",
      context: { branch: "main", threadId: tPass.id, changeId: pass.change.id, cutIndex: 0, time: 5 } });
    expect(revise.status).toBe(201);
    const response = await api<EditActionResponse>("POST", prefix + "/edits/action", { action: "decide_calls",
      changeId: pass.change.id, choices: [{ index: 1, choice: "cut" }], apply: true, applyWhenDone: true });
    expect(response).toMatchObject({ status: 200, json: { applied: false, remainingCalls: 0, reason: expect.stringContaining("Waiting on a cut revision") } });
    expect(workspace.ctx.repos.changes.get(pass.change.id)).toMatchObject({ state: "ready", cutChoices: [{ index: 1, choice: "cut" }] });
    expect(await api("POST", `/changes/${pass.change.id}/approve`, { restoredCuts: [] }))
      .toMatchObject({ status: 409, json: { error: { code: "review_in_progress" } } });
  });

  it("rejects a delayed review action from a stopped attempt", async () => {
    const { pass } = stageTwoCalls();
    const claim = await hostClaims();
    const task = await claim(editTask("Review the calls", { branch: "main", changeId: pass.change.id, cutIndex: 1 }));
    expect(task?.startedAt).toBeTruthy();
    expect((await api("POST", `/tasks/${task!.id}/cancel`)).status).toBe(200);
    expect(await api("POST", `/projects/${project.id}/edits/action`, { action: "reject_change", changeId: pass.change.id },
      { [TASK_HEADER]: task!.id, [ATTEMPT_HEADER]: task!.startedAt! }))
      .toMatchObject({ status: 409, json: { error: { code: "inactive_task_attempt" } } });
    expect(workspace.ctx.repos.changes.get(pass.change.id)?.state).toBe("ready");
  });

  it.each(["edits/action", "restore", "revert"])("leaves the editor’s decisions to them while a final review’s repair runs (%s)", async action => {
    const { ctx } = workspace, prefix = `/projects/${project.id}`;
    const claim = await hostClaims(), edits = [cut(2), cut(12)];
    const head = () => ctx.repos.projects.header(project.id)!.head!;
    const undo = (edit: typeof edits[number], task?: Task | null) => {
      const headers = task ? { [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: task.startedAt! } : undefined;
      if (action === "edits/action") return api("POST", `${prefix}/edits/action`, { action: "reject_edit", edits: [edit] }, headers);
      const version = action === "restore" ? project.head! : ctx.repos.changes.get(edit.changeId)!.toVersion;
      return api("POST", `${prefix}/versions/${version}/${action}`, { expectedHead: head(), branch: "main" }, headers);
    };
    const repair = await claim(editTask("Fix what the final review found", { branch: "main", reviewRepair: {
      reviewId: "tsk_review", version: head(), asked: "Edit this talk", answers: [], findings: [{ start: 20, end: 21, check: "This is said twice." }] } }));
    const before = head();
    expect(await undo(edits[0]!, repair)).toMatchObject({ status: 400, json: { error: { code: "cut_scope" } } });
    expect(head()).toBe(before);
    expect((await undo(edits[0]!)).status).toBe(200);
    expect((await api("POST", `/tasks/${repair!.id}/complete`, { state: "done" })).status).toBe(200);
    const asked = await claim(editTask("Put the second cut back"));
    expect((await undo(edits[1]!, asked)).status).toBe(200);
  });

  it.each([true, false])("refuses an approval from the previous mix (with task: %s)", async withTask => {
    const { ctx } = workspace;
    const original = project.head!;
    const task = withTask ? editTask("Try a shorter intro") : undefined;
    if (task) saveTask(ctx, { ...task, state: "running" });
    const { change } = proposeChange(ctx, editorUser(), project.id, { fromVersion: original, description: "Review the intro",
      intent: "suggestion", taskId: task?.id, skipRender: true, ops: [{ op: "rippleDelete", start: 2, end: 4 }] });
    if (task) saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "done" });
    const prefix = `/projects/${project.id}`;
    expect((await api("POST", prefix + "/branches", { name: "Preview", from: null, expectedHead: original, expectedBranch: "main" })).status).toBe(200);
    expect(await api("POST", `/changes/${change.id}/approve`, {}))
      .toMatchObject({ status: 409, json: { error: { code: "branch_changed" } } });
    const branches = await api<{ branches: { head: string }[] }>("GET", prefix + "/branches");
    expect(branches.json.branches.map(b => b.head)).toEqual([original, original]);
    expect(ctx.repos.changes.get(change.id)?.state).toBe("ready");
  });

  it("retains deleted mix history without attaching it to a new mix of the same name", async () => {
    const prefix = `/projects/${project.id}`;
    const create = () => api("POST", prefix + "/branches", { switch: false, name: "Preview" });
    expect((await create()).status).toBe(201);
    const old = editTask("Check the old intro", { branch: "Preview" });
    saveTask(workspace.ctx, { ...old, state: "done", summary: "Finished the old intro" });
    expect((await api("DELETE", prefix + "/branches/Preview")).status).toBe(200);
    expect((await create()).status).toBe(201);
    const state = await api<WorkspaceStateResponse>("GET", prefix + "/workspace-state?branch=Preview");
    expect(state.json.tasks!.some(t => t.id === old.id)).toBe(false);
    const archived = workspace.ctx.repos.tasks.get(old.id)!;
    expect(archived.summary).toBe("Finished the old intro");
    expect(archived.context.branch!.length).toBeGreaterThan(80);
  });

  it("keeps a mix identity through rename and refuses stale sends and Undo after its name and head are reused", async () => {
    const path = `/projects/${project.id}`;
    const make = () => api<{ project: Project }>("POST", path + "/branches",
      { name: "Preview", from: null, expectedHead: project.head, expectedBranch: "main" });
    const original = (await make()).json.project;
    const note = (await api<{ note: { id: string; branch: string } }>("POST", path + "/notes",
      { time: 3, branch: original.branch, branchId: original.branchId, text: "Check the opening" })).json.note;
    expect(note.branch).toBe("Preview");
    const renamed = (await api<{ project: Project }>("PATCH", path + "/branches/Preview", { name: "Promo" })).json.project;
    expect(renamed.branchId).toBe(original.branchId);
    expect(workspace.ctx.repos.notes.get(note.id)?.branch).toBe("Promo");
    // In-flight requests carrying the old name + persistent branchId follow the rename to "Promo".
    const inflightNote = await api<{ note: { id: string; branch: string; branchId: string } }>("POST", path + "/notes",
      { time: 4, branch: original.branch, branchId: original.branchId, text: "Captured before rename" });
    expect(inflightNote).toMatchObject({ status: 201, json: { note: { branch: "Promo", branchId: original.branchId } } });
    // A send using only the old name without branchId is still refused.
    expect(await api("POST", path + "/notes", { time: 4, branch: original.branch, text: "Stale name only" }))
      .toMatchObject({ status: 409, json: { error: { code: "branch_deleted" } } });
    expect((await api("DELETE", path + "/branches/Promo")).status).toBe(200);
    const replacement = (await make()).json.project;
    expect(replacement).toMatchObject({ branch: original.branch, head: original.head });
    expect(replacement.branchId).not.toBe(original.branchId);
    expect(workspace.ctx.repos.notes.get(note.id)?.branch).not.toBe("Preview");
    const context = { branch: original.branch, branchId: original.branchId, version: original.head };
    const stale = { status: 409, json: { error: { code: "branch_changed" } } };
    expect(await api("POST", path + "/tasks", { kind: "edit", agent: "codex", instruction: "Trim the opening", context })).toMatchObject(stale);
    expect(await api("POST", path + "/notes", { ...context, time: 3, text: "Trim the opening", assignTo: "codex" })).toMatchObject(stale);
    expect(await api("POST", path + `/versions/${original.head}/revert`,
      { ...context, expectedHead: original.head })).toMatchObject(stale);
    expect(workspace.ctx.repos.tasks.select("project_id = ?", [project.id])).toEqual([]);
  });

  it("serializes spots on the same footage before and after a ripple delete", async () => {
    const claim = await hostClaims();
    const first = editTask("Fix this caption", { time: 20, version: project.head! });
    expect((await claim(first))?.id).toBe(first.id);
    const { change } = proposeChange(workspace.ctx, editorUser(), project.id, { fromVersion: project.head!, description: "Trim intro",
      intent: "requested", autoApprove: true, skipRender: true, ops: [{ op: "rippleDelete", start: 0, end: 10 }] });
    const later = editTask("Replace this caption", { time: 10, version: change.toVersion });
    const far = editTask("Add lower third", { time: 18, version: change.toVersion });
    expect(await claim(later)).toBeNull();
    // A distant spot on the newer cut still runs in parallel once mapped back onto the same footage.
    expect((await claim(far))?.id).toBe(far.id);
    expect((await api("POST", `/tasks/${far.id}/complete`, { state: "done" })).status).toBe(200);
    expect((await api("POST", `/tasks/${first.id}/complete`, { state: "done" })).status).toBe(200);
    expect((await claim(later))?.id).toBe(later.id);
  });

  it("lets a spot run beside a whole-video pass whose earlier save on another version is far away", async () => {
    const claim = await hostClaims();
    const graphics = editTask("Put graphics on the video");
    expect((await claim(graphics))?.id).toBe(graphics.id);
    const vBefore = project.head!;
    proposeChange(workspace.ctx, editorUser(), project.id, { fromVersion: vBefore, taskId: graphics.id, description: "Intro badge",
      intent: "requested", autoApprove: true, skipRender: true, ops: [{ op: "addMarker", marker: { id: "badge", time: 2, text: "Badge" } }],
      timelineEdits: [{ label: "Badge", range: { start: 2, end: 3 } }] });
    const distantSpot = editTask("Adjust this caption", { time: 24, version: vBefore });
    expect((await claim(distantSpot))?.id).toBe(distantSpot.id);
  });

  it("names the note the engine starts first as next in line, when the edits they are about were made on different versions", async () => {
    const claim = await hostClaims();
    const make = (label: string, time: number) => {
      const task = editTask(`Add a ${label}`);
      const { change } = proposeChange(workspace.ctx, editorUser(), project.id, { taskId: task.id, description: label, intent: "requested", autoApprove: true, skipRender: true,
        ops: [{ op: "addMarker", marker: { id: label, time, text: label } }], timelineEdits: [{ label, range: { start: time, end: time + 1 } }] });
      saveTask(workspace.ctx, { ...workspace.ctx.repos.tasks.get(task.id)!, state: "done", changeIds: [change.id] });
      return { task, change };
    };
    const title = make("title", 8);
    proposeChange(workspace.ctx, editorUser(), project.id, { description: "Trim intro", intent: "requested", autoApprove: true, skipRender: true, ops: [{ op: "rippleDelete", start: 0, end: 4 }] });
    const chart = make("chart", 14);
    const head = workspace.ctx.repos.projects.header(project.id)!.head!;
    expect(await claim(editTask("Add a lower third", { time: 24, version: head }))).not.toBeNull();
    const note = (made: typeof title, time: number) => editTask("Make it bigger", { threadId: made.task.id, changeId: made.change.id, editIndex: 0, time, end: time + 1, version: head });
    const first = note(title, 4), second = note(chart, 14);
    const rows = async () => (await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state?include=edits`)).json.edits!.items
      .filter(item => item.section === "working" && item.taskId).map(item => [item.taskId, item.status]);
    expect(await rows()).toEqual(expect.arrayContaining([[first.id, "up_next"], [second.id, "queued"]]));
    // Nothing starts next while editing is paused.
    workspace.ctx.repos.projects.setEditingPaused(project.id, true);
    expect(await rows()).toEqual(expect.arrayContaining([[first.id, "queued"], [second.id, "queued"]]));
    workspace.ctx.repos.projects.setEditingPaused(project.id, false);
    expect((await claim(first))?.id).toBe(first.id);
  });

  it("says when a request waits for files on their way or to reconnect, and that the one waiting for files can start now", async () => {
    const { ctx } = workspace;
    ctx.db.prepare("INSERT INTO files_on_the_way(id,project_id,peer,since,sent,total,imports,match_format) VALUES('send',?,'peer',?,0,10,'[]',0)")
      .run(project.id, new Date(Date.now() - 60_000).toISOString());
    const row = async (task: Task) => (await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state?include=tasks`)).json.tasks!.find(t => t.id === task.id);
    const claim = await hostClaims();
    const task = editTask("Cut in the new clip");
    expect(await claim(task)).toBeNull();
    expect(await row(task)).toMatchObject({ state: "queued", waitReason: "files", canStartNow: true });
    expect((await api("POST", `/tasks/${task.id}/start-now`)).status).toBe(200);
    expect(await row(task)).not.toHaveProperty("waitReason");
    expect(await row(task)).not.toHaveProperty("canStartNow");
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, retryAfter: new Date(Date.now() + 60_000).toISOString() });
    expect(await claim(task)).toBeNull();
    expect(await row(task)).toMatchObject({ state: "queued", waitReason: "reconnecting" });
    expect(await row(task)).not.toHaveProperty("canStartNow");
    saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, retryAfter: new Date(Date.now() - 1).toISOString() });
    expect(await row(task)).not.toHaveProperty("waitReason");
    expect((await claim(task))?.id).toBe(task.id);
  });

  it("keeps the host and tray in agreement about earlier saves after Resume", async () => {
    const { ctx } = workspace;
    const prefix = `/projects/${project.id}`;
    const claim = await hostClaims();
    const original = editTask("Put graphics on the video");
    expect((await claim(original))?.id).toBe(original.id);
    const { change } = proposeChange(ctx, editorUser(), project.id, { fromVersion: project.head!, taskId: original.id, description: "Chart",
      intent: "requested", autoApprove: true, skipRender: true, ops: [{ op: "addMarker", marker: { id: "chart", time: 20, text: "Chart" } }],
      timelineEdits: [{ label: "Chart", range: { start: 20, end: 20 } }] });
    const hold = await api<{ tasks: Task[] }>("POST", prefix + "/stop-editing", {});
    const resumed = hold.json.tasks.find(t => t.resumeRootId === original.id)!;
    expect((await api("POST", prefix + "/resume-editing", {})).status).toBe(200);
    expect((await claim(resumed))?.id).toBe(resumed.id);
    const spot = editTask("Redraw this chart", { time: 20, version: change.toVersion });
    const tasks = ctx.repos.tasks.select("project_id = ?", [project.id]);
    const changes = ctx.repos.changes.select("project_id = ?", [project.id]);
    expect(queueWait(spot, tasks, changes)).toMatchObject({ kind: "run", task: { id: resumed.id } });
    expect(await claim(spot)).toBeNull();
  });

});
