import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type Change } from "@scarlet/timeline";
import { ATTEMPT_HEADER, DEFAULT_TASK_MODELS, REVIEW_TASK_ID, TASK_HEADER, type AgentAvailability, type AgentHost, type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { handOff, handOffTypes, unavailableHandOffTypes } from "./taskModels.js";
import { startDecisionCheck } from "./learnings.js";
import { followUpInstruction, taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, cancelTask, completeTask, createTask } from "./tasks.js";
import { claimTask } from "./taskQueue.js";
import { finishRun, holdProjectEditing, interruptTask, recoverTasks } from "./taskRecovery.js";
import { assistantSkills, taskSkillContext } from "./skills.js";
import { createNote } from "./notes.js";

let dataDir: string;
let workspace: ScarletApp;
let ctx: Ctx;
const by = { type: "human", name: "Editor" } as const;
const graphics = (model: string, tuning: { effort?: string; serviceTier?: string } = {}) =>
  DEFAULT_TASK_MODELS.map(t => t.id === "motion-graphics" ? { ...t, model, ...tuning } : t);

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-task-models-"));
  workspace = createApp({ dataDir, skillsSeedDir: join(dataDir, "empty-seed"), env: {}, log: () => {} });
  ({ ctx } = workspace);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

function hostWith(agents: AgentAvailability[], seenAgo = 0): AgentHost {
  return ctx.repos.hosts.put({ id: "host", name: "Mac", userId: "user", platform: "darwin", online: true, agents,
    lastSeenAt: new Date(Date.now() - seenAgo).toISOString() });
}
function request(agent: "claude" | "gemini" = "claude", model?: string, tuning: { effort?: string; serviceTier?: string } = {}): Task {
  const project = ctx.repos.projects.insert(createProject("Interview"));
  // Made as the message box sends a new request: the editor's words as its instruction, with no separate message.
  return createTask(ctx, { projectId: project.id, kind: "edit", agent, model, ...tuning, instruction: "Tighten it and add a lower third for Ana at 0:05",
    context: { time: 5 }, createdBy: by });
}
function api(method: string, path: string, body: unknown, headers: Record<string, string>) {
  return workspace.app.request("/api" + path, { method, body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json", ...headers } });
}

it("starts every editor with Motion graphics left with the main model, so nothing is handed off", () => {
  expect(ctx.settings().taskModels).toEqual(DEFAULT_TASK_MODELS);
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  expect(handOffTypes(ctx, request())).toEqual([]);
  // The request's prompt says nothing of other models, and its run has no hand_off.
  expect(taskPrompt(ctx, request()).systemPrompt).not.toContain("Work the editor gives to other models");
});

it("keeps final review out of both hand-off lists and rejects direct hand-offs by name or id", async () => {
  const task = request();
  ctx.repos.settings.update({ taskModels: [{ id: REVIEW_TASK_ID, name: "Review", description: "", model: "gemini:reviewer" }] });
  for (const loggedIn of [true, false]) {
    hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn, models: ["reviewer"] }]);
    expect(handOffTypes(ctx, task)).toEqual([]);
    expect(unavailableHandOffTypes(ctx, task)).toEqual([]);
    for (const type of [REVIEW_TASK_ID, "Review"]) {
      await expect(handOff(ctx, task.id, { type, brief: "Check the video." }, 0)).rejects.toMatchObject({ code: "unknown_task_type" });
    }
  }
  expect(ctx.repos.tasks.select("kind = 'hand_off'")).toEqual([]);
});

it("hands off only kinds of work given to another model that is signed in now", () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  const claude = request("claude");
  expect(handOffTypes(ctx, claude)).toEqual([]);
  hostWith([{ id: "gemini", installed: true, models: ["gemini-3-pro"] }], 10 * 60_000);
  expect(handOffTypes(ctx, claude)).toEqual([]);
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  expect(handOffTypes(ctx, claude).map(t => [t.name, t.by])).toEqual([["Motion graphics", { agent: "gemini", model: "gemini-3-pro" }]]);
  // A request already on that model does the work itself.
  expect(handOffTypes(ctx, request("gemini", "gemini-3-pro"))).toEqual([]);
  const prompt = taskPrompt(ctx, claude).instruction;
  expect(prompt).toContain("# Work the editor gives to other models");
  // The prompt lists each kind, its model, and what counts as it so hand_off's tool schema stays static.
  expect(prompt).toContain("Motion graphics");
  expect(prompt).toContain("`hand_off`");
});

it("hands work to the chosen model while its assistant's list of models couldn't be read, and reports one its list leaves out", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro", { effort: "high" }) });
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn: true }]);
  const claude = claimTask(ctx, host, request("claude").id)!;
  expect(handOffTypes(ctx, claude).map(t => t.name)).toEqual(["Motion graphics"]);
  expect(unavailableHandOffTypes(ctx, claude)).toEqual([]);
  expect(await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0))
    .toMatchObject({ state: "working", by: { agent: "gemini", model: "gemini-3-pro" } });
  // Nothing says which efforts the model offers, so the run asks for none and the host can start it.
  const run = claimTask(ctx, host, undefined, [], undefined, ["gemini"]);
  expect(run).toMatchObject({ kind: "hand_off", model: "gemini-3-pro" });
  expect(run!.effort).toBeUndefined();

  const reported = () => [handOffTypes(ctx, claude).length, unavailableHandOffTypes(ctx, claude).map(t => t.name)];
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn: true, models: ["gemini-4-neon"] }]);
  expect(reported()).toEqual([0, ["Motion graphics"]]);
  // OpenCode is set up only once it lists a model.
  ctx.repos.settings.update({ taskModels: graphics("opencode:local/sample") });
  hostWith([{ id: "claude", installed: true }, { id: "opencode", installed: true }]);
  expect(reported()).toEqual([0, ["Motion graphics"]]);
});

it("gives a hand-off the selected image, previous answers, notes, review choice and target edit", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const project = ctx.repos.projects.insert(createProject("Interview"));
  for (const id of ["still_a", "still_b"]) {
    ctx.repos.projects.putMedia(project.id, { id, kind: "image", name: id + ".png", path: id + ".png", width: 1280, height: 720 }, "ready");
  }
  const { note } = await createNote(ctx, localUser(ctx), project.id, { time: 5, text: "Keep the title below the logo." });
  const selected = { time: 5, mediaIds: ["still_b"], reviewAllCuts: true, noteIds: [note.id], changeId: "chg_title", editIndex: 0 };
  const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Use this still for the title.", context: selected, createdBy: by });
  const asked = appendTaskEvent(ctx, claimTask(ctx, host, task.id)!, { type: "question", text: "Which colour?" }).task;
  const reply = appendTaskEvent(ctx, asked, { type: "answer", text: "Use bright teal." }).task;
  const parent = claimTask(ctx, host, reply.id)!;
  await handOff(ctx, parent.id, { type: "Motion graphics", brief: "Make the title." }, 0);
  const [run] = ctx.repos.tasks.select("kind = 'hand_off'");
  expect(run?.context).toMatchObject(selected);
  const prompt = taskPrompt(ctx, run!).instruction;
  expect(prompt).toContain('Project media referenced by the editor: "still_b.png"');
  expect(prompt).toContain("Use bright teal.");
  expect(prompt).toContain(note.text);
  expect(prompt).toContain("requested individual review");
  expect(prompt).toContain("Selected edit index: 0");
});

it("carries the editor’s original request and decisions into a specialist’s final review repair", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const project = ctx.repos.projects.insert(createProject("Interview"));
  const asked = "Keep the chart beside the speaker.";
  const answer = "Show it on the left.";
  const repair = createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", state: "running",
    createdBy: { type: "scarlet", name: "Scarlet" }, instruction: "Fix problems found in final review",
    context: { reviewRepair: { reviewId: "review", version: "reviewed", asked, answers: [{ question: "Which side?", answer }],
      findings: [{ start: 5, check: "The label is clipped." }] } } });
  await handOff(ctx, repair.id, { type: "Motion graphics", brief: "Fit the chart label." }, 0);
  const [run] = ctx.repos.tasks.select("kind = 'hand_off'");
  const prompt = taskPrompt(ctx, run!).instruction;
  expect(prompt).toContain(asked);
  expect(prompt).toContain(answer);
});

it("keeps a linked request’s origin when handing work off after the connection closes", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const parent = request();
  ctx.repos.tasks.put({ ...parent, context: { ...parent.context, fromLinkedComputer: true }, state: "running" });
  await handOff(ctx, parent.id, { type: "Motion graphics", brief: "Add a title" }, 0);
  expect(ctx.repos.tasks.select("kind = 'hand_off'")[0]?.context.fromLinkedComputer).toBe(true);
});

it("runs the hand-off beside the request with the editor's model, and its edits join the request with who made them", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"], modelLabels: { "gemini-3-pro": "Gemini 3 Pro" } }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  const brief = "Add a lower third reading “Ana Ruiz, Producer” from 5 s to 9 s.";
  // Claude Code sends the calls of one message together. The same brief twice is still one run.
  const [first, again] = await Promise.all([1, 2].map(() => handOff(ctx, claude.id, { type: "motion graphics", brief }, 0)));
  expect(first).toMatchObject({ state: "working", by: { agent: "gemini", model: "gemini-3-pro", label: "Gemini 3 Pro" } });
  expect(again).toEqual(first);
  const [run] = ctx.repos.tasks.select("kind = 'hand_off'");
  expect(run).toMatchObject({ agent: "gemini", model: "gemini-3-pro", instruction: brief,
    context: { checksTaskId: claude.id, threadId: claude.context.threadId, time: 5, handOff: { typeId: "motion-graphics", name: "Motion graphics", brief } } });
  // Asked again with the same kind and brief, the request waits on the run already at work.
  await handOff(ctx, claude.id, { type: "Motion graphics", brief }, 0);
  expect(ctx.repos.tasks.select("kind = 'hand_off'")).toHaveLength(1);
  // Its prompt is a request's, told it does one part for another model, with the editor's words.
  const prompt = taskPrompt(ctx, run!, { workDir: "/tmp/run" });
  expect(prompt.workspace).toBe(true);
  expect(prompt.systemPrompt).toContain("# You are doing one part of a request");
  expect(prompt.instruction).toContain("What the editor asked: \"Tighten it and add a lower third for Ana at 0:05\"");
  // It starts in a check slot while the request holds its own, and stays out of the project's conversation.
  const claimed = claimTask(ctx, host, undefined, [], undefined, ["gemini"]);
  expect(claimed?.id).toBe(run!.id);
  expect(((await (await workspace.app.request(`/api/projects/${claude.projectId}/tasks`, { headers: { Authorization: `Bearer ${accessToken(ctx)}` } })).json()) as { tasks: Task[] })
    .tasks.map(t => t.id)).toEqual([claude.id]);
  // What it saves is the request's, and says which model made it as the editor's kind of work.
  const saved = await api("POST", `/projects/${claude.projectId}/changes`, { intent: "requested", description: "Lower third for Ana",
    ops: [{ op: "addMarker", marker: { id: "m", time: 5, text: "Ana" } }] }, { [TASK_HEADER]: run!.id, [ATTEMPT_HEADER]: claimed!.startedAt! });
  expect(saved.status, await saved.clone().text()).toBe(201);
  const { change } = await saved.json() as { change: Change };
  expect(change).toMatchObject({ taskId: claude.id, threadId: claude.context.threadId,
    handedOff: { taskId: run!.id, name: "Motion graphics", agent: "gemini", model: "gemini-3-pro" } });
  expect(ctx.repos.tasks.get(claude.id)?.changeIds).toEqual([change.id]);
  completeTask(ctx, ctx.repos.tasks.get(run!.id)!, { state: "done", summary: `Saved ${change.id}: the lower third from 5 s to 9 s.` });
  expect(await handOff(ctx, claude.id, { handoffId: run!.id }, 0)).toEqual({ state: "done", handoffId: run!.id, summary: `Saved ${change.id}: the lower third from 5 s to 9 s.`,
    changeIds: [change.id], by: { agent: "gemini", model: "gemini-3-pro", label: "Gemini 3 Pro" } });
});

it("says plainly when the work is the request's own or its model isn't signed in, and stops a hand-off with its request", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  expect(await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0)).toMatchObject({ state: "unavailable" });
  await expect(handOff(ctx, claude.id, { type: "Color", brief: "Grade it" }, 0)).rejects.toThrow(/They have: Motion graphics/);
  ctx.repos.settings.update({ taskModels: graphics("codex:gpt-6.2-sol") });
  expect(await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("isn't signed in") });
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0);
  const [run] = ctx.repos.tasks.select("kind = 'hand_off'");
  cancelTask(ctx, ctx.repos.tasks.get(claude.id)!);
  expect(ctx.repos.tasks.get(run!.id)?.state).toBe("cancelled");
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])).toBeNull();
});

/** A hand-off at work, as its host claimed it, with one look at a frame its save asked for still waiting to start. */
async function handOffWithLook() {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const asked = request("claude");
  const claude = ctx.repos.tasks.put({ ...asked, context: { ...asked.context, message: asked.instruction } });
  claimTask(ctx, host, claude.id);
  await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0);
  const run = claimTask(ctx, host, undefined, [], undefined, ["gemini"])!;
  expect(run.kind).toBe("hand_off");
  const look = createTask(ctx, { projectId: run.projectId, kind: "area_check", agent: run.agent, model: run.model, instruction: "What viewers may see of screen.mov at 12 s",
    context: { checksTaskId: run.id, areaCheck: { mediaId: "med_screen", at: 12 } }, createdBy: run.createdBy });
  return { host, claude, run, look };
}

it("applies the saved check-in choice to the request and its graphics work", async () => {
  expect((await api("PATCH", "/settings", { checkIn: "less" }, {})).status).toBe(200);
  const { run } = await handOffWithLook();
  const parent = ctx.repos.tasks.get(run.context.checksTaskId!)!;
  for (const task of [parent, run]) {
    const { instruction } = taskPrompt(ctx, task);
    expect(instruction).toContain("A specific clip, image or post found to fill a request still goes to Needs review");
    expect(instruction).toContain("Other verified web visuals and routine layouts need no flag");
  }
});

it("uses the latest answer for a repeated brief without duplicating work or changing an explicit poll", async () => {
  const { host, claude, run } = await handOffWithLook();
  const ask = (brief: string) => handOff(ctx, claude.id, { type: "Motion graphics", brief }, 0);
  completeTask(ctx, run, { state: "done", summary: "Used the old logo." });
  expect(await ask(run.instruction)).toMatchObject({ state: "done", handoffId: run.id });
  await ask("Add a bumper");
  const active = claimTask(ctx, host, undefined, [], undefined, ["gemini"])!;
  const queued = await ask("Add closing credits");
  ctx.repos.projects.putMedia(claude.projectId, { id: "logo", kind: "image", name: "corrected.png", path: "corrected.png" }, "ready");
  appendTaskEvent(ctx, ctx.repos.tasks.get(claude.id)!, { type: "question", text: "Which logo?" });
  const answer = await api("POST", `/tasks/${claude.id}/answer`, { text: "Use the corrected logo.", mediaIds: ["logo"] }, {});
  expect(answer.status).toBe(200);
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");

  expect(await handOff(ctx, claude.id, { handoffId: run.id }, 0)).toMatchObject({ state: "done", summary: "Used the old logo." });
  expect(await ask("Add a bumper")).toMatchObject({ state: "working", handoffId: active.id });
  expect(ctx.repos.tasks.get(active.id)?.state).toBe("claimed");
  const revised = await ask(run.instruction);
  expect(revised.state).toBe("working");
  expect(await ask(run.instruction)).toEqual(revised);
  expect(await ask("Add closing credits")).toEqual(queued);
  const all = ctx.repos.tasks.select("kind = 'hand_off'");
  expect(all).toHaveLength(4);
  for (const child of all.filter(t => t.state === "queued")) {
    expect(child.context.mediaIds).toEqual(["logo"]);
    expect(taskPrompt(ctx, child).instruction).toContain("Use the corrected logo.");
  }
  const title = all.find(t => t.state === "queued" && t.instruction === run.instruction)!;
  completeTask(ctx, claimTask(ctx, host, title.id)!, { state: "done", summary: "Used the corrected logo." });
  expect(await ask(run.instruction)).toMatchObject({ state: "done", handoffId: title.id, summary: "Used the corrected logo." });
});

it("keeps the request open for all hand-offs, including their late saves, after the main model finishes", async () => {
  const { host, claude, run } = await handOffWithLook();
  await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a second title" }, 0);
  const second = ctx.repos.tasks.select("kind = 'hand_off' AND state = 'queued'")[0]!;
  const finish = () => finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Added both titles." });
  const pending = finish();
  expect(pending).toMatchObject({ state: "running", hostId: null });
  expect(finish().pendingHandOffs?.ids).toHaveLength(2);
  expect(interruptTask(ctx, claude.id).state).toBe("running");
  const late = await api("POST", `/tasks/${claude.id}/question`, { text: "Still there?", startedAt: pending.startedAt }, {});
  expect(await late.json()).toEqual({ waiting: false });
  const stale = await api("POST", `/projects/${claude.projectId}/hand-off?wait=0`, { taskId: claude.id, type: "Motion graphics", brief: "A late title" },
    { [TASK_HEADER]: claude.id, [ATTEMPT_HEADER]: pending.startedAt! });
  expect(stale.status).toBe(409);
  expect(ctx.repos.tasks.get(run.id)?.state).toBe("claimed");
  expect(ctx.repos.tasks.select("kind = 'watch_review_check'")).toHaveLength(0);
  const saved = await api("POST", `/projects/${claude.projectId}/changes`, { intent: "requested", description: "First title",
    ops: [{ op: "addMarker", marker: { id: "m", time: 5, text: "Ana" } }] }, { [TASK_HEADER]: run.id, [ATTEMPT_HEADER]: run.startedAt! });
  expect(saved.status, await saved.clone().text()).toBe(201);
  const { change } = await saved.json() as { change: Change };
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done" });
  expect(ctx.repos.tasks.get(claude.id)?.state).toBe("running");
  const last = claimTask(ctx, host, second.id)!;
  expect(last.state).toBe("claimed");
  completeTask(ctx, last, { state: "done" });
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "done", summary: "Added both titles.", changeIds: [change.id] });
  expect(ctx.repos.tasks.get(claude.id)?.pendingHandOffs).toBeUndefined();
});

it("waits through a hand-off reconnect and accepts the replacement worker's result", async () => {
  const { host, claude, run } = await handOffWithLook();
  completeTask(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Added the title." });
  const dropped = ctx.db.transaction(() => finishRun(ctx, run, {
    state: "failed", error: "There was a network issue connecting to the server, please try again.",
  }), "immediate")();
  const next = ctx.repos.tasks.get(dropped.retryTaskId!)!;
  expect(next.state).toBe("queued");
  recoverTasks(ctx, true);
  expect(ctx.repos.tasks.get(claude.id)?.state).toBe("running");
  ctx.repos.tasks.put({ ...next, retryAfter: undefined });
  const claimed = claimTask(ctx, host, next.id)!;
  completeTask(ctx, claimed, { state: "done" });
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "done", summary: "Added the title." });
});

it("cannot report success for an unfinished hand-off, even after recovery", async () => {
  const { claude, run } = await handOffWithLook();
  const pending = completeTask(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Added it." });
  expect(pending.state).toBe("running");
  ctx.repos.tasks.put({ ...run, state: "failed", error: "Render failed." });
  recoverTasks(ctx, true);
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "failed", interrupted: true, error: expect.stringContaining("delegated edit") });
});

/** A request in its own CLI session that stops with its hand-off still at work. */
async function stoppedToWait() {
  const made = await handOffWithLook();
  appendTaskEvent(ctx, ctx.repos.tasks.get(made.claude.id)!, { type: "log", text: "Session", data: { kind: "session", sessionId: "lead" } });
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(made.claude.id)!, session: { agent: "claude", id: "lead" } });
  const parked = finishRun(ctx, ctx.repos.tasks.get(made.claude.id)!, { state: "done", summary: "Cut the words. Titles are under way.", sessionId: "lead" });
  return { ...made, parked };
}

it("wakes the request once, in the session it stopped in, when the work it handed off has ended", async () => {
  const { host, claude, run, parked } = await stoppedToWait();
  // The host keeps the session's files.
  expect(parked).toMatchObject({ state: "running", hostId: null, sessionCarriesOn: true, session: { id: "lead" } });
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done", summary: "Added the title." });
  const woken = ctx.repos.tasks.get(claude.id)!;
  expect(woken).toMatchObject({ state: "queued", endedHandOffs: [run.id] });
  expect(woken.pendingHandOffs).toBeUndefined();
  const again = claimTask(ctx, host, claude.id)!;
  const prompt = taskPrompt(ctx, again);
  expect(prompt.resumeSession).toBe("lead");
  expect(prompt.instruction).toContain(`The work you handed off has ended: Motion graphics (handoffId ${run.id}).`);
  expect(prompt.instruction).not.toContain("Tighten it");
  expect(await handOff(ctx, claude.id, { handoffId: run.id }, 0)).toMatchObject({ state: "done", summary: "Added the title." });
  // Nothing is under way now, so its next ending is the request's.
  expect(finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Titles are in." })).toMatchObject({ state: "done", summary: "Titles are in." });
  expect(ctx.repos.tasks.get(claude.id)?.endedHandOffs).toBeUndefined();
});

it("wakes the request to do the rest itself when the work it handed off failed", async () => {
  const { claude, run } = await stoppedToWait();
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "failed", error: "Render failed." });
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "queued", endedHandOffs: [run.id] });
  expect(await handOff(ctx, claude.id, { handoffId: run.id }, 0)).toMatchObject({ state: "failed", error: "Render failed." });
});

it.each(["failed", "done"] as const)("tells the request about work that was %s while it was still busy, once", async state => {
  const { host, claude, run } = await handOffWithLook();
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(claude.id)!, session: { agent: "claude", id: "lead" } });
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, state === "failed" ? { state, error: "Render failed." } : { state, summary: "Added the title. The logo is missing." });
  const ended = finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Titles are on their way.", sessionId: "lead" });
  // The host keeps the session's files: the request goes on in it.
  expect(ended).toMatchObject({ state: "queued", hostId: null, endedHandOffs: [run.id], sessionCarriesOn: true });
  const again = claimTask(ctx, host, claude.id)!;
  expect(taskPrompt(ctx, again)).toMatchObject({ resumeSession: "lead", instruction: expect.stringContaining(`handoffId ${run.id}`) });
  appendTaskEvent(ctx, again, { type: "log", text: "Session", data: { kind: "init", sessionId: "lead" } });
  expect(ctx.repos.tasks.get(claude.id)?.sessionCarriesOn).toBeUndefined();
  // It was told, whether or not it asked for more.
  expect(finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Titles are in." })).toMatchObject({ state: "done", summary: "Titles are in." });
});

it("doesn't wake a request for work whose ending it already asked after", async () => {
  const { claude, run } = await handOffWithLook();
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(claude.id)!, session: { agent: "claude", id: "lead" } });
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "failed", error: "Render failed." });
  expect(await handOff(ctx, claude.id, { handoffId: run.id }, 0)).toMatchObject({ state: "failed" });
  expect(finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Made the titles myself." })).toMatchObject({ state: "done" });
});

it("names every hand-off it hasn't heard of when the last one ends", async () => {
  const { host, claude, run } = await handOffWithLook();
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(claude.id)!, session: { agent: "claude", id: "lead" } });
  const second = await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add an end card" }, 0) as { handoffId: string };
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "failed", error: "Render failed." });
  finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Under way.", sessionId: "lead" });
  completeTask(ctx, claimTask(ctx, host, second.handoffId)!, { state: "done", summary: "Added it." });
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "queued", endedHandOffs: [run.id, second.handoffId] });
});

it("tells a request that work it handed off was stopped with it when editing was paused", async () => {
  const { claude, run } = await stoppedToWait();
  holdProjectEditing(ctx, claude.projectId);
  const next = ctx.repos.tasks.get(ctx.repos.tasks.get(claude.id)!.retryTaskId!)!;
  expect(ctx.repos.tasks.get(run.id)?.state).toBe("cancelled");
  expect(taskPrompt(ctx, next).instruction).toContain(`Ended since: Motion graphics (handoffId ${run.id})`);
});

it("finishes a request that paused editing itself rather than leave it in the paused line", async () => {
  const { claude, run } = await stoppedToWait();
  holdProjectEditing(ctx, claude.projectId, { exceptTaskId: claude.id });
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done", summary: "Added the title." });
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "done" });
});

it("still tells a woken request what ended when Scarlet restarts before it heard", async () => {
  const { host, claude, run } = await stoppedToWait();
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done", summary: "Added the title." });
  claimTask(ctx, host, claude.id);
  interruptTask(ctx, claude.id);
  const next = ctx.repos.tasks.get(ctx.repos.tasks.get(claude.id)!.retryTaskId ?? claude.id)!;
  expect(next.state).toBe("queued");
  expect(taskPrompt(ctx, claimTask(ctx, host, next.id)!).instruction).toContain(`handoffId ${run.id}`);
});

it.each(["request first", "hand-off first"])("keeps the work it handed off through a restart, %s", async order => {
  const { host, claude, run } = await handOffWithLook();
  for (const [task, id] of [[claude, "lead"], [run, "titles"]] as const) {
    ctx.repos.tasks.put({ ...ctx.repos.tasks.get(task.id)!, state: "running", session: { agent: task.agent, id } });
  }
  for (const task of order === "request first" ? [claude, run] : [run, claude]) interruptTask(ctx, task.id);
  const lead = ctx.repos.tasks.get(ctx.repos.tasks.get(claude.id)!.retryTaskId!)!;
  const titles = ctx.repos.tasks.get(ctx.repos.tasks.get(run.id)!.retryTaskId!)!;
  expect(ctx.repos.tasks.get(run.id)?.state).toBe("failed");
  expect(titles).toMatchObject({ state: "queued", session: { id: "titles" }, context: { checksTaskId: lead.id } });
  const told = taskPrompt(ctx, claimTask(ctx, host, lead.id)!).instruction;
  expect(told).toContain(`Still at work on what you handed off: Motion graphics (handoffId ${titles.id}). Don't start it again.`);
  expect(claimTask(ctx, host, titles.id)?.state).toBe("claimed");
  completeTask(ctx, ctx.repos.tasks.get(titles.id)!, { state: "done", summary: "Added the title." });
  expect(await handOff(ctx, lead.id, { handoffId: titles.id }, 0)).toMatchObject({ state: "done", summary: "Added the title." });
});

it("keeps the work it handed off when Scarlet stopped without a word and finds both runs as it starts", async () => {
  const { claude, run } = await handOffWithLook();
  for (const [task, id] of [[claude, "lead"], [run, "titles"]] as const) {
    ctx.repos.tasks.put({ ...ctx.repos.tasks.get(task.id)!, state: "running", session: { agent: task.agent, id } });
    ctx.db.prepare("UPDATE tasks SET worker_pid = 2147483646, worker_seen_at = ? WHERE id = ?").run(new Date().toISOString(), task.id);
  }
  recoverTasks(ctx, true);
  const lead = ctx.repos.tasks.get(ctx.repos.tasks.get(claude.id)!.retryTaskId!)!;
  expect(ctx.repos.tasks.get(ctx.repos.tasks.get(run.id)!.retryTaskId!)).toMatchObject({ state: "queued", session: { id: "titles" }, context: { checksTaskId: lead.id } });
});

it("stops the work it handed off when the editor stops the request", async () => {
  const { claude, run } = await handOffWithLook();
  cancelTask(ctx, ctx.repos.tasks.get(claude.id)!);
  expect(ctx.repos.tasks.get(run.id)?.state).toBe("cancelled");
});

it("tells the request, and says nothing in the chat, when the model chosen for a kind of work stopped partway", async () => {
  const { claude, run } = await handOffWithLook();
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(run.id)!, state: "failed", error: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." });
  for (let i = 0; i < 2; i++) expect(await handOff(ctx, claude.id, { handoffId: run.id }, 0)).toMatchObject({ state: "failed", error: expect.stringContaining("code 400") });
  expect(ctx.repos.taskEvents.list(claude.id, "conversation").filter(e => e.data?.warning)).toEqual([]);
});

it("leaves no look at a frame waiting once the hand-off that asked for it finishes or is stopped", async () => {
  const done = await handOffWithLook();
  completeTask(ctx, ctx.repos.tasks.get(done.run.id)!, { state: "done", summary: "Added the title." });
  expect(ctx.repos.tasks.get(done.look.id)?.state).toBe("cancelled");
  const stopped = await handOffWithLook();
  cancelTask(ctx, ctx.repos.tasks.get(stopped.run.id)!);
  expect(ctx.repos.tasks.get(stopped.look.id)?.state).toBe("cancelled");
});

it("puts away, as the engine starts, a look or a listen left waiting for a run that is over, and leaves the rest", async () => {
  const { claude, run, look } = await handOffWithLook();
  // Left by an engine that didn't stop a hand-off's looks with it: the hand-off is done and its look still waits.
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(run.id)!, state: "done", finishedAt: new Date().toISOString() });
  const gone = createTask(ctx, { projectId: run.projectId, kind: "listen_check", agent: "gemini", instruction: "Listen", context: { checksTaskId: "task_gone" }, createdBy: by });
  // The request is still at work, so its own look waits its turn, and a learning check reads the editor's words whether or not their request is over.
  const live = createTask(ctx, { projectId: run.projectId, kind: "area_check", agent: "claude", instruction: "Look", context: { checksTaskId: claude.id, areaCheck: { mediaId: "med_screen", at: 400 } }, createdBy: by });
  const reading = createTask(ctx, { projectId: run.projectId, kind: "learning_check", agent: "claude", instruction: "Read", context: { checksTaskId: run.id }, createdBy: by });
  recoverTasks(ctx, true);
  expect(ctx.repos.tasks.get(look.id)?.state).toBe("cancelled");
  expect(ctx.repos.tasks.get(gone.id)?.state).toBe("cancelled");
  expect(ctx.repos.tasks.get(live.id)?.state).toBe("queued");
  expect(ctx.repos.tasks.get(reading.id)?.state).toBe("queued");
});

it("keeps a hand-off out of what the request's thread is told and out of whose model reads the editor's decisions", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const claude = request("claude", "opus");
  claimTask(ctx, host, claude.id);
  await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a lower third for Ana." }, 0);
  const run = claimTask(ctx, host, undefined, [], undefined, ["gemini"])!;
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done", summary: "Saved chg_1: the lower third." });
  completeTask(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Tightened it and added Ana's lower third." });
  // The editor's next words in the thread are told what they asked and what Scarlet replied, once.
  const told = followUpInstruction(ctx, claude.projectId, claude.id, "Make the lower third smaller");
  expect(told).toContain("- Asked: Tighten it and add a lower third for Ana at 0:05");
  expect(told).toContain("You replied: Tightened it and added Ana's lower third.");
  expect(told.match(/- Asked:/g)).toHaveLength(1);
  expect(told).not.toContain("Saved chg_1");
  // Their decisions are read for a rule on the chat's model, not the one a kind of work was handed to.
  ctx.repos.skills.put({ id: "skl_look", name: "look", description: "The look", content: "# Look", scope: "team", ownerId: null, projectId: null, agents: [], enabled: true, version: 1 });
  for (const check of ctx.repos.tasks.select("kind = 'learning_check' AND state = 'queued'")) cancelTask(ctx, check);
  expect(startDecisionCheck(ctx, claude.projectId, claude.id)).toMatchObject({ kind: "learning_check", agent: "claude", model: "opus", context: { checksTaskId: claude.id } });
});

it("stops a hand-off at work when the editor pauses editing while its request waits on their answer", async () => {
  const { claude, run, look } = await handOffWithLook();
  // The request heard its hand-off was still working, carried on, and asked the editor something.
  appendTaskEvent(ctx, ctx.repos.tasks.get(claude.id)!, { type: "question", text: "Which take of the intro?" } as never);
  expect(ctx.repos.tasks.get(claude.id)?.state).toBe("waiting_for_user");
  holdProjectEditing(ctx, claude.projectId);
  // Nothing edits the video while editing is paused. The request keeps its question, and hears the hand-off was stopped when it next asks.
  expect(ctx.repos.tasks.get(run.id)?.state).toBe("cancelled");
  expect(ctx.repos.tasks.get(look.id)?.state).toBe("cancelled");
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "waiting_for_user", question: "Which take of the intro?" });
  expect(await handOff(ctx, claude.id, { handoffId: run.id }, 0)).toMatchObject({ state: "failed", error: "The hand-off was stopped." });
});

it("logs a hand-off's end as the hand-off's, so its request reads as finished once", async () => {
  const { claude, run } = await handOffWithLook();
  // The app sends the editor's words as the request's message, and a hand-off is told them: its end is still its own.
  expect(run.context.message).toBe("Tighten it and add a lower third for Ana at 0:05");
  completeTask(ctx, ctx.repos.tasks.get(run.id)!, { state: "done", summary: "Added the title." });
  completeTask(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "Tightened it." });
  const log = ctx.repos.activity.select("project_id = ? AND (type LIKE 'request.%' OR type LIKE 'hand_off.%')", [claude.projectId], "created_at, rowid").map(a => [a.type, a.summary, a.data.taskId]);
  expect(log).toEqual([
    ["hand_off.done", "Gemini finished Motion graphics: “Add a title”", run.id],
    ["request.done", "Claude Code finished “Tighten it and add a lower third for Ana at 0:05”", claude.id],
  ]);
});

it("passes chosen thinking effort and speed tier to the hand-off task and hands off when effort differs from chat", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-4-neon", { effort: "xhigh", serviceTier: "fast" }) });
  const host = hostWith([
    { id: "claude", installed: true },
    {
      id: "gemini", installed: true, models: ["gemini-4-neon"], modelLabels: { "gemini-4-neon": "Gemini 4 Neon" },
      modelOptions: {
        "gemini-4-neon": {
          efforts: [{ id: "medium" }, { id: "high" }, { id: "xhigh" }],
          defaultEffort: "medium",
          speeds: [{ id: "fast" }],
        },
      },
    },
  ]);

  // Same model as chat, but at a different effort: still hands off to run at the task model's effort.
  const mediumChat = request("gemini", "gemini-4-neon", { effort: "medium" });
  expect(handOffTypes(ctx, mediumChat).map(t => [t.name, t.by])).toEqual([
    ["Motion graphics", { agent: "gemini", model: "gemini-4-neon", label: "Gemini 4 Neon", effort: "xhigh", serviceTier: "fast" }],
  ]);

  // Same model, effort, and speed tier as chat: does the work itself without handing off.
  expect(handOffTypes(ctx, request("gemini", "gemini-4-neon", { effort: "xhigh", serviceTier: "fast" }))).toEqual([]);

  expect(claimTask(ctx, host, mediumChat.id)?.state).toBe("claimed");
  const res = await handOff(ctx, mediumChat.id, { type: "Motion graphics", brief: "Add a callout card at 0:05." }, 0);
  expect(res).toMatchObject({ state: "working", by: { agent: "gemini", model: "gemini-4-neon", label: "Gemini 4 Neon", effort: "xhigh", serviceTier: "fast" } });
  const [run] = ctx.repos.tasks.select("kind = 'hand_off'");
  expect(run).toMatchObject({ agent: "gemini", model: "gemini-4-neon", effort: "xhigh", serviceTier: "fast" });
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])?.id).toBe(run!.id);
});

it("drops an unsupported saved effort so a hand-off never stalls waiting for a host capability", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro", { effort: "ultra" }) });
  const host = hostWith([
    { id: "claude", installed: true },
    {
      id: "gemini", installed: true, models: ["gemini-3-pro"],
      modelOptions: { "gemini-3-pro": { efforts: [{ id: "low" }, { id: "high" }], defaultEffort: "high", speeds: [] } },
    },
  ]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0);
  const [run] = ctx.repos.tasks.select("kind = 'hand_off'");
  expect(run?.effort).toBeUndefined();
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])?.id).toBe(run!.id);
});

it("defers only incidental stock workflows on a specialist hand-off and keeps the full style context", () => {
  const add = (name: string, content: string, stock = true) => ctx.repos.skills.put({
    id: "skl_" + name, name, description: name + " workflow", scope: "team", ownerId: null, projectId: null,
    content, enabled: true, version: 1, ...(stock ? { source: "bundled" } : { bundledName: name }),
  });
  const stock = add("sound", "Mix the microphones. Use @studio. " + "Sound rules. ".repeat(500));
  const own = add("my-rule", "The editor’s own rule.", false);
  const caller = add("research", "Find sources for /draw.");
  const draw = add("draw", "---\nruns: motion-graphics\n---\nCheck the picture with /geometry.");
  const base = add("geometry", "Look for intersections. Read /bounds.");
  const nested = add("bounds", "Measure every edge.");
  const required = add("foundation", "Always preserve this framing.");
  const named = add("requested", "Follow this when named in the brief.");
  const pinned = add("show", "---\nextends: foundation\n---\nFollow /my-rule. Use /sound, /research and /requested.");
  const parent = request();
  parent.context.skillIds = [pinned.id];
  const handoff: Task = { ...parent, kind: "hand_off", context: { ...parent.context,
    handOff: { typeId: "motion-graphics", name: "Animation", brief: "Follow /show. Draw the title with /requested." },
  } };
  const original = taskSkillContext(ctx, parent);
  expect(original.skills).toContainEqual(stock);
  const { skills, styleSkills } = taskSkillContext(ctx, handoff);
  for (const guide of [own, caller, draw, base, nested, required, named, pinned]) expect(skills).toContainEqual(guide);
  expect(skills.find(s => s.id === stock.id)?.content).toContain('skills_list with skillId "skl_sound"');
  expect(styleSkills).toEqual(assistantSkills(ctx.repos.skills.select("1=1", [], "name ASC"), [pinned.id, draw.id], true));
  const lookup = assistantSkills(ctx.repos.skills.select(), [pinned.id], false);
  expect(lookup).toContainEqual(stock);
  const prompt = taskPrompt(ctx, handoff).systemPrompt;
  expect(prompt).toContain("The editor’s own rule.");
  expect(prompt).toContain("Measure every edge.");
  expect(prompt).not.toContain("Mix the microphones.");
  handoff.context.skillIds = [pinned.id, stock.id];
  expect(taskSkillContext(ctx, handoff).skills).toContainEqual(stock);
  handoff.context.skillIds = [pinned.id];
  handoff.context.handOff!.typeId = "unknown";
  expect(taskSkillContext(ctx, handoff)).toEqual(original);
});

it.each([true, false])("includes guides named outside the workflow and their dependencies, pinned=%s", pinned => {
  const add = (name: string, content: string, enabled = true) => ctx.repos.skills.put({
    id: "skl_" + name, name, description: name, scope: "team", ownerId: null, projectId: null,
    content, enabled, version: 1, source: "bundled",
  });
  const parent = add("show", "---\non-request: labels\n---\nOnly when asked, /labels.");
  const specialist = add("draw", "---\nruns: pictures\nextends: base\n---\nDraw.");
  const base = add("base", "Use the grid.");
  const labels = add("labels", "Labels use /type.");
  const type = add("type", "Plain text.");
  const named = add("extra", "Follow @another-style.");
  add("off", "Disabled.", false);
  const task = request();
  const handoff: Task = { ...task, kind: "hand_off", context: {
    ...task.context, skillIds: pinned ? [parent.id] : undefined,
    handOff: { typeId: "pictures", name: "Pictures", brief: "Use /labels and /extra, skip /off." },
  } };
  const result = taskSkillContext(ctx, handoff);
  for (const guide of [specialist, base, labels, type, named]) expect(result.skills).toContainEqual(guide);
  expect(result.skills.map(s => s.name)).not.toContain("off");
  expect(result.skills.filter(s => s.id === labels.id)).toHaveLength(1);
  expect(result.styleSkills.map(s => s.id)).not.toContain(named.id);
  handoff.context.handOff!.typeId = "unlinked";
  expect(taskSkillContext(ctx, handoff).skills).toContainEqual(named);
});

it("includes the matching enabled motion-graphics skill in full on motion-graphics hand-offs", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro") });
  const host = hostWith([
    { id: "claude", installed: true },
    { id: "gemini", installed: true, models: ["gemini-3-pro"] },
  ]);
  const dialogueGuide = ctx.repos.skills.put({
    id: "skl_dp", name: "dialogue-pass", description: "Dialogue pass", scope: "team", ownerId: null, projectId: null,
    content: "---\nname: dialogue-pass\nruns: dialogue-pass\n---\nCut pauses and retakes.", enabled: true, version: 1,
    createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
  });
  const workflowSkill = ctx.repos.skills.put({
    id: "skl_workflow", name: "custom-talking-head", description: "Workflow", scope: "team", ownerId: null, projectId: null,
    content: "---\nname: custom-talking-head\n---\n1. Run /dialogue-pass.\n2. Edit the talking head video with visuals.", enabled: true, version: 1,
    createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
  });
  void dialogueGuide;
  // The skill names the kind of work it guides in its header, so it reaches the hand-off under any name of its own.
  ctx.repos.skills.put({
    id: "skl_mg", name: "my-graphics", description: "Motion graphics craft", scope: "team", ownerId: null, projectId: null,
    content: "---\nname: my-graphics\nruns: motion-graphics\n---\nNever ship a flat dark box or bare text-and-arrow card.", enabled: true, version: 1,
    createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
  });
  // A skill that only shares the kind's id as its name isn't one the hand-off carries.
  ctx.repos.skills.put({
    id: "skl_named", name: "motion-graphics", description: "Named like the kind", scope: "team", ownerId: null, projectId: null,
    content: "---\nname: motion-graphics\n---\nOnly named like the kind.", enabled: true, version: 1,
    createdAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z",
  });
  const project = ctx.repos.projects.insert(createProject("Talking Head"));
  const parentWithSkill = createTask(ctx, {
    projectId: project.id, kind: "edit", agent: "claude", instruction: "/custom-talking-head",
    context: { skillIds: [workflowSkill.id] }, createdBy: by,
  });
  expect(parentWithSkill.context.dialogueOperation).toBe("first-cut");
  const parentPrompt = taskPrompt(ctx, parentWithSkill, { workDir: "/tmp/parent1" });
  expect(parentPrompt.instruction).not.toContain("The editor chose a dialogue first cut.");
  expect(parentPrompt.instruction).toContain("This request uses /custom-talking-head, which includes a dialogue first cut alongside other work.");
  expect(claimTask(ctx, host, parentWithSkill.id)?.state).toBe("claimed");
  await handOff(ctx, parentWithSkill.id, { type: "Motion graphics", brief: "Build opening visuals" }, 0);
  const [runWithSkill] = ctx.repos.tasks.select("kind = 'hand_off'");
  const runPrompt = taskPrompt(ctx, runWithSkill!, { workDir: "/tmp/run1" });
  expect(runPrompt.systemPrompt).toContain("Edit the talking head video with visuals.");
  expect(runPrompt.systemPrompt).toContain("Never ship a flat dark box or bare text-and-arrow card.");
  expect(runPrompt.systemPrompt).not.toContain("Only named like the kind.");
  expect(runPrompt.instruction).not.toContain("dialogue first cut");
  expect(runPrompt.instruction).not.toContain("dialogue_check_repeats");

  // Even when the parent chose no explicit skillIds, the skill that guides the kind is expanded in full for the hand-off.
  const project2 = ctx.repos.projects.insert(createProject("Talking Head 2"));
  const parentNoSkill = createTask(ctx, {
    projectId: project2.id, kind: "edit", agent: "claude", instruction: "Add visuals",
    context: {}, createdBy: by,
  });
  expect(claimTask(ctx, host, parentNoSkill.id)?.state).toBe("claimed");
  await handOff(ctx, parentNoSkill.id, { type: "Motion graphics", brief: "Build market card" }, 0);
  const runs = ctx.repos.tasks.select("project_id = ? AND kind = 'hand_off'", [project2.id]);
  const promptNoSkill = taskPrompt(ctx, runs[0]!, { workDir: "/tmp/run2" }).systemPrompt;
  expect(promptNoSkill).toContain("Never ship a flat dark box or bare text-and-arrow card.");
});

it("releases a finished request and its queued follow-up if its unclaimed specialist signed out", async () => {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro"), learningChecks: false });
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-3-pro"] }]);
  const parent = claimTask(ctx, host, request().id)!;
  await handOff(ctx, parent.id, { type: "Motion graphics", brief: "Add the lower third" }, 0);
  const child = ctx.repos.tasks.select("kind = 'hand_off'")[0]!;
  const follow = createTask(ctx, { projectId: parent.projectId, agent: "claude", kind: "edit", instruction: "Add captions",
    context: { threadId: parent.id }, createdBy: by });
  completeTask(ctx, ctx.repos.tasks.get(parent.id)!, { state: "done", summary: "Added the title." });
  const next = () => claimTask(ctx, host, follow.id);
  expect(next()).toBeNull();
  // A host still scanning, a worker on another host and a busy slot must all keep a real hand-off alive.
  hostWith([]);
  recoverTasks(ctx, true);
  expect(ctx.repos.tasks.get(child.id)?.state).toBe("queued");
  hostWith([{ id: "gemini", installed: true, loggedIn: false }]);
  ctx.repos.hosts.put({ ...host, id: "other" });
  recoverTasks(ctx);
  expect(ctx.repos.tasks.get(child.id)?.state).toBe("queued");
  ctx.repos.hosts.put({ ...host, id: "other", lastSeenAt: new Date(Date.now() - 120_000).toISOString() });
  recoverTasks(ctx);
  expect(ctx.repos.tasks.get(child.id)?.state).toBe("cancelled");
  expect(ctx.repos.tasks.get(parent.id)).toMatchObject({ state: "failed", interrupted: true, error: expect.stringContaining("delegated edit") });
  expect(next()?.id).toBe(follow.id);
});

/** A request at work in its own CLI session whose hand-off is still waiting to start when its model signs out. */
async function signedOutBeforeStart(whileWaiting: (claude: Task) => void) {
  ctx.repos.settings.update({ taskModels: graphics("gemini:gemini-3-pro"), learningChecks: false });
  const agents = (loggedIn: boolean) => hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn, models: ["gemini-3-pro"] }]);
  const claude = claimTask(ctx, agents(true), request("claude").id)!;
  ctx.repos.tasks.put({ ...ctx.repos.tasks.get(claude.id)!, session: { agent: "claude", id: "lead" } });
  const { handoffId } = await handOff(ctx, claude.id, { type: "Motion graphics", brief: "Add a title" }, 0) as { handoffId: string };
  whileWaiting(ctx.repos.tasks.get(claude.id)!);
  let wakes = 0;
  ctx.bus.on("ws", e => { if (e.type === "task.updated" && e.task.id === claude.id && e.task.state === "queued") wakes++; });
  return { host: agents(false), claude, handoffId, wakes: () => wakes,
    notices: () => ctx.repos.taskEvents.list(claude.id, "conversation").filter(e => e.data?.warning === "model_unavailable").map(e => e.text) };
}
const SIGNED_OUT = { state: "unavailable", reason: "gemini-3-pro, the model the editor chose for Motion graphics, isn't signed in on this computer. " +
  "Tell the editor it isn't available instead of silently doing Motion graphics yourself." };

it("wakes a request once with why its hand-off never started when the model signed out meanwhile", async () => {
  const { host, claude, handoffId, wakes, notices } = await signedOutBeforeStart(run => finishRun(ctx, run, { state: "done", summary: "Titles are under way.", sessionId: "lead" }));
  recoverTasks(ctx);
  expect(ctx.repos.tasks.get(claude.id)).toMatchObject({ state: "queued", endedHandOffs: [handoffId] });
  expect(notices()).toEqual(["gemini-3-pro (Motion graphics) isn’t signed in on this computer."]);
  recoverTasks(ctx);
  expect(taskPrompt(ctx, claimTask(ctx, host, claude.id)!)).toMatchObject({ resumeSession: "lead", instruction: expect.stringContaining(`handoffId ${handoffId}`) });
  for (let i = 0; i < 2; i++) expect(await handOff(ctx, claude.id, { handoffId }, 0)).toEqual(SIGNED_OUT);
  expect(finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "The titles need Gemini." })).toMatchObject({ state: "done", summary: "The titles need Gemini." });
  recoverTasks(ctx);
  expect(ctx.repos.tasks.get(claude.id)?.state).toBe("done");
  expect(wakes()).toBe(1);
  expect(notices()).toHaveLength(1);
});

it("doesn't wake a request for a hand-off it was already told couldn't start", async () => {
  const { claude, handoffId, wakes, notices } = await signedOutBeforeStart(() => {});
  expect(await handOff(ctx, claude.id, { handoffId }, 0)).toEqual(SIGNED_OUT);
  expect(finishRun(ctx, ctx.repos.tasks.get(claude.id)!, { state: "done", summary: "The titles need Gemini.", sessionId: "lead" })).toMatchObject({ state: "done" });
  recoverTasks(ctx);
  expect(ctx.repos.tasks.get(claude.id)?.state).toBe("done");
  expect(wakes()).toBe(0);
  expect(notices()).toEqual(["gemini-3-pro (Motion graphics) isn’t signed in on this computer."]);
});

it("avoids host reads when all task models are 'same' and shares one read across handOffTypes and GET /tasks/:taskId", async () => {
  const options = {
    efforts: [{ id: "low" }, { id: "medium" }, { id: "high" }],
    speeds: [{ id: "standard" }],
    defaultEffort: "medium",
    defaultSpeed: "standard",
  };
  hostWith([
    { id: "claude", installed: true, loggedIn: true, models: ["sample-claude"], modelLabels: { "sample-claude": "Sample Claude" }, modelOptions: { "sample-claude": options } },
    { id: "gemini", installed: true, loggedIn: true, models: ["sample-gemini"], modelLabels: { "sample-gemini": "Sample Gemini" }, modelOptions: { "sample-gemini": { ...options, inputModalities: ["text", "audio", "video", "image"] } } },
    { id: "codex", installed: true, loggedIn: true, models: ["sample-codex"], modelLabels: { "sample-codex": "Sample Codex" }, modelOptions: { "sample-codex": options } },
  ]);
  const task = request("claude", "sample-claude", { effort: "medium" });
  const selectSpy = vi.spyOn(ctx.repos.hosts, "select");

  // Default "same" entries never inspect hosts.
  expect(handOffTypes(ctx, task)).toEqual([]);
  expect(selectSpy).toHaveBeenCalledTimes(0);

  // Non-edit tasks also never inspect hosts even on GET /tasks/:taskId.
  const transcribe = createTask(ctx, { projectId: task.projectId, kind: "transcribe", agent: "claude", instruction: "Transcribe", context: {}, createdBy: by });
  const headers = { Authorization: `Bearer ${accessToken(ctx)}` };
  expect((await workspace.app.request(`/api/tasks/${transcribe.id}?events=none`, { headers })).status).toBe(200);
  expect(selectSpy).toHaveBeenCalledTimes(0);

  // Multiple non-"same" entries (including same model with different effort) read hosts once.
  ctx.repos.settings.update({
    listening: "gemini:sample-gemini",
    watching: "gemini:sample-gemini",
    imageGeneration: "gemini:sample-gemini",
    taskModels: [
      { id: "titles", name: "Titles", description: "Titles", model: "gemini:sample-gemini", effort: "high" },
      { id: "graphics", name: "Graphics", description: "Graphics", model: "codex:sample-codex", effort: "high" },
      { id: "deep-pass", name: "Deep pass", description: "Deep", model: "claude:sample-claude", effort: "high" },
      { id: "same-pass", name: "Same pass", description: "Same", model: "claude:sample-claude", effort: "medium" },
      { id: "default-pass", name: "Default", description: "Default", model: "same" },
    ],
  });
  const offered = handOffTypes(ctx, task);
  expect(offered.map(t => t.id)).toEqual(["titles", "graphics", "deep-pass"]);
  expect(selectSpy).toHaveBeenCalledTimes(1);

  // GET /tasks/:taskId shares one read across listenerFor, watcherFor, imageGeneratorFor, and handOffTypes.
  selectSpy.mockClear();
  const res = await workspace.app.request(`/api/tasks/${task.id}?events=none`, { headers });
  expect(res.status).toBe(200);
  const body = await res.json() as { listener?: unknown; watcher?: unknown; imageGenerator?: unknown; taskModels?: Array<{ id: string }> };
  expect(body.listener).toBeTruthy();
  expect(body.watcher).toBeTruthy();
  expect(body.imageGenerator).toBeTruthy();
  expect(body.taskModels?.map(t => t.id)).toEqual(["titles", "graphics", "deep-pass"]);
  expect(selectSpy).toHaveBeenCalledTimes(1);

  // Subsequent request observes updated offline status instead of caching across requests.
  hostWith([], 120_000);
  selectSpy.mockClear();
  const res2 = await workspace.app.request(`/api/tasks/${task.id}?events=none`, { headers });
  expect(res2.status).toBe(200);
  const body2 = await res2.json() as { listener?: unknown; watcher?: unknown; imageGenerator?: unknown; taskModels?: unknown[] };
  expect(body2.listener).toBeUndefined();
  expect(body2.watcher).toBeUndefined();
  expect(body2.imageGenerator).toBeUndefined();
  expect(body2.taskModels).toBeUndefined();
  expect(selectSpy).toHaveBeenCalledTimes(1);
});
