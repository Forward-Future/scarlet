import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, Transform } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, CLOSING_LEFTOVERS_MOST, REVIEW_TASK_ID, StyleGuideRecord, type AgentAvailability, type ClosingLeftover, type Task } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { flagEdit, keepEdits, proposeChange, rejectChange, submitDialogueCuts } from "./changes.js";
import * as pictureCuts from "./pictureCuts.js";
import { hostTaskPrompt, taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, cancelTask, completeTask, createTask, saveTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { reviewScope, pictureOverview, visualReviewContext } from "./betweenVisuals.js";
import { createSkill, taskSkillContext } from "./skills.js";
import { createStyleGuide, resolvePromptStyleGuides } from "./styleGuides.js";
import { independentReview, requestReview, skillRead, styleRead, warmWatchReviewChecks, watchReviewCheckContext } from "./watchReviewCheck.js";

let app: ScarletApp;
let directory: string;
let projectId: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-watch-review-"));
  app = createApp({ dataDir: directory, env: {}, log: () => {} });
  projectId = app.ctx.repos.projects.insert(createProject("Demo")).id;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!);
const checks = () => app.ctx.repos.tasks.select("kind = 'watch_review_check'", [], "rowid");
const reviewRepairs = () => app.ctx.repos.tasks.select("project_id = ? AND kind = 'edit'", [projectId]).filter(t => t.context.reviewRepair);
const makeEdit = (dialogueOperation?: Task["context"]["dialogueOperation"]) => createTask(app.ctx, {
  projectId, kind: "edit", agent: "codex", instruction: "Add B-roll and polish",
  context: { dialogueOperation },
  createdBy: { type: "human", name: "Editor" }, state: "running",
});
// A host completes its run inside one transaction.
const done = (task: Task, summary: string) =>
  app.ctx.db.transaction(() => completeTask(app.ctx, app.ctx.repos.tasks.get(task.id)!, { state: "done", summary }), "immediate")();

function setupEditWithWatch(watchType: "edit" | "source" | "none" = "edit", dialogueOperation?: Task["context"]["dialogueOperation"]) {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "card", name: "card.mov", path: "card.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  const task = makeEdit(dialogueOperation);
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Assemble base", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 60 } }],
    timelineEdits: [{ label: "Base footage", range: { start: 0, end: 60 } }],
  });
  const graphicChange = proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Added chart card", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
      { op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "card", timelineIn: 10, sourceIn: 0, sourceOut: 10 } },
    ],
    timelineEdits: [{ label: "Chart card", range: { start: 10, end: 20 } }],
  }).change;
  const watchedVersion = head().version;
  if (watchType !== "none") {
    const watch = createTask(ctx, {
      projectId, kind: "listen_check", agent: "gemini", instruction: "Watch the edit",
      context: {
        checksTaskId: task.id,
        watchCheck: watchType === "edit"
          ? { version: watchedVersion, from: 0, to: 60, question: "Anything look off?" }
          : { mediaId: "cam", from: 0, to: 30, question: "What is on screen?" },
      },
      createdBy: task.createdBy, state: "running",
    });
    appendTaskEvent(ctx, watch, { type: "log", text: "", data: { kind: "helper_delivery", ...watch.context.watchCheck, video: true, audio: true } });
    done(watch, "SEEN\nAt 14 s the chart card clips the top row, and at 55 s the ending cuts off abruptly.");
  }
  return { task, graphicChange, watchedVersion };
}

function leaveFindings(task: Task, left: ClosingLeftover[]) {
  saveTask(app.ctx, { ...app.ctx.repos.tasks.get(task.id)!, repeatAudit: { version: head().version, checkedAt: new Date().toISOString(), remaining: left.length, returns: 0, left } });
}
const LEFT: ClosingLeftover[] = [
  { id: "join-12-in", kind: "join", start: 11.5, end: 12.5, what: "A word sounds cut off at the cut: “ma”" },
  { id: "rp1", kind: "repeat", start: 30, end: 33, what: "Plays twice: “we strongly support”" },
  { id: "sil1", kind: "silence", start: 40, end: 42, what: "2.0 s with no words" },
];

function reviewNotes() {
  const flags = app.ctx.repos.changes.select("project_id = ?", [projectId]).flatMap(c => c.flags ?? []).map(f => f.check);
  const todos = head().markers.filter(m => m.kind === "todo").map(m => m.text);
  return [...flags, ...todos];
}

const reviewOf = (task: Task) => requestReview(app.ctx, app.ctx.repos.tasks.get(task.id)!, head().version, "Does the chart explain the narration?");

it("does not start reviews, repairs or marker writes on completion, even with a watch and unresolved readings", () => {
  const { task } = setupEditWithWatch();
  leaveFindings(task, LEFT);
  const before = head();
  done(task, "Done");
  expect(checks()).toEqual([]);
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([]);
  expect(head()).toEqual(before);
  expect(() => reviewOf(task)).toThrow(/active/);
});

it("hears of a doubt about any part of an edit saved in parts, until the editor keeps the edit", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const save = (id: string, at: number, label: string) => proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: label, skipRender: true, reviewGroup: "cards",
    ops: [{ op: "addClip", trackId: "v2", clip: { id, kind: "media", mediaId: "card", timelineIn: at, sourceIn: 0, sourceOut: 5 } }], timelineEdits: [{ label, range: { start: at, end: at + 5 } }] }).change;
  const table = save("table", 25, "Table card"), total = save("total", 35, "Total card");
  const review = reviewOf(task);
  const listed = () => watchReviewCheckContext(ctx, review).appliedEdits.filter(e => [table.id, total.id].includes(e.changeId)).map(e => [e.changeId, e.needsReview, e.checks]);
  const flag = (changeId: string, check: string) => { flagEdit(ctx, projectId, task, { changeId, spot: 0, check }); return ctx.repos.changes.get(changeId)!.flags!.at(-1)!.at; };
  expect(listed()).toEqual([[table.id, false, undefined]]);
  flag(table.id, "Is the header cropped?");
  const recheck = flag(total.id, "Is this the right total?");
  expect(listed()).toEqual([[table.id, true, ["Is the header cropped?", "Is this the right total?"]]]);
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ changeId: total.id, spot: 0, recheck }] });
  expect(listed()).toEqual([[table.id, false, undefined]]);
  flag(table.id, "Is the header too small?");
  expect(listed()).toEqual([[table.id, true, ["Is the header too small?"]]]);
  // On Less the reviewer hears what that Keep accepted, about either part.
  ctx.repos.settings.update({ checkIn: "less" });
  expect(watchReviewCheckContext(ctx, review).appliedEdits.find(e => e.changeId === table.id)).toMatchObject({ checks: ["Is the header too small?"],
    keptChecks: ["Is the header cropped?", "Is this the right total?"] });
});

it("on Less, tells the reviewer which concerns the editor already kept without hiding new problems", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task, graphicChange } = setupEditWithWatch("none");
  const edit = { changeId: graphicChange.id, spot: 0 };
  const check = "Did you want this card here?";
  flagEdit(ctx, projectId, task, { ...edit, check });
  const recheck = ctx.repos.changes.get(edit.changeId)!.flags![0]!.at;
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ ...edit, recheck }] });
  const review = reviewOf(task);
  const listed = watchReviewCheckContext(ctx, review).appliedEdits.find(e => e.changeId === edit.changeId);
  expect(listed).toMatchObject({ needsReview: false, keptChecks: [check] });
  done(review, JSON.stringify([{ ...edit, start: 12, end: 15, check: "The inset hides the total." },
    { start: 40, end: 41, check: "A word plays twice." }]));
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([check]);
});

// The dialogue ledger locates this regression by its original scenario name. The lead now handles the fix itself.
it("replaces ‘queues one repair for missed dialogue’ with direct correction and only the editor’s actual choice", async () => {
  const { ctx } = app;
  const { task, watchedVersion, graphicChange } = setupEditWithWatch("none");
  const choice = "Which sponsor should go here?";
  const answer = JSON.stringify([
    { start: 5, end: 6, check: "An abandoned syllable plays before the sentence." },
    { start: 12, end: 14, changeId: graphicChange.id, spot: 0, check: "The chart title is cropped." },
    { start: 25, end: 26, check: choice, needsInput: true },
  ]);
  const check = requestReview(ctx, task, watchedVersion, "How do the interview and chart play?");
  done(check, answer);
  await expect(independentReview(ctx, task, { reviewId: check.id }, 0, new AbortController().signal))
    .resolves.toMatchObject({ state: "done", version: watchedVersion, answer });
  expect(reviewNotes()).toEqual([]);
  expect(head().version).toBe(watchedVersion);
  // The model determines the actual boundaries inside the observation.
  const result = submitDialogueCuts(ctx, localUser(ctx), projectId, {
    fromVersion: watchedVersion, taskId: task.id, description: "Removed a false start",
    cuts: [{ start: 5, end: 5.4, review: false, kind: "retake", reason: "The sentence starts again." }],
  });
  expect(result.changes).toMatchObject([{ state: "approved", autoApplied: true, taskId: task.id }]);
  expect(head().tracks[0]!.clips[1]).toMatchObject({ sourceIn: 5.4 });
  const picture = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Fitted the title and marked the missing sponsor", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.95 } },
      { op: "addMarker", marker: { id: "sponsor", kind: "todo", time: 24.6, text: choice, resolved: false } }],
  });
  expect(picture.change).toMatchObject({ state: "approved", autoApplied: true, taskId: task.id });
  done(task, "Corrected the dialogue and chart.");
  expect(checks()).toHaveLength(1);
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([choice]);
});

it("returns only a requested review and confirmed playback, with no project writes", async () => {
  const { ctx } = app;
  const { task, watchedVersion: version } = setupEditWithWatch();
  const startedAt = new Date().toISOString();
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, startedAt });
  const post = (args: object, at = startedAt) => app.app.request(`/api/projects/${projectId}/independent-review?wait=0`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json",
      [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: at }, body: JSON.stringify({ taskId: task.id, ...args }),
  });
  const question = "Is the chart clear?";
  expect((await post({ version, question }, "old")).status).toBe(409);
  expect((await post({ version: "wrong", question })).status).toBe(409);
  expect((await post({ version, question: "  " })).status).toBe(400);
  expect(checks()).toHaveLength(0);
  const response = await post({ version, question });
  expect(response.status).toBe(200);
  const check = checks()[0]!;
  const reviewId = check.id;
  expect(await response.json()).toEqual({ state: "working", reviewId, version });
  expect(await (await post({ version, question })).json()).toMatchObject({ reviewId });
  expect(checks()).toHaveLength(1);
  expect(watchReviewCheckContext(ctx, check)).toMatchObject({ question, version, final: { scope: [{ start: 0, end: 60 }] } });
  expect(taskPrompt(ctx, check).systemPrompt).toContain("read-only");
  expect((await post({ reviewId: task.id })).status).toBe(400);
  await expect(independentReview(ctx, makeEdit(), { reviewId }, 0, new AbortController().signal)).rejects.toThrow(/this request/);
  appendTaskEvent(ctx, check, { type: "log", text: "", data: { kind: "edit_heard", version: "earlier", confirmed: true, from: 4, to: 6 } });
  appendTaskEvent(ctx, check, { type: "log", text: "", data: { kind: "edit_heard", version, confirmed: true, from: 2, to: 3 } });
  const answer = '[{"start":10,"check":"Shorten the hold","needsInput":true}]';
  done(check, answer);
  expect(await (await post({ reviewId })).json()).toEqual({ state: "done", version, reviewId, answer, playback: [{ from: 2, to: 3, heard: true, watched: false }] });
  expect(head().version).toBe(version);
  expect(reviewNotes()).toEqual([]);
  expect(reviewRepairs()).toEqual([]);
  expect(ctx.repos.tasks.get(task.id)?.state).toBe("running");
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Trim", skipRender: true,
    ops: [{ op: "rippleDelete", start: 1, end: 2 }] });
  expect(await (await post({ reviewId })).json()).toEqual({ state: "stale", version, reviewId, head: head().version });
  expect(reviewRepairs()).toEqual([]);
});

it("bounds a dialogue-only review to the mark and stops it when the edit changes", async () => {
  setupEditWithWatch("none");
  const task = makeEdit("local-pauses");
  const version = head().version;
  saveTask(app.ctx, { ...task, context: { ...task.context, markedRange: { start: 31, end: 37, version } } });
  const check = reviewOf(task);
  expect(watchReviewCheckContext(app.ctx, check).final?.scope).toEqual([{ start: 31, end: 37 }]);
  // A separate edit lands while the reviewer works.
  proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: makeEdit().id, intent: "requested", description: "Trim", skipRender: true,
    ops: [{ op: "rippleDelete", start: 32, end: 33 }] });
  await expect(independentReview(app.ctx, task, { reviewId: check.id }, 0, new AbortController().signal))
    .resolves.toMatchObject({ state: "stale", version });
  expect(app.ctx.repos.tasks.get(check.id)?.state).toBe("cancelled");
});

it("says a review of an older version is stale however often it is asked after, not that the editor skipped it", async () => {
  const { task } = setupEditWithWatch("none");
  const { id: reviewId, context: { version } } = reviewOf(task);
  proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: task.id, intent: "requested", description: "Trim", skipRender: true,
    ops: [{ op: "rippleDelete", start: 1, end: 2 }] });
  for (let i = 0; i < 2; i++) await expect(independentReview(app.ctx, task, { reviewId }, 0, new AbortController().signal))
    .resolves.toEqual({ state: "stale", reviewId, version, head: head().version });
});

it("ends a review whose model signs out before it starts with why, and waits while that model may only be away", async () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const host = (agents: AgentAvailability[], id = "host", seenAgo = 0) => ctx.repos.hosts.put({ id, userId: "editor", name: id, platform: "test", online: true,
    lastSeenAt: new Date(Date.now() - seenAgo).toISOString(), agents });
  const watcher = (loggedIn: boolean): AgentAvailability[] => [{ id: task.agent, installed: true }, { id: "gemini", installed: true, loggedIn, models: ["sample-model"],
    modelOptions: { "sample-model": { efforts: [], speeds: [], inputModalities: ["video"] } } }];
  host(watcher(true));
  ctx.repos.settings.update({ watching: "gemini:sample-model" });
  const { id: reviewId, agent } = reviewOf(task);
  expect(agent).toBe("gemini");
  const ask = () => independentReview(ctx, ctx.repos.tasks.get(task.id)!, { reviewId }, 0, new AbortController().signal);
  const notices = () => ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning === "model_unavailable");
  // Busy, not checked in lately, still finding out what is signed in, or signed in on another computer.
  for (const away of [() => {}, () => host(watcher(true), "host", 120_000), () => host([]), () => { host(watcher(false)); host(watcher(true), "other"); }]) {
    away();
    await expect(ask()).resolves.toMatchObject({ state: "working" });
  }
  expect(notices()).toEqual([]);
  host(watcher(true), "other", 120_000);
  const error = "Gemini is signed out, so Vision (sample-model) can’t run.";
  // Asked after again, it gives the same reason: the editor skipped nothing.
  for (let i = 0; i < 2; i++) await expect(ask()).resolves.toEqual({ state: "failed", reviewId, version: head().version, error });
  expect(ctx.repos.tasks.get(reviewId)?.state).toBe("cancelled");
  expect(notices()).toEqual([expect.objectContaining({ text: error, data: expect.objectContaining({ role: "vision" }) })]);
  // The same question asked afresh goes to a model that can answer it.
  expect(reviewOf(task)).toMatchObject({ state: "queued", agent: task.agent });
  expect(notices()).toHaveLength(1);
});

it("retires pending and completed reviews when the editor answers without changing the version", async () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const before = reviewOf(task);
  done(before, "Keep it.");
  const pending = requestReview(ctx, task, head().version, "Check timing.");
  const answer = (text: string) => {
    const waiting = appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, { type: "question", text: "Keep this chart?" }).task;
    const queued = appendTaskEvent(ctx, waiting, { type: "answer", text }).task;
    saveTask(ctx, { ...queued, state: "running" });
  };
  answer("Use the new chart instead.");
  for (const review of [before, pending]) {
    await expect(independentReview(ctx, task, { reviewId: review.id }, 0, new AbortController().signal))
      .resolves.toMatchObject({ state: "failed", error: expect.stringContaining("editor answered") });
  }
  expect(ctx.repos.tasks.get(pending.id)?.state).toBe("cancelled");
  const fresh = reviewOf(task);
  expect(fresh.id).not.toBe(before.id);
  expect(watchReviewCheckContext(ctx, fresh).answers?.at(-1)?.answer).toBe("Use the new chart instead.");
  expect(reviewOf(task).id).toBe(fresh.id);
  answer("Keep the original.");
  expect(reviewOf(task).id).not.toBe(fresh.id);
  expect(ctx.repos.tasks.get(fresh.id)?.state).toBe("cancelled");
});

it("only replaces a review that returned no answer when the lead asks again", async () => {
  const { task } = setupEditWithWatch("none");
  const check = reviewOf(task);
  done(check, "");
  await expect(independentReview(app.ctx, task, { reviewId: check.id }, 0, new AbortController().signal))
    .resolves.toMatchObject({ state: "failed", error: "The reviewer returned no answer." });
  expect(checks()).toHaveLength(1);
  const replacement = reviewOf(task);
  expect(replacement.id).not.toBe(check.id);
  expect(reviewOf(task).id).toBe(replacement.id);
});

it("does not retry a failed review, and stops a pending review when its parent finishes", async () => {
  const { task } = setupEditWithWatch();
  const failed = reviewOf(task);
  completeTask(app.ctx, failed, { state: "failed", error: "Review timed out" });
  expect(checks()).toHaveLength(1);
  await expect(independentReview(app.ctx, task, { reviewId: failed.id }, 0, new AbortController().signal))
    .resolves.toMatchObject({ state: "failed", error: "Review timed out" });
  const next = reviewOf(task);
  done(task, "Done");
  expect(app.ctx.repos.tasks.get(next.id)?.state).toBe("cancelled");
  expect(reviewRepairs()).toEqual([]);
});

it.each(["edit", "review"] as const)("serves playback between history reads for a %s prompt without changing its contents", async kind => {
  const { task } = setupEditWithWatch("none");
  reviewOf(task);
  const next = kind === "edit" ? makeEdit() : checks()[0]!;
  let served = false;
  setImmediate(() => { served = true; });
  const prompt = await hostTaskPrompt(app.ctx, next);
  expect(served).toBe(true);
  expect(prompt).toEqual(taskPrompt(app.ctx, next));
});

const review = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "same" };

it.each([true, false])("ignores a legacy stored Review override (loggedIn=%s) and picks the reviewer automatically without warning", loggedIn => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  const lead = { agent: "gemini" as const, model: "gemini-fixture", effort: "medium", fast: true };
  ctx.options.env!.SCARLET_AGENT_CAPS = JSON.stringify({ audioFiles: true, videoFiles: true });
  saveTask(ctx, { ...task, ...lead });
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: "gemini", installed: true, loggedIn, model: "reviewer",
      modelLabels: { reviewer: "Legacy Reviewer" } }] });
  ctx.repos.settings.update({ watching: "off", taskModels: [{ ...review, model: "gemini:reviewer", effort: "high" }] });
  reviewOf(task);
  reviewOf(task);
  expect(checks()).toEqual([expect.objectContaining({ agent: "gemini", model: "gemini-fixture", effort: "medium" })]);
  expect(ctx.repos.tasks.get(task.id)).toMatchObject(lead);
  const warnings = ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning === "model_unavailable");
  expect(warnings).toEqual([]);
});

it("starts a requested review even when the selected Vision model is unavailable", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: "gemini", installed: true, loggedIn: false, model: "gemini-fixture" }] });
  ctx.repos.settings.update({ watching: "gemini:gemini-fixture" });
  reviewOf(task);
  expect(checks()).toEqual([expect.objectContaining({ agent: task.agent })]);
  const warnings = ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning === "model_unavailable");
  expect(warnings.map(e => e.data?.role)).toEqual(["vision"]);
});

it("does not record a Vision warning when watching stays automatic and Gemini is signed out", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [
      { id: task.agent, installed: true, loggedIn: true, model: "sample-model" },
      { id: "gemini", installed: true, loggedIn: false, model: "sample-watcher" },
    ] });
  ctx.repos.settings.update({ watching: "auto" });
  reviewOf(task);
  expect(checks()).toEqual([expect.objectContaining({ agent: task.agent })]);
  const warnings = ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning === "model_unavailable");
  expect(warnings).toEqual([]);
});

it.each([false, true])("uses the selected Vision options for independent review (saved default: %s)", saved => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: task.agent, installed: true, model: "first",
      modelOptions: { first: { efforts: [{ id: "a" }], speeds: [{ id: "b" }], inputModalities: ["video"] } } }] });
  const options = { effort: "a", serviceTier: "b" };
  ctx.repos.settings.update({ watching: { model: `${task.agent}:first`, ...options }, taskModels: saved ? [review] : [] });
  reviewOf(task);
  expect(checks()[0]).toMatchObject({ model: "first", ...options });
});

it("reads only edit watch-throughs, not a watch of a raw recording", () => {
  reviewOf(setupEditWithWatch("source").task);
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({ finalReview: true, watchCheckIds: [] }) })]);
});

it("gives no final review to a request Scarlet made itself, or one that changed nothing", () => {
  const own = createTask(app.ctx, { projectId, kind: "edit", agent: "codex", instruction: "Recheck", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  done(own, "Done");
  done(makeEdit(), "Nothing to change.");
  expect(checks()).toHaveLength(0);
});

it("hands the review each graphic it plays and where a hand-off asked for one the style doesn't have", () => {
  const { task } = setupEditWithWatch("none");
  createTask(app.ctx, {
    projectId, kind: "hand_off", agent: "gemini", instruction: "Build the cards. Use gfx_mb_split with Matt in the left 62% for the NSA advisory. Keep stats.",
    context: { checksTaskId: task.id }, createdBy: { type: "scarlet", name: "Scarlet" }, state: "done",
  });
  app.ctx.repos.projects.putMedia(projectId, { id: "screen", name: "screen.mov", path: "screen.mov", kind: "video", duration: 600, hasAudio: false }, "ready");
  reviewOf(task);
  const final = watchReviewCheckContext(app.ctx, checks()[0]!).final!;
  expect(final.graphics).toEqual([{ start: 10, end: 20, name: "card" }]);
  expect(final.askedOffStyle).toEqual([{ graphic: "gfx_mb_split", asked: ["Use gfx_mb_split with Matt in the left 62% for the NSA advisory."] }]);
  // A screen recording the edit doesn't play is still one whose outline the review reads.
  expect(final.recordings).toEqual(expect.arrayContaining([expect.objectContaining({ mediaId: "screen", plays: false }), expect.objectContaining({ mediaId: "cam", plays: true })]));
});

it("tells the review which stretches are the editor's own saved shots, without scheduling a repair", () => {
  const { ctx } = app, at = new Date().toISOString();
  const { task } = setupEditWithWatch("none");
  ctx.repos.styleGuides.put(StyleGuideRecord.parse({ id: "sg_house", name: "house", description: "", instructions: "", assets: [], createdAt: at, updatedAt: at, createdBy: { type: "human", name: "Editor" },
    shots: [{ id: "shot_side", name: "Me beside a card", when: "a post beside me", duration: 10, canvas: { width: 1920, height: 1080 }, createdAt: at, updatedAt: at,
      layers: [{ plays: "camera", transform: { x: -0.18, scale: 1.18 } }] }] }));
  const frame = (clipId: string, id: string) => ({ op: "updateClip" as const, clipId, patch: { transform: Transform.parse({ x: -0.18, scale: 1.18 }), shot: { id, layer: 0, recording: true } } });
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Set the card shot", skipRender: true, ops: [
    { op: "splitClip", clipId: "raw", at: 10, newClipId: "side" }, { op: "splitClip", clipId: "side", at: 16, newClipId: "side2" }, { op: "splitClip", clipId: "side2", at: 20, newClipId: "after" },
    // One laid through a cut is one stretch. One since taken out of the styles is no choice of theirs.
    frame("side", "shot_side"), frame("side2", "shot_side"), frame("after", "shot_gone")] });
  const check = reviewOf(task), told = watchReviewCheckContext(ctx, check).final!;
  expect(told.savedShots).toEqual([{ start: 10, end: 20, name: "Me beside a card", when: "a post beside me" }]);
  done(check, JSON.stringify([{ start: 12, end: 18, check: "The card is too tall and meets your mic." }]));
  expect(reviewRepairs()).toEqual([]);
});

it.each(["none", "first-cut"] as const)("reads the original picture rows, words and moves after a later save (dialogue: %s)", async dialogueOperation => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none", dialogueOperation);
  const words = [6, 12, 21, 38, 55].map(start => ({ start, end: start + 1, text: "at " + start }));
  ctx.repos.transcripts.put({ id: "words", projectId, mediaId: "cam", segments: [{ id: "s", start: 6, end: 56, words, text: "" }] });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Move in and back", skipRender: true,
    ops: [
      { op: "splitClip", clipId: "raw", at: 30, newClipId: "camera" },
      { op: "updateClip", clipId: "camera", patch: { keyframes: [
        { time: 0, transform: {}, ease: "linear" }, { time: 1, transform: { scale: 1.2 }, ease: "linear" },
        { time: 10, transform: { scale: 1.2 }, ease: "linear" }, { time: 12, transform: {}, ease: "linear" },
      ] } },
    ],
  });
  reviewOf(task);
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBe(true);
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBe(true);
  expect(taskPrompt(ctx, check).systemPrompt).toContain("read-only");
  const later = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: later.id, intent: "requested", description: "Add another card", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "other", kind: "media", mediaId: "card", timelineIn: 23, sourceIn: 0, sourceOut: 3 } }],
  });
  expect(head().version).not.toBe(check.context.version);
  const get = (id: string) => app.app.request("/api/projects/" + projectId + "/tasks/" + id + "/picture-review",
    { headers: { Authorization: "Bearer " + accessToken(ctx) } });
  expect((await get(later.id)).status).toBe(400);
  const response = await get(check.id);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    version: check.context.version,
    moves: [
      { from: { at: 30, scale: 1 }, to: { at: 31, scale: 1.2 } },
      { from: { at: 40, scale: 1.2 }, to: { at: 42, scale: 1 } },
    ],
    rows: [
      { kind: "graphic", start: 10, end: 20, before: { transcript: "at 6" }, transcript: "at 12", wordTimes: [[12, 13, "at 12"]] },
      { kind: "camera", start: 30, end: 60, before: { transcript: "at 21" }, transcript: "at 38 at 55" },
    ],
  });
});

it("keeps a dialogue-only first cut out of picture review even when a previous request's card plays at the join", () => {
  const { ctx } = app;
  setupEditWithWatch("none");
  const task = makeEdit("first-cut");
  const result = submitDialogueCuts(ctx, localUser(ctx), projectId, {
    fromVersion: head().version, taskId: task.id, description: "Remove a false start",
    cuts: [{ start: 9.5, end: 10, review: false, kind: "retake", reason: "The speaker restarts." }],
  });
  expect(result.changes).toMatchObject([{ state: "approved" }]);
  reviewOf(task);
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.graphics).toContainEqual(expect.objectContaining({ name: "card" }));
  expect(check.context.pictureReview).toBeUndefined();
  expect(final.pictureReview).toBeUndefined();
  expect(taskPrompt(ctx, check).systemPrompt).not.toContain("overviewPage");
});

it("does not treat a first cut syncing a paired camera and shifting existing pictures as a visual pass", () => {
  const { ctx } = app;
  setupEditWithWatch("none");
  const task = makeEdit("first-cut");
  ctx.repos.projects.putMedia(projectId, { id: "inset", name: "camera.mp4", path: "camera.mp4", kind: "video", duration: 62, hasAudio: true }, "ready");
  const pair = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: pair.id, intent: "requested", description: "Pair camera with screen", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "speaker", kind: "media", mediaId: "inset", timelineIn: 0, sourceIn: 0, sourceOut: 9 } }],
  });
  const { change } = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Sync speech and close the gap", skipRender: true,
    ops: [
      { op: "updateClip", clipId: "speaker", patch: { sourceIn: 0.2, sourceOut: 9.2, volume: 0 } },
      { op: "moveClip", clipId: "g1", timelineIn: 9 },
    ],
  });
  expect(change.state).toBe("approved");
  reviewOf(task);
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBeUndefined();
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBeUndefined();
});

/** The first cut saved in one go: the whole video, with no steps to read what it placed from. */
function saveWholeVideo(task: Task, layer: { name: string; clip: { id: string; mediaId: string; timelineIn: number; sourceOut: number } }, firstCut?: boolean) {
  const { ctx } = app, tl = emptyTimeline(projectId);
  const track = (id: string, name: string, { timelineIn, ...clip }: typeof layer.clip) =>
    ({ id, kind: "video" as const, name, muted: false, hidden: false, clips: [makeMediaClip(clip.mediaId, 0, clip.sourceOut, timelineIn, { id: clip.id })] });
  tl.tracks = [track("v1", "Video", { id: "raw", mediaId: "cam", timelineIn: 0, sourceOut: 60 }), track("v2", layer.name, layer.clip), ...tl.tracks.filter(t => t.kind !== "video")];
  const { change } = proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Assembled the talk", skipRender: true, firstCut, timeline: tl,
    timelineEdits: [{ label: "The talk", range: { start: 0, end: 60 } }, { label: layer.name, range: { start: layer.clip.timelineIn, end: layer.clip.timelineIn + layer.clip.sourceOut } }] });
  expect(change).toMatchObject({ state: "approved" });
  expect(change.ops).toBeUndefined();
}

it("looks at the pictures of a first cut saved as one whole video on request", () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "card", name: "card.mov", path: "card.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  const task = makeEdit("first-cut");
  saveWholeVideo(task, { name: "Graphics", clip: { id: "g1", mediaId: "card", timelineIn: 10, sourceOut: 10 } });
  reviewOf(task);
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBe(true);
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBe(true);
  expect(taskPrompt(ctx, check).systemPrompt).toContain("read-only");
  done(check, JSON.stringify([{ start: 10, end: 20, check: "The old card lingers.", picture: "The card names a different source." }]));
  expect(reviewRepairs()).toEqual([]);
});

it.each([
  ["moves a picture", { g1: { timelineIn: 12 } }, true],
  ["leaves the pictures be", { raw: { volume: 0.5 } }, undefined],
] as const)("looks at the pictures after a later save of the whole video only when it %s", (what, patches, looks) => {
  const { ctx } = app;
  reviewOf(setupEditWithWatch("none").task);
  const task = makeEdit(), tl = head();
  const tracks = tl.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, ...(patches as Record<string, object>)[c.id] })) }));
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Saved the video", skipRender: true,
    timeline: { ...tl, tracks }, timelineEdits: [{ label: what, range: { start: 10, end: 22 } }] });
  reviewOf(task);
  expect(checks()[1]!.context.pictureReview).toBe(looks);
});

it("keeps the first cut Scarlet assembles with a synced second camera out of picture review", () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "screen.mp4", path: "screen.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "inset", name: "camera.mp4", path: "camera.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  const task = makeEdit("first-cut");
  saveWholeVideo(task, { name: "Camera", clip: { id: "speaker", mediaId: "inset", timelineIn: 0, sourceOut: 60 } }, true);
  reviewOf(task);
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBeUndefined();
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBeUndefined();
});

it("samples a composed stack once, without crossing a selection gap or including a disabled layer", () => {
  const { ctx } = app;
  const { task, graphicChange } = setupEditWithWatch("none");
  const project = ctx.repos.projects.get(projectId)!, tl = head(), layer = tl.tracks.find(t => t.id === "v2")!;
  const card = layer.clips[0]!;
  layer.clips.push({ ...card, id: "stack" }, { ...card, id: "hidden", timelineIn: 24, enabled: false });
  const ranges = [{ start: 8, end: 13 }, { start: 17, end: 32 }];
  const measure = (owner: Task) => pictureOverview(ctx, project, tl, owner, [graphicChange], ranges, () => tl);
  const { rows } = measure(task);
  expect(rows).toMatchObject([
    { start: 10, end: 13, before: { start: 8, end: 10 } },
    { start: 17, end: 20, after: { start: 20, end: 32 } },
  ]);
  expect(rows[0]!.framing.at(-1)!.at).toBeLessThan(13);
  expect(rows[1]!.framing[0]!.at).toBe(17);
  expect(measure({ ...task, context: { dialogueOperation: "local-pauses" } }).rows).toHaveLength(0);
  layer.clips.push({ ...card, id: "inner", timelineIn: 11, sourceOut: 1 });
  expect(measure(task).rows.map(r => [r.start, r.end])).toEqual([[10, 13], [11, 12], [17, 20]]);
});

it.each(["none", "first-cut"] as const)("passes only warning counts for graphics playing in the visual review (dialogue: %s)", dialogueOperation => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none", dialogueOperation);
  const graphic = { source: "graphics/design/index.html", graphicId: "chart",
    readabilityWarnings: ["private-capture.png renders with small text", "a second capture has closely spaced text"] };
  ctx.repos.projects.putMedia(projectId, { ...ctx.repos.projects.getMedia("card")!, graphic }, "ready");
  const clip = { kind: "media" as const, mediaId: "card", sourceIn: 0, sourceOut: 2 };
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Arrange chart", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v2", clip: { ...clip, id: "disabled", timelineIn: 24, enabled: false } },
      { op: "addClip", trackId: "v2", clip: { ...clip, id: "clear", timelineIn: 28, opacity: 0 } },
      { op: "addClip", trackId: "v2", clip: { ...clip, id: "second", timelineIn: 32 } },
    ],
  });
  reviewOf(task);
  const check = checks()[0]!;
  expect(watchReviewCheckContext(ctx, check).final!.graphics).toEqual([
    { start: 10, end: 20, name: "card", fromStyle: "chart", readabilityWarningCount: 2 },
    { start: 32, end: 34, name: "card", fromStyle: "chart", readabilityWarningCount: 2 },
  ]);
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).not.toContain("private-capture.png");
  expect(prompt.instruction).toContain("readabilityWarningCount");
});

it("keeps a request narrowed to local pauses out of picture review even after a picture was placed", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const saved = ctx.repos.tasks.get(task.id)!;
  saveTask(ctx, { ...saved, context: { ...saved.context, dialogueOperation: "local-pauses" } });
  reviewOf(task);
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBeUndefined();
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBeUndefined();
  expect(taskPrompt(ctx, check).systemPrompt).not.toMatch(/overviewPage|readabilityWarningCount/);
});

it("keeps the chart warning when the mark ends on a frame that rounds down to milliseconds", () => {
  const { ctx } = app;
  setupEditWithWatch("none");
  const task = makeEdit();
  const end = 30 + 1 / 30;
  saveTask(ctx, { ...task, context: { ...task.context, markedRange: { start: 29, end, version: head().version } } });
  ctx.repos.projects.putMedia(projectId, { ...ctx.repos.projects.getMedia("card")!,
    graphic: { source: "graphics/design/index.html", readabilityWarnings: ["numbers on axis"] } }, "ready");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Show plot", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "plot", kind: "media", mediaId: "card", timelineIn: 29, sourceIn: 0, sourceOut: end - 29 } }],
  });
  reviewOf(task);
  const final = watchReviewCheckContext(ctx, checks()[0]!).final!;
  expect(final.scope).toEqual([{ start: 29, end: 30.033 }]);
  expect(final.graphics).toEqual([{ start: 29, end: 30.033, name: "card", readabilityWarningCount: 1 }]);
});

it("checks a replacement graphic and excludes a neighbor starting on the rounded-up out frame", () => {
  const { ctx } = app;
  const { task: previous } = setupEditWithWatch("none");
  const end = 30 + 2 / 30;
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: previous.id, intent: "requested", description: "Neighboring graphic", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "outside", kind: "media", mediaId: "card", timelineIn: end, sourceIn: 0, sourceOut: 4 } }],
  });
  ctx.repos.projects.putMedia(projectId, { ...ctx.repos.projects.getMedia("card")!, id: "revision", name: "revised.mov",
    graphic: { source: "graphics/design/index.html", readabilityWarnings: ["small numbers"] } }, "ready");
  const task = makeEdit();
  saveTask(ctx, { ...task, context: { ...task.context, markedRange: { start: 1, end, version: head().version } } });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Replace the original chart", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { mediaId: "revision" } }],
    timelineEdits: [{ label: "Chart revision", range: { start: 10, end: 20 } }],
  });
  reviewOf(task);
  const final = watchReviewCheckContext(ctx, checks()[0]!).final!;
  expect(final.scope).toEqual([{ start: 1, end: 30.067 }]);
  expect(final.graphics).toEqual([{ start: 10, end: 20, name: "revised", readabilityWarningCount: 1 }]);
});

it("checks a single placed graphic without transcript text, leaving a later audio review unchanged", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { ...ctx.repos.projects.getMedia("card")!,
    graphic: { source: "graphics/design/index.html", readabilityWarnings: ["small text"] } }, "ready");
  reviewOf(task);
  const card = { start: 10, end: 20, name: "card" };
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.graphics).toEqual([{ ...card, readabilityWarningCount: 1 }]);
  const audio = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: audio.id, intent: "requested", description: "Lower volume", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.5 } }],
  });
  reviewOf(audio);
  const check = checks().find(t => t.context.checksTaskId === audio.id)!;
  expect(watchReviewCheckContext(ctx, check).final!.graphics).toEqual([card]);
  expect(taskPrompt(ctx, check).systemPrompt).not.toContain("readabilityWarningCount");
});

it("keeps timing revisions inside the original mark even when the card moved outside it", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  reviewOf(task);
  const later = makeEdit();
  saveTask(ctx, { ...later, context: { ...later.context, markedRange: { start: 10, end: 20, version: head().version } } });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: later.id, intent: "requested", description: "Move card", skipRender: true,
    ops: [{ op: "moveClip", clipId: "g1", timelineIn: 21 }],
  });
  reviewOf(later);
  const check = checks().find(t => t.context.checksTaskId === later.id)!;
  expect(check.context.pictureReview).toBe(true);
  expect(watchReviewCheckContext(ctx, check).final!.scope).toEqual([{ start: 10, end: 20 }]);
  done(check, JSON.stringify([{ start: 23, check: "Change the card." }, { start: 24, needsInput: true, check: "Which label?" }]));
  expect(reviewRepairs()).toHaveLength(0);
  expect(head().markers).toHaveLength(0);
});

it("warms and lists video B-roll overlays in scope for frame-level boundary review while skipping primary camera", async () => {
  const { ctx } = app;
  const warm = vi.spyOn(pictureCuts, "warmTimelinePictureCuts").mockResolvedValue();
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "broll1", name: "demo_clip.mp4", path: "demo_clip.mp4", kind: "video", duration: 14, fps: 24000 / 1001, hasAudio: true }, "ready");
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add B-roll clip", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "broll_1", kind: "media", mediaId: "broll1", sourceIn: 0, sourceOut: 10, timelineIn: 12, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "cam_pip", kind: "media", mediaId: "cam", sourceIn: 22, sourceOut: 26, timelineIn: 22, volume: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "transparent", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 2, timelineIn: 23, opacity: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "next", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 4, timelineIn: 28 } },
    ],
  });
  reviewOf(task);
  expect(warm).not.toHaveBeenCalled();
  const final = watchReviewCheckContext(ctx, checks()[0]!).final!;
  expect(final.broll).toEqual([{ start: 12, end: 22, name: "demo_clip" }]);
  await warmWatchReviewChecks(ctx, checks()[0]!, 0);
  expect(warm).toHaveBeenCalledOnce();
  expect(warm.mock.calls[0]![3]).toEqual({ waitMs: 0, scope: final.scope });
  // The B-roll overlaps the first card. Neither a transparent insert nor the same camera fills the gap.
  expect(final.betweenVisuals).toEqual({ total: 1, passages: [{ start: 22, end: 28 }] });
});

it("hands the final reviewer the first spoken claim between visuals and a static reframe on the return", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const words = [
    { start: 19, end: 20, text: "covered" }, { start: 20, end: 21, text: "The first test doubled yield." },
    { start: 34, end: 35, text: "Next comparison" }, { start: 36, end: 37, text: "covered" },
  ];
  ctx.repos.transcripts.put({ id: "words", projectId, mediaId: "cam", segments: [{ id: "s", start: 19, end: 37, words, text: "" }] });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Add the source and comparison", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v2", clip: { id: "source", kind: "media", mediaId: "card", timelineIn: 30, sourceIn: 0, sourceOut: 4 } },
      { op: "addClip", trackId: "v2", clip: { id: "comparison", kind: "media", mediaId: "card", timelineIn: 36, sourceIn: 0, sourceOut: 6 } },
      { op: "splitClip", clipId: "raw", at: 36, newClipId: "beside" },
      { op: "updateClip", clipId: "beside", patch: { transform: Transform.parse({ x: 0.12 }) } },
    ],
  });
  reviewOf(task);
  const check = checks()[0]!;
  expect(watchReviewCheckContext(ctx, check).final!.betweenVisuals).toEqual({ total: 2, passages: [
    { start: 20, end: 30, transcript: "The first test doubled yield." },
    { start: 34, end: 36, transcript: "Next comparison", baseFramingCutAtEnd: true },
  ] });
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain("The first test doubled yield.");
  expect(prompt.systemPrompt).toContain("independent review");
});

it("gives the reviewer the camera composition around a spoken aside and the ending under the previous card", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const words = [
    { start: 9, end: 10, text: "before" }, { start: 17, end: 18, text: "result" },
    { start: 19, end: 20, text: "consequences" }, { start: 20, end: 21, text: "aside" },
  ];
  ctx.repos.transcripts.put({ id: "spoken", projectId, mediaId: "cam", segments: [{ id: "s", start: 9, end: 21, words, text: "" }] });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Compare the pictures", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v2", clip: { id: "second", kind: "media", mediaId: "card", timelineIn: 23, sourceIn: 0, sourceOut: 6 } },
      { op: "splitClip", clipId: "raw", at: 20, newClipId: "middle" },
      { op: "splitClip", clipId: "middle", at: 23, newClipId: "last" },
      { op: "updateClip", clipId: "raw", patch: { transform: Transform.parse({ cropRight: 0.2 }) } },
      { op: "updateClip", clipId: "last", patch: { transform: Transform.parse({ cropLeft: 0.25 }) } },
    ],
  });
  reviewOf(task);
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.betweenVisuals?.passages).toMatchObject([{
    start: 20, end: 23, transcript: "aside", baseFramingCutAtStart: true, baseFramingCutAtEnd: true,
    baseFraming: { before: { cropRight: 0.2 }, first: { cropRight: 0 }, last: { cropLeft: 0 }, after: { cropLeft: 0.25 } },
  }]);
  expect(final.graphicEndings).toEqual([{ start: 10, end: 20, lastWords: "result consequences" }]);
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain("result consequences");
  expect(prompt.instruction).toContain("graphicEndings");
  expect(prompt.systemPrompt).not.toContain("recordingSplices");
});

it.each(["none", "first-cut"] as const)("reviews omissions between visuals only inside the mark (dialogue: %s)", dialogueOperation => {
  const { ctx } = app;
  setupEditWithWatch("none");
  const task = makeEdit(dialogueOperation);
  saveTask(ctx, { ...task, context: { ...task.context, markedRange: { start: 21, end: 55, version: head().version } } });
  const words = [{ start: 34, end: 35, text: "The company disagreed." }];
  ctx.repos.transcripts.put({ id: "words", projectId, mediaId: "cam", segments: [{ id: "s", start: 34, end: 35, words, text: "" }] });
  for (const at of [22, 47]) {
    proposeChange(ctx, localUser(ctx), projectId, {
      taskId: task.id, intent: "requested", description: "Show an exhibit", skipRender: true,
      ops: [{ op: "addClip", trackId: "v2", clip: { id: "exhibit" + at, kind: "media", mediaId: "card", timelineIn: at, sourceIn: 0, sourceOut: 3 } }],
      timelineEdits: [{ label: "Exhibit", range: { start: at, end: at + 3 } }],
    });
  }
  reviewOf(task);
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.scope).toEqual([{ start: 21, end: 55 }]);
  expect(final.betweenVisuals?.passages).toEqual([{ start: 25, end: 47, transcript: "The company disagreed." }]);
  done(check, "The reply is missing.");
  expect(head().markers).toEqual([]);
  expect(reviewRepairs()).toEqual([]);
});

it("pairs the shot after a reading with the move into the next visual, even across a long introduction", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Introduce the diagram", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v2", clip: { id: "diagram", kind: "media", mediaId: "card", timelineIn: 26.5, sourceIn: 0, sourceOut: 6 } },
      { op: "splitClip", clipId: "raw", at: 26.5, newClipId: "next" },
      { op: "updateClip", clipId: "next", patch: { keyframes: [
        { time: 0, transform: {}, ease: "easeOut" },
        { time: 0.75, transform: { x: 0.1, scale: 1.25 }, ease: "linear" },
        { time: 3, transform: { x: 0.1, scale: 1.25 }, ease: "linear" },
        { time: 4, transform: {}, ease: "linear" },
      ] } },
    ],
  });
  reviewOf(task);
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.betweenVisuals?.passages).toMatchObject([{
    start: 20, end: 26.5, lastBaseMove: {
      atReturn: { at: 20, x: 0, scale: 1 }, from: { at: 26.5, x: 0, scale: 1 }, to: { at: 27.25, x: 0.1, scale: 1.25 },
    },
  }]);
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain('"lastBaseMove"');
});

it("interpolates a move at the return and last reviewed frame, skipping mask-only keys and holds", () => {
  const { ctx } = app;
  const { task, graphicChange } = setupEditWithWatch("none");
  const tl = head(), picture = tl.tracks.find(t => t.id === "v2")!, base = tl.tracks.find(t => t.id === "v1")!.clips[0]!;
  picture.clips.push({ ...picture.clips[0]!, id: "second", timelineIn: 25 });
  if (base.kind !== "media") throw new Error("Expected camera");
  base.keyframes = [
    { time: 18, transform: {}, ease: "easeIn" },
    { time: 23, transform: {}, mask: { progress: 0.5 }, ease: "linear" },
    { time: 30, transform: { scale: 1.9 }, ease: "linear" },
  ];
  const project = ctx.repos.projects.get(projectId)!;
  const measure = (mark: number, review: number) => visualReviewContext(ctx, project, tl,
    { ...task, context: { markedRange: { start: 20, end: mark } } }, [graphicChange],
    [{ start: 10, end: review }], () => tl, new Set(["cam"]))?.betweenVisuals?.passages[0]?.lastBaseMove;
  const limit = 26 + 1 / project.settings.fps;
  expect(measure(60, limit)).toMatchObject({
    atReturn: { at: 20, scale: 1.025 }, from: { at: 20, scale: 1.025 }, to: { at: 26, scale: 1.4 },
  });
  expect(measure(limit, 60)).toEqual(measure(60, limit));
  expect(measure(25, 60)).toBeUndefined();
  base.keyframes[0]!.ease = "hold";
  expect(measure(60, 60)).toBeUndefined();
});

it("shows the words under a lone graphic only inside the requested, audible review scope", () => {
  const { ctx } = app;
  const { task, graphicChange } = setupEditWithWatch("none");
  const words = [{ start: 13, end: 14, text: "outside" }, { start: 18, end: 19, text: "inside" }];
  ctx.repos.transcripts.put({ id: "spoken", projectId, mediaId: "cam", segments: [{ id: "s", start: 13, end: 19, words, text: "" }] });
  const tl = head();
  const measure = (end = 21) => visualReviewContext(ctx, ctx.repos.projects.get(projectId)!, tl,
    { ...task, context: { markedRange: { start: 14, end } } }, [graphicChange], [{ start: 16, end: 60 }], () => tl, new Set(["cam"]));
  expect(measure()).toEqual({ graphicEndings: [{ start: 16, end: 20, lastWords: "inside" }] });
  expect(measure(19)?.graphicEndings).toBeUndefined();
  tl.tracks.find(t => t.id === "v1")!.muted = true;
  expect(measure()?.graphicEndings).toBeUndefined();
});

it("locates a skip inside a continuous recording even when no gap in coverage is visible", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { id: "recording", name: "page.mp4", path: "page.mp4", kind: "video", duration: 20, fps: 30, hasAudio: false }, "ready");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Show the page", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v2", clip: { id: "one", kind: "media", mediaId: "recording", timelineIn: 20, sourceIn: 0, sourceOut: 4, volume: 0 } },
      { op: "addClip", trackId: "v2", clip: { id: "two", kind: "media", mediaId: "recording", timelineIn: 24, sourceIn: 9, sourceOut: 14, volume: 0 } },
    ],
  });
  reviewOf(task);
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.betweenVisuals).toBeUndefined();
  expect(final.recordingSplices).toEqual({ total: 1, joins: [{ at: 24, mediaId: "recording", fromSource: 4, toSource: 9 }] });
  expect(taskPrompt(ctx, check).instruction).toContain("fromSource");
});

it("reviews the exact source selection when its placement plays backwards", () => {
  const { task } = setupEditWithWatch("none");
  const tl = head();
  const camera = tl.tracks.find(t => t.id === "v1")!.clips[0]!;
  if (camera.kind !== "media") throw new Error("Expected a camera clip");
  camera.reverse = true;
  const markedRange = { mediaId: "cam", start: 42, end: 48 };
  expect(reviewScope(tl, { ...task, context: { markedRange } }, () => tl)).toEqual([{ start: 12, end: 18 }]);
});

it("keeps evidence within both the marked passage and the review, even with existing graphics", () => {
  const { ctx } = app;
  const { task, graphicChange } = setupEditWithWatch("none");
  const tl = head(), track = tl.tracks.find(t => t.id === "v2")!;
  const card = track.clips[0]!;
  track.clips.push({ ...card, id: "old", timelineIn: 25 }, { ...card, id: "older", timelineIn: 40 });
  const before = structuredClone(tl);
  before.version = "before";
  for (const t of before.tracks) for (const clip of t.clips) clip.timelineIn += 5;
  const read = (version: string) => version === before.version ? before : undefined;
  const measure = (context: Task["context"], reviewed = [{ start: 0, end: 60 }], changes = [graphicChange]) =>
    visualReviewContext(ctx, ctx.repos.projects.get(projectId)!, tl, { ...task, context }, changes, reviewed, read, new Set(["cam"]))?.betweenVisuals;
  expect(measure({})).toEqual({ total: 1, passages: [{ start: 20, end: 25 }] });
  expect(measure({ markedRange: { start: 21, end: 60 } })).toBeUndefined();
  // A mark inherits the version on the request unless it carries its own. The earlier edit started five seconds later.
  const markedRange = { start: 19, end: 26 };
  expect(measure({ markedRange, version: tl.version })?.total).toBe(1);
  expect(measure({ markedRange, version: "head" })?.total).toBe(1);
  expect(measure({ markedRange, version: before.version })).toBeUndefined();
  expect(measure({ markedRange, version: "missing" })).toBeUndefined();
  expect(measure({ markedRange: { start: 24, end: 31 }, version: before.version })?.total).toBe(1);
  expect(measure({ markedRange: { start: 31, end: 24 }, version: before.version })?.total).toBe(1);
  expect(measure({ markedRange: { start: 24, end: 31, version: before.version }, version: tl.version })?.total).toBe(1);
  expect(measure({ time: 0, end: 25 })).toBeUndefined();
  expect(measure({ markedRange: { start: 0, end: 60, version: "missing" } })).toBeUndefined();
  expect(measure({ markedRange: { start: 0, end: 26, mediaId: "cam" } })?.total).toBe(1);
  expect(measure({}, [{ start: 0, end: 22 }, { start: 24, end: 60 }])).toBeUndefined();
  expect(measure({ dialogueOperation: "first-cut" })).toEqual(measure({}));
  expect(measure({ dialogueOperation: "local-pauses" })).toBeUndefined();
  expect(measure({}, undefined, [{ ...graphicChange, state: "rejected" }])).toBeUndefined();
  expect(measure({}, undefined, [])).toBeUndefined();
  expect(measure({}, undefined, [{ ...graphicChange, ops: [{ op: "addClip" }] }])).toBeUndefined();
  track.hidden = true;
  expect(measure({})).toBeUndefined();
});

it("bounds both passage count and transcript size, retaining both ends of the edit", () => {
  const { ctx } = app;
  const { task, graphicChange } = setupEditWithWatch("none");
  const tl = head(), track = tl.tracks.find(t => t.id === "v2")!;
  const card = track.clips[0]!;
  if (card.kind !== "media") throw new Error("Expected a graphic");
  const clips = Array.from({ length: 30 }, (_, i) => ({ ...card, id: "p" + i, timelineIn: 2 * i, sourceOut: 1 }));
  track.clips = clips;
  const change = { ...graphicChange, ops: [{ op: "addTrack", track }] };
  const words = clips.map(c => ({ start: c.timelineIn + 1, end: c.timelineIn + 2, text: "start" + "x".repeat(2000) + "end" }));
  ctx.repos.transcripts.put({ id: "long", projectId, mediaId: "cam", segments: [{ id: "s", start: 0, end: 60, words, text: "" }] });
  const measure = () => visualReviewContext(ctx, ctx.repos.projects.get(projectId)!, tl, task, [change], [{ start: 0, end: 60 }], () => tl, new Set(["cam"]))!.betweenVisuals!;
  const result = measure();
  expect(result.total).toBe(29);
  expect(result.passages).toHaveLength(16);
  expect(result.passages[0]).toMatchObject({ start: 1, end: 2, transcript: expect.stringMatching(/^start.* … .*end$/) });
  expect(result.passages.at(-1)?.end).toBe(58);
  expect(JSON.stringify(result).length).toBeLessThan(9000);
  expect(result.passages.reduce((n, p) => n + p.transcript!.length, 0)).toBeLessThanOrEqual(8000);
  // Compact evidence can cover every gap in the same space.
  const short = words.map((word, i) => ({ ...word, text: "Passage " + i }));
  ctx.repos.transcripts.put({ id: "long", projectId, mediaId: "cam", segments: [{ id: "s", start: 0, end: 60, words: short, text: "" }] });
  const compact = measure();
  expect(compact.passages).toHaveLength(29);
  expect(compact.passages.map(p => p.transcript)).toEqual(short.slice(0, -1).map(w => w.text));
  expect(JSON.stringify(compact).length).toBeLessThan(9000);
  tl.tracks.find(t => t.id === "v1")!.muted = true;
  expect(measure().passages.every(p => !p.transcript)).toBe(true);
});

it("starts no final review when the last open proposal is rejected", () => {
  const { ctx } = app;
  const { task, watchedVersion } = setupEditWithWatch("none");
  const user = localUser(ctx);
  const options = [30, 50].map(start => proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "suggestion", description: "Tighten a pause", skipRender: true,
    ops: [{ op: "rippleDelete", start, end: start + 1 }],
  }).change);
  leaveFindings(task, LEFT.slice(0, 1));
  done(task, "Done");
  const reject = (change: Change) => ctx.db.transaction(() => rejectChange(ctx, user, change), "immediate")();
  reject(options[0]!);
  expect(checks()).toHaveLength(0);
  reject(options[1]!);
  expect(checks()).toHaveLength(0);
  expect(head().version).toBe(watchedVersion);
});

it("reviews replies, skill selections and confirmed watch-throughs added after a restart", () => {
  const { ctx } = app;
  const { task, watchedVersion: version } = setupEditWithWatch("none");
  const skill = ctx.repos.skills.select("1=1", [], "name ASC").find(s => s.enabled)!;
  const resumed = createTask(ctx, { projectId, kind: "edit", agent: task.agent, instruction: "Continue",
    createdBy: task.createdBy, context: { ...task.context, skillIds: [skill.id] }, resumeRootId: task.id, state: "running" });
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "failed", retryTaskId: resumed.id });
  const waiting = appendTaskEvent(ctx, resumed, { type: "question", text: "Which chart?" }).task;
  const answered = appendTaskEvent(ctx, waiting, { type: "answer", text: "Only the second one." }).task;
  saveTask(ctx, { ...answered, state: "running" });
  const watchCheck = { version, from: 10, to: 20, question: "What is on the card?" };
  const watch = createTask(ctx, { projectId, kind: "listen_check", agent: "gemini", instruction: "Check the card",
    context: { checksTaskId: resumed.id, watchCheck }, createdBy: task.createdBy, state: "running" });
  appendTaskEvent(ctx, watch, { type: "log", text: "", data: { kind: "helper_delivery", ...watchCheck, video: true, audio: true } });
  done(watch, "SEEN\nThe second chart is on screen.");
  reviewOf(resumed);
  const review = watchReviewCheckContext(ctx, checks()[0]!);
  expect(review.asked).toBe(task.instruction);
  expect(review.answers).toEqual([{ question: "Which chart?", answer: "Only the second one." }]);
  expect(review.watches.map(w => w.id)).toEqual([watch.id]);
  expect(review.final!.skills.map(s => s.name)).toContain(skill.name);
});

it("tells the final review what each of several styles is for, and what a guide left to be read is about", () => {
  const { ctx } = app, user = localUser(ctx);
  createStyleGuide(ctx, user, { name: "normal", instructions: "Keep it plain.", isDefault: true });
  const review = (skillIds: string[]) => {
    const task = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Polish it", createdBy: { type: "human", name: "Editor" }, context: { skillIds }, state: "running" });
    const request = ctx.repos.tasks.get(task.id)!, { skills, styleSkills } = taskSkillContext(ctx, request);
    return { skills: skills.map(skillRead), styles: resolvePromptStyleGuides(ctx, request, styleSkills).map(styleRead) };
  };
  const plain = createSkill(ctx, user, { name: "plain", content: "Cut it." });
  expect(review([plain.id]).styles).toEqual([expect.not.objectContaining({ applies: expect.anything() })]);
  createStyleGuide(ctx, user, { name: "bold-captions", instructions: "Use large yellow lettering." });
  createSkill(ctx, user, { name: "my-captions", description: "How I like captions.", content: "Two lines at most. Use @bold-captions." });
  const weekly = createSkill(ctx, user, { name: "weekly", content: "---\nname: weekly\non-request: my-captions\n---\nCut it. When asked, /my-captions." });
  const { skills, styles } = review([weekly.id]);
  expect(styles.map(s => [s.name, s.applies])).toEqual([["bold-captions", "the work of the guide /my-captions alone"], ["normal", "their default, where no other here applies"]]);
  expect(skills.find(s => s.name === "my-captions")!.text).toMatch(/^How I like captions\.\n\n/);
  expect(skills.find(s => s.name === "weekly")!.text).toBe("Cut it. When asked, /my-captions.");
});

it("uses the latest closing check even when a resumed run cleared every finding", () => {
  const { ctx } = app;
  const { task, watchedVersion: version } = setupEditWithWatch("none");
  const resumed = createTask(ctx, { projectId, kind: "edit", agent: task.agent, instruction: task.instruction,
    createdBy: task.createdBy, context: task.context, resumeRootId: task.id, state: "running" });
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, state: "failed", retryTaskId: resumed.id,
    repeatAudit: { version, checkedAt: "2026-12-01T10:00:00.000Z", remaining: 1, returns: 0, left: LEFT.slice(0, 1) } });
  saveTask(ctx, { ...resumed, repeatAudit: { version, checkedAt: "2026-12-01T10:01:00.000Z", remaining: 0, returns: 0 } });
  reviewOf(resumed);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
});

function setupBrollFlash() {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "b1", name: "b1.mp4", path: "b1.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "b2", name: "b2.mp4", path: "b2.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  // Place two full-screen B-roll clips with a 0.25 s flash of camera between them (no dialogue_check_repeats called).
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add B-roll", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 5, timelineIn: 25, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 5, timelineIn: 30.25, volume: 0 } },
    ],
    timelineEdits: [{ label: "B-roll sequence", range: { start: 25, end: 35.25 } }],
  });
  return { ctx, task };
}

it.each(["balanced", "less"] as const)("preserves a measured quick scene switch on %s", checkIn => {
  app.ctx.repos.settings.update({ checkIn });
  const { ctx, task } = setupBrollFlash();
  if (checkIn === "less") {
    // A full page of earlier leads must never push a flash out of the review or its fallback.
    leaveFindings(task, Array.from({ length: CLOSING_LEFTOVERS_MOST }, (_, i) =>
      ({ ...LEFT[1]!, id: `rp-${i}`, start: i / 4, end: i / 4 + 2 })));
  }
  reviewOf(task);
  const [check] = checks();
  const final = watchReviewCheckContext(ctx, check!).final!;
  expect(final.closingCheckLeft).toHaveLength(checkIn === "less" ? CLOSING_LEFTOVERS_MOST : 1);
  expect(final.closingCheckLeft.at(-1)).toMatchObject({ kind: "picture", start: 30, end: 30.25, what: "A shot shows for only 0.25 s before switching" });
  // A missed flash still gets checked without asking the editor to investigate it.
  done(check!, "[]");
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([]);
});

it("tells the review of a flash inside a longer note on the picture, and of one a frame long as a frame", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const { settings: { fps } } = ctx.repos.projects.header(projectId)!;
  for (const id of ["b1", "b2"]) ctx.repos.projects.putMedia(projectId, { id, name: `${id}.mp4`, path: `${id}.mp4`, kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  const place = (at: number) => proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Add B-roll", skipRender: true, ops: [
    { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
    { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 5, timelineIn: 25, volume: 0 } },
    { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 5, timelineIn: at, volume: 0 } },
  ] });
  place(30 + 1 / fps);
  const small: ClosingLeftover = { id: "small", kind: "picture", start: 25, end: 35, what: "Text is too small to read" };
  leaveFindings(task, [small]);
  reviewOf(task);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([small,
    expect.objectContaining({ kind: "picture", start: 30, what: "A shot shows for only one frame before switching" })]);
});

it("keeps a closing note on a long stretch when footage is put back inside it", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const lay = (description: string, taken: string[], pieces: Array<[id: string, timelineIn: number, sourceIn: number, sourceOut: number]>) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description, skipRender: true, ops: [...taken.map(clipId => ({ op: "removeClip" as const, clipId })),
      ...pieces.map(([id, timelineIn, sourceIn, sourceOut]) => ({ op: "addClip" as const, trackId: "v1", clip: { id, kind: "media" as const, mediaId: "cam", timelineIn, sourceIn, sourceOut } }))] });
  lay("Cut two seconds", ["raw"], [["one", 0, 0, 25], ["two", 25, 27, 60]]);
  const small: ClosingLeftover = { id: "small", kind: "picture", start: 22, end: 30, what: "Text is too small to read" };
  leaveFindings(task, [small]);
  lay("Put them back", ["two"], [["again", 25, 25, 60]]);
  reviewOf(task);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([{ ...small, end: 32 }]);
});

it("says nothing of a gap that falls between two frames of the video", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  for (const id of ["b1", "b2"]) ctx.repos.projects.putMedia(projectId, { id, name: `${id}.mp4`, path: `${id}.mp4`, kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  const { settings: { fps } } = ctx.repos.projects.header(projectId)!, laid = (id: string, mediaId: string, timelineIn: number) =>
    ({ op: "addClip" as const, trackId: "v_broll", clip: { id, kind: "media" as const, mediaId, sourceIn: 0, sourceOut: 5, timelineIn, volume: 0 } });
  // Seven milliseconds between the first two, inside one frame, and as many between the next two, across the start of one.
  const at = 25 + .2 / fps, next = at + 5.007;
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Add B-roll", skipRender: true, ops: [
    { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
    laid("clip1", "b1", at), laid("clip2", "b2", next), laid("clip3", "b1", Math.ceil((next + 5) * fps) / fps + .003)] });
  reviewOf(task);
  const left = watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft ?? [];
  expect(left.map(l => Math.round(l.start))).toEqual([35]);
});

it("carries a closing note with the footage it is about, and drops it once its two ends play apart", () => {
  const { ctx } = app, user = localUser(ctx);
  const { task } = setupEditWithWatch("none");
  const piece = (id: string, timelineIn: number, sourceIn: number, sourceOut: number) => ({ op: "addClip" as const, trackId: "v1", clip: { id, kind: "media" as const, mediaId: "cam", timelineIn, sourceIn, sourceOut } });
  const cut = (description: string, taken: string, pieces: Array<ReturnType<typeof piece>>) => proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description, skipRender: true, ops: [...taken.split(" ").map(clipId => ({ op: "removeClip" as const, clipId })), ...pieces] });
  // A tenth of a second of the recording is left after the last words, which end a hair past 40 s.
  cut("Cut to the last words", "raw", [piece("words", 0, 0, 40.0004), piece("sliver", 40.0004, 59.9, 60)]);
  // Measured to the millisecond, the sliver's start falls just inside the words before it.
  const sliver: ClosingLeftover = { id: "sliver", kind: "picture", start: 40, end: 40.1, what: "A picture shows for only a moment" };
  const said: ClosingLeftover = { id: "said", kind: "repeat", start: 32, end: 35, what: "Plays twice: “we strongly support”" };
  leaveFindings(task, [sliver, said, { id: "join-20-in", kind: "join", start: 19.5, end: 20.5, what: "A word sounds cut off at the cut: “ma”" }]);
  // The last ten seconds of words then move up to 20 s. The sliver still plays last, and nothing meets at that join now.
  cut("Move the segue up", "words", [piece("open", 0, 0, 20), piece("segue", 20, 30, 40.0004), piece("rest", 30.0004, 20, 30)]);
  reviewOf(task);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([sliver, { ...said, start: 22, end: 25 }]);
});

function addGraphicPair(task: Task, gap: number) {
  const { ctx } = app;
  for (const id of ["Chart", "Report"]) {
    ctx.repos.projects.putMedia(projectId, {
      id, name: `${id}.mov`, path: `${id}.mov`, kind: "graphic", hasAlpha: true, hasAudio: false, width: 1920, height: 1080, duration: 5,
      graphic: { source: `graphics/${id}/index.html`, ...(id === "Chart" && { fadesOut: true }) },
    }, "ready");
  }
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Add a chart and report beside the speaker", skipRender: true,
    ops: [
      { op: "addClip", trackId: "v2", clip: { id: "chart", kind: "media", mediaId: "Chart", sourceIn: 0, sourceOut: 5, timelineIn: 25 } },
      { op: "addClip", trackId: "v2", clip: { id: "report", kind: "media", mediaId: "Report", sourceIn: 0, sourceOut: 5, timelineIn: 30 + gap } },
    ],
  });
}

it.each([
  ["balanced", 0], ["balanced", 1], ["less", 0], ["less", 1],
] as const)("checks a fade between transparent graphics on %s with a %s s gap", (checkIn, gap) => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn });
  const { task } = setupEditWithWatch("none");
  addGraphicPair(task, gap);
  // When the closing check also ran, use the specific measurement once, under its existing id.
  const id = `picture-brief:cam@${(30 + gap / 2).toFixed(1)}`;
  if (gap) leaveFindings(task, [{ id, kind: "picture", start: 30, end: 30 + gap, what: "A picture shows for only a moment" }]);
  reviewOf(task);
  const review = checks()[0]!;
  const what = gap ? "A fade reveals the shot beneath in the 1.00 s gap between “Chart” and “Report”"
    : "A fade reveals the shot beneath where “Chart” meets “Report”";
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([
    { id, kind: "picture", start: 30, end: 30 + gap, what },
  ]);
  done(review, "[]");
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([]);
});

it("on Less, preserves a kept graphic fade and does not reopen it after a volume change", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task } = setupEditWithWatch("none");
  addGraphicPair(task, 1);
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, {
    type: "log", text: "", data: { kind: "repeat_kept", version: head().version, ids: ["picture-brief:cam@30.5"] },
  });
  reviewOf(task);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
  done(checks()[0]!, "[]");
  const next = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: next.id, intent: "requested", description: "Lower the volume", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.5 } }],
  });
  reviewOf(next);
  const review = checks()[1]!;
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toMatchObject([{ id: "picture-brief:cam@30.5" }]);
  done(review, "[]");
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([]);
});

it("leaves a deliberate fast shot of half a second or more to the editing run's judgement", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "b1", name: "b1.mp4", path: "b1.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "b2", name: "b2.mp4", path: "b2.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add a montage", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 0.5, timelineIn: 25, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 0.5, timelineIn: 25.5, volume: 0 } },
      // A longer pause between ordinary video fades is not a graphic handoff.
      { op: "addClip", trackId: "v_broll", clip: { id: "clip3", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 5, timelineIn: 35, videoFadeOut: 0.3 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip4", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 5, timelineIn: 41, videoFadeIn: 0.3 } },
    ],
    timelineEdits: [
      { label: "Montage", range: { start: 25, end: 26 } },
      { label: "First shot", range: { start: 35, end: 40 } },
      { label: "Second shot", range: { start: 41, end: 46 } },
    ],
  });
  reviewOf(task);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
});

it("on Less, keeping a flash in one use of the footage leaves another use open", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { id: "b", name: "shot.mp4", path: "shot.mp4", kind: "video",
    width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Add two short inserts", skipRender: true,
    ops: [25, 35].map(t => ({ op: "addClip" as const, trackId: "v2",
      clip: { id: `b-${t}`, kind: "media" as const, mediaId: "b", sourceIn: 0, sourceOut: 0.25, timelineIn: t, volume: 0 } })),
  });
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, {
    type: "log", text: "", data: { kind: "repeat_kept", version: head().version, ids: ["picture-brief:b@0.1"] },
  });
  reviewOf(task);
  const review = checks()[0]!;
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([
    expect.objectContaining({ id: "picture-brief:b@0.1:2", start: 35 }),
  ]);
  done(review, "[]");
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes()).toEqual([]);
});

it("respects explicitly kept brief-picture ids during final review", () => {
  const { ctx, task } = setupBrollFlash();
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, {
    type: "log", text: "", data: { kind: "repeat_kept", version: head().version, ids: ["picture-brief:cam@30.1"] },
  });
  reviewOf(task);
  const [check] = checks();
  expect(watchReviewCheckContext(ctx, check!).final!.closingCheckLeft).toEqual([]);
});

it("lists active watch_review_check runs in handOffs and lets skipping cancel only the review", async () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const check = reviewOf(task);
  const list = async () => {
    const res = await app.app.request(`/api/projects/${projectId}/tasks`, { headers: { Authorization: `Bearer ${accessToken(ctx)}` } });
    expect(res.status).toBe(200);
    return await res.json() as { tasks: Task[]; handOffs: Task[] };
  };
  const active = await list();
  expect(active.tasks.some(t => t.id === check.id)).toBe(false);
  expect(active.handOffs.some(t => t.id === check.id)).toBe(true);

  cancelTask(ctx, check);
  expect(ctx.repos.tasks.get(task.id)?.state).toBe("running");
  await expect(independentReview(ctx, task, { reviewId: check.id }, 0, new AbortController().signal))
    .resolves.toMatchObject({ state: "failed", error: "The editor skipped this review. Finish up without waiting for it." });
  const after = await list();
  expect(after.handOffs.some(t => t.id === check.id)).toBe(false);
});
