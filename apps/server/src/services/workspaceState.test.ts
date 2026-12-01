import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, timelineFromKeepRanges, type Change, type Project } from "@scarlet/timeline";
import { TASK_HEADER, type EditActionResponse, type WorkspaceStateResponse } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { createVersionBranch } from "./branches.js";
import { proposeChange, saveCutAssessments } from "./changes.js";
import { createTask, saveTask } from "./tasks.js";
import { taskPrompt } from "./taskPrompts.js";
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

describe("workspace state and edit control", () => {
  it("classifies Needs review, Safe edits, Working, and Done across edits, calls, suggestions, questions, and mixes", async () => {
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
    expect(shortMix.counts.safeEdits).toBe(1);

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
    const prompt = taskPrompt(ctx, t1).systemPrompt;
    expect(prompt).toContain('Edits on "main":');
    expect(prompt).toContain('All mixes (`mix_list`):');
    expect(prompt).toContain('"Vertical Short" (9:16');
    expect(prompt).toContain("1 waiting for editor's answer");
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

    // Initially: 1 flagged (needs_review), 1 safe (safe_edits)
    const before = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(before.json.summary.counts).toMatchObject({ needsReview: 1, safeEdits: 1, working: 0, done: 0 });
    const flagged = before.json.edits!.items.find(i => i.section === "needs_review")!;

    // Keep all safe edits
    const keepSafe = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "keep",
      allSafe: true,
    });
    expect(keepSafe.status).toBe(200);
    expect(keepSafe.json.keptCount).toBe(1);

    const afterSafe = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(afterSafe.json.summary.counts).toMatchObject({ needsReview: 1, safeEdits: 0, done: 1 });

    // Keep flagged edit explicitly
    const keepFlagged = await api<EditActionResponse>("POST", `/projects/${project.id}/edits/action`, {
      action: "keep",
      edits: [{ changeId: flagged.changeId!, spot: flagged.spot!, threadId: flagged.threadId }],
    });
    expect(keepFlagged.status).toBe(200);
    expect(keepFlagged.json.keptCount).toBe(1);

    const afterKeepAll = await api<WorkspaceStateResponse>("GET", `/projects/${project.id}/workspace-state`);
    expect(afterKeepAll.json.summary.counts).toMatchObject({ needsReview: 0, safeEdits: 0, done: 2 });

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

  it("supports deciding dialogue-pass calls and applying, plus approve/reject/reopen/unapprove changes", async () => {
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
});
