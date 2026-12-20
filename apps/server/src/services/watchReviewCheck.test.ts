import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, emptyTimeline, makeMediaClip, Transform } from "@scarlet/timeline";
import { CreateTaskRequest, CLOSING_LEFTOVERS_MOST, finishReview, REVIEW_TASK_ID, StyleGuideRecord, type ClosingLeftover, type Task } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { approveChange, flagEdit, keepEdits, proposeChange, rejectChange, saveCutChoices, submitDialogueCuts } from "./changes.js";
import { adjustAppliedEdit, rejectEdits } from "./cutHistory.js";
import * as pictureCuts from "./pictureCuts.js";
import { hostTaskPrompt, taskPrompt } from "./taskPrompts.js";
import { retryTask } from "./taskRecovery.js";
import { appendTaskEvent, completeTask, createTask, saveTask } from "./tasks.js";
import { claimTask } from "./taskQueue.js";
import { resolveTimeline, storeVersion } from "./timeline.js";
import { markedPictureScope, pictureOverview, visualReviewContext } from "./betweenVisuals.js";
import { currentProjection } from "./reviewProjection.js";
import { createSkill, taskSkillContext } from "./skills.js";
import { createStyleGuide, resolvePromptStyleGuides } from "./styleGuides.js";
import { workspaceStateSteps } from "./workspaceState.js";
import { checkWatchReviews, fitCheck, prepareWatchCompletion, reviewAppliedPass, skillRead, styleRead, warmWatchReviewChecks, watchReviewCheckContext } from "./watchReviewCheck.js";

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
function repairFindings() {
  const repairs = reviewRepairs();
  expect(repairs).toHaveLength(1);
  expect(repairs[0]).toMatchObject({ state: "queued", createdBy: { type: "scarlet" } });
  return repairs[0]!.context.reviewRepair!.findings;
}
const makeEdit = (dialogueOperation?: Task["context"]["dialogueOperation"]) => createTask(app.ctx, {
  projectId, kind: "edit", agent: "codex", instruction: "Add B-roll and polish",
  context: { dialogueOperation },
  createdBy: { type: "human", name: "Editor" }, state: "running",
});
// A host finishes a run inside one transaction (`POST /tasks/:id/complete`), so the review's flags are saved inside it.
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

it("gives a finished request that changed the video its final review, with no watch-through to read", () => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  const [check] = checks();
  expect(check).toMatchObject({ state: "queued", context: { checksTaskId: task.id, finalReview: true, watchCheckIds: [] } });
  const told = watchReviewCheckContext(app.ctx, check!);
  // Base footage and the card span the whole minute: the review hears and watches all of it.
  expect(told.final).toMatchObject({ scope: [{ start: 0, end: 60 }], closingCheckLeft: [], recordings: [expect.objectContaining({ mediaId: "cam" })] });
  const prompt = taskPrompt(app.ctx, check!);
  expect(prompt.systemPrompt).toContain("final review");
  expect(prompt.systemPrompt).not.toContain("betweenVisuals");
  // Only once: reading the finished request again doesn't queue another.
  checkWatchReviews(app.ctx, app.ctx.repos.tasks.get(task.id)!);
  expect(checks()).toHaveLength(1);
});

it("releases a graded recording for editing before the separate review watches every cut", async () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "Cam", path: "cam.mp4", kind: "video", duration: 90, hasAudio: true }, "ready");
  const tl = emptyTimeline(projectId);
  const cuts = [0, 25, 50, 75].map((at, i) => makeMediaClip("cam", at, at + 15, i * 15, { id: "camera" + i }));
  tl.tracks[0]!.clips = cuts;
  ctx.repos.projects.initializeHead(projectId, null, storeVersion(ctx, projectId, tl, { parent: null }).version);
  const task = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Make the footage look great.",
    createdBy: { type: "human", name: "Editor" }, state: "running", wordsRead: true });
  const effects = [{ type: "grade", params: { exposure: .3, shadowRolloff: .7 }, enabled: true }];
  const { change } = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Brightened the camera", skipRender: true,
    ops: cuts.map(c => ({ op: "updateClip" as const, clipId: c.id, patch: { effects } })),
    timelineEdits: [{ label: "Camera grade", range: { start: 0, end: 60 } }],
  });
  const version = head().version;
  expect(head().tracks[0]!.clips.map(c => c.effects)).toEqual(cuts.map(() => effects));
  expect(checks()).toHaveLength(0);
  const history = vi.spyOn(ctx.repos.projects, "threads");
  const media = vi.spyOn(ctx.repos.projects, "withMedia");
  done(task, "Brightened the shot.");
  expect(media).not.toHaveBeenCalled();
  expect(history).not.toHaveBeenCalled();
  const check = checks()[0]!;
  expect(check).toMatchObject({ state: "queued", context: { checksTaskId: task.id, version, finalReview: true } });
  expect(check.context.pictureReview).toBeUndefined();
  expect(ctx.repos.tasks.get(task.id)?.state).toBe("done");
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback).toBeUndefined();
  // With no secondary video to scan, neither prewarming nor the host's warm-up needs to project the edit history.
  await new Promise(resolve => setImmediate(resolve));
  await warmWatchReviewChecks(ctx, check);
  expect(history).not.toHaveBeenCalled();
  const host = { id: "host", name: "Test", userId: "user", platform: "test", online: true, agents: [{ id: "codex" as const, installed: true }] };
  const next = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Add a title", createdBy: task.createdBy, wordsRead: true });
  expect(claimTask(ctx, host, undefined, ["codex"], undefined, [])?.id).toBe(next.id);
  expect(claimTask(ctx, host, undefined, [], undefined, ["codex"])?.id).toBe(check.id);
  expect(watchReviewCheckContext(ctx, check).final).toMatchObject({ scope: [{ start: 0, end: 60 }], madeByRequest: [change.id] });
  appendTaskEvent(ctx, ctx.repos.tasks.get(check.id)!, { type: "log", text: "",
    data: { kind: "edit_heard", version, confirmed: true, watched: true, from: 0, to: 60 } });
  done(check, "[]");
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({ version, status: "complete", unheard: [], unwatched: [] });
  expect(head().version).toBe(version);
});

it.each(["edit", "review"] as const)("serves playback between history reads for a %s prompt without changing its contents", async kind => {
  const { task } = setupEditWithWatch("none");
  done(task, "Added a chart.");
  const next = kind === "edit" ? makeEdit() : checks()[0]!;
  let served = false;
  setImmediate(() => { served = true; });
  const prompt = await hostTaskPrompt(app.ctx, next);
  expect(served).toBe(true);
  expect(prompt).toEqual(taskPrompt(app.ctx, next));
});

it.each(["done", "failed"] as const)("reads unrelated edit history only for the full review prompt when the review ends %s", async state => {
  const { ctx } = app;
  const { graphicChange } = setupEditWithWatch("none");
  const task = makeEdit();
  // At the prompt's millisecond precision this covers exactly half the video with handles.
  // Using the raw times would incorrectly report all 60 seconds as unverified.
  ctx.repos.projects.putMedia(projectId, { id: "chart", name: "chart.mov", path: "chart.mov", kind: "graphic", duration: 30, hasAudio: false }, "ready");
  const own = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Added a second chart", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "g2", kind: "media", mediaId: "chart", timelineIn: 27.0001, sourceIn: 0, sourceOut: 24.0003 } }],
    timelineEdits: [{ label: "Second chart", range: { start: 27.0001, end: 51.0004 } }],
  }).change;
  const read = vi.spyOn(ctx.repos.versions, "get");
  const readEarlier = () => read.mock.calls.some(([, version]) => version === graphicChange.fromVersion);
  try {
    done(task, "Added a second chart.");
    const check = checks()[0]!;
    expect(readEarlier()).toBe(false);
    await warmWatchReviewChecks(ctx, check, 0);
    expect(readEarlier()).toBe(false);
    read.mockClear();
    const told = watchReviewCheckContext(ctx, check);
    // The first request's result is also the second request's starting point. Another reader can have left it decoded.
    expect(read.mock.calls.filter(([, version]) => version === graphicChange.toVersion).length).toBeLessThanOrEqual(1);
    expect(told.appliedEdits.some(e => e.changeId === graphicChange.id)).toBe(true);
    expect(told.final!.madeByRequest).toEqual([own.id]);
    expect(told.final!.scope).toEqual([{ start: 24, end: 54 }]);
    read.mockClear();
    if (state === "done") done(check, "[]");
    else ctx.db.transaction(() => completeTask(ctx, check, { state, error: "Signed out" }), "immediate")();
    expect(readEarlier()).toBe(false);
    expect(ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({
      version: told.version, status: "unverified", unheard: told.final!.scope, unwatched: told.final!.scope,
    });
  } finally { read.mockRestore(); }
});

const review = { id: REVIEW_TASK_ID, name: "Review", description: "", model: "same" };

it.each(["reviewer", "gemini-fixture"])("uses the selected reviewer %s even when the lead can watch and hear", model => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  const lead = { agent: "gemini" as const, model: "gemini-fixture", effort: "medium", fast: true };
  ctx.options.env!.SCARLET_AGENT_CAPS = JSON.stringify({ audioFiles: true, videoFiles: true });
  saveTask(ctx, { ...task, ...lead });
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: "gemini", installed: true, loggedIn: true, model,
      modelOptions: { [model]: { efforts: [{ id: "high" }], speeds: [{ id: "standard" }] } } }] });
  const options = { effort: "high", serviceTier: "standard" };
  ctx.repos.settings.update({ watching: "off", taskModels: [{ ...review, model: `gemini:${model}`, ...options }] });
  done(task, "Done");
  checkWatchReviews(ctx, ctx.repos.tasks.get(task.id)!);
  expect(checks()).toEqual([expect.objectContaining({ agent: "gemini", model, ...options })]);
  expect(ctx.repos.tasks.get(task.id)).toMatchObject(lead);
});

it("drops unsupported review options without borrowing the lead's fast setting", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  saveTask(ctx, { ...task, model: "first", fast: true });
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: task.agent, installed: true, model: "first" }] });
  ctx.repos.settings.update({ taskModels: [{ ...review, model: `${task.agent}:first`, effort: "obsolete", serviceTier: "old" }] });
  done(task, "Done");
  const [check] = checks();
  expect(check).toMatchObject({ agent: task.agent, model: "first" });
  expect([check!.effort, check!.serviceTier, check!.fast]).toEqual([undefined, undefined, undefined]);
});

it("visibly falls back to automatic review when the selected reviewer signs out", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: "gemini", installed: true, loggedIn: false, model: "first",
      modelLabels: { first: "First Model" } }] });
  ctx.repos.settings.update({ watching: "off", taskModels: [{ ...review, model: "gemini:first" }] });
  done(task, "Done");
  checkWatchReviews(ctx, ctx.repos.tasks.get(task.id)!);
  expect(checks()).toEqual([expect.objectContaining({ agent: task.agent })]);
  ctx.db.transaction(() => completeTask(ctx, checks()[0]!, { state: "failed", interrupted: true, error: "Worker lost" }), "immediate")();
  expect(checks()[1]?.context.recheckingWatchReview).toBe(true);
  expect(ctx.repos.tasks.get(task.id)?.state).toBe("done");
  const warnings = ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning === "model_unavailable");
  expect(warnings.map(e => e.text)).toEqual([expect.stringMatching(/First Model.*review.*automatically/)]);
});

it("starts automatic review even when a Vision warning arrives after the edit has finished", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: "gemini", installed: true, loggedIn: false, model: "gemini-fixture" }] });
  ctx.repos.settings.update({ watching: "gemini:gemini-fixture" });
  done(task, "Done");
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
  done(task, "Done");
  expect(checks()).toEqual([expect.objectContaining({ agent: task.agent })]);
  const warnings = ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning === "model_unavailable");
  expect(warnings).toEqual([]);
});

it.each([false, true])("uses the selected Vision options for automatic final review (saved default: %s)", saved => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [{ id: task.agent, installed: true, model: "first",
      modelOptions: { first: { efforts: [{ id: "a" }], speeds: [{ id: "b" }], inputModalities: ["video"] } } }] });
  const options = { effort: "a", serviceTier: "b" };
  ctx.repos.settings.update({ watching: { model: `${task.agent}:first`, ...options }, taskModels: saved ? [review] : [] });
  done(task, "Done");
  expect(checks()[0]).toMatchObject({ model: "first", ...options });
});

it("reads only edit watch-throughs, not a watch of a raw recording", () => {
  done(setupEditWithWatch("source").task, "Done");
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({ finalReview: true, watchCheckIds: [] }) })]);
});

it("gives no final review to a request Scarlet made itself, or one that changed nothing", () => {
  const own = createTask(app.ctx, { projectId, kind: "edit", agent: "codex", instruction: "Recheck", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  done(own, "Done");
  done(makeEdit(), "Nothing to change.");
  expect(checks()).toHaveLength(0);
});

it("looks up a review’s named and range findings on the same cut without rereading its history for every flag", () => {
  const { task, graphicChange, watchedVersion } = setupEditWithWatch("none");
  done(task, "Finished editing.");
  const findings = Array.from({ length: 22 }, (_, i) => ({
    start: 12 + i / 10, end: 16 + i / 10, check: `Should chart detail ${i} use the quarterly or annual figure?`, needsInput: true,
    ...(i % 2 ? { changeId: graphicChange.id, spot: 0 } : {}),
  }));
  const links = vi.spyOn(app.ctx.repos.versions, "links");
  try {
    done(checks()[0]!, JSON.stringify([...findings, findings[0]]));
    const flags = app.ctx.repos.changes.get(graphicChange.id)?.flags;
    expect(flags?.map(f => f.check)).toEqual(findings.map(f => f.check));
    expect(flags?.every(f => f.location?.version === watchedVersion && f.spot === 0)).toBe(true);
    expect(head().markers).toHaveLength(0);
    // The closing check and the flags each read the cut, independent of the number of findings.
    expect(links.mock.calls.length).toBeLessThanOrEqual(4);
  } finally { links.mockRestore(); }
});

it("flags editor choices on matching edits and leaves folded To dos for choices without an edit", () => {
  const { task, graphicChange } = setupEditWithWatch("edit");
  done(task, "Finished editing.");
  const [check] = checks();
  expect(check).toMatchObject({ state: "queued", context: { checksTaskId: task.id } });

  const ctxObj = watchReviewCheckContext(app.ctx, check!);
  expect(ctxObj.watches).toHaveLength(1);
  expect(ctxObj.watches[0]!.seen).toContain("clips the top row");
  expect(ctxObj.appliedEdits).toEqual(expect.arrayContaining([
    expect.objectContaining({ changeId: graphicChange.id, spot: 0, label: "Chart card", needsReview: false }),
  ]));
  expect(taskPrompt(app.ctx, check!).systemPrompt).toContain("watch-through");

  const chart = "Should the card show the quarterly or the annual chart?";
  const ending = "Which closing take should play here, the one that ends after the last word or the one that holds on a black screen for four and a half seconds?";
  done(check!, JSON.stringify([
    { start: 14, end: 16, check: chart, needsInput: true },
    { start: 55, end: 57, check: ending, needsInput: true },
  ]));

  const updatedGraphic = app.ctx.repos.changes.get(graphicChange.id)!;
  expect(updatedGraphic.flags).toEqual([
    expect.objectContaining({ spot: 0, check: chart, taskId: task.id }),
  ]);
  expect(fitCheck(ending)).not.toBe(ending);
  expect(head().markers).toEqual([
    expect.objectContaining({ kind: "todo", time: 55, text: fitCheck(ending), resolved: false }),
  ]);
  expect(reviewRepairs()).toHaveLength(0);
  const saved = app.ctx.repos.tasks.get(task.id)!;
  expect(app.ctx.repos.changes.get(saved.changeIds.at(-1)!)).toMatchObject({ state: "approved", taskId: task.id });
});

/** The editor presses × on the card, which takes it out of the video. */
const rejectCard = (task: Task, card: Change) => rejectEdits(app.ctx, localUser(app.ctx), projectId, task.id,
  [{ changeId: card.id, spot: 0, label: "Chart card", range: { start: 10, end: 20 } }], head().version, "main");

it("leaves a To do for a question about a card the editor rejected during its review", () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  done(task, "Done");
  const question = { start: 14, end: 16, check: "He says two prices here. Which one is right?", needsInput: true };
  rejectCard(task, graphicChange);
  // The first answer is about the video with the card, so a second review looks at it without.
  done(checks()[0]!, JSON.stringify([question]));
  done(checks()[1]!, JSON.stringify([question]));
  expect(waiting().map(e => e.todo)).toEqual([question.check]);
  expect(head().markers).toMatchObject([{ kind: "todo", time: 14, text: question.check }]);
  expect(reviewNotes()).toEqual([question.check]);
});

it("flags the card that took a rejected one's place", () => {
  const { ctx } = app;
  const { task, graphicChange } = setupEditWithWatch("none");
  done(task, "Added a chart.");
  done(checks()[0]!, "[]");
  rejectCard(task, graphicChange);
  const next = createTask(ctx, { projectId, kind: "edit", agent: "codex", instruction: "Show the plan names there instead",
    context: { threadId: task.id }, createdBy: task.createdBy, state: "running" });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: next.id, intent: "requested", description: "Added the plan names", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v2", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
      { op: "addClip", trackId: "v2", clip: { id: "names", kind: "media", mediaId: "card", timelineIn: 10, sourceIn: 0, sourceOut: 10 } },
    ],
    timelineEdits: [{ label: "Plan names", range: { start: 10, end: 20 } }],
  });
  done(next, "Added the plan names.");
  const check = "The card says Pro costs $20 and he says $25.";
  done(checks()[1]!, JSON.stringify([{ start: 10, end: 20, check }]));
  expect(waiting().map(e => [e.label, e.check])).toEqual([["Plan names", check]]);
});

// 1781 frames: 59.3666… s, which the review is told as 59.367.
it.each([["on the card that plays to it", true], ["as a To do", false]] as const)("brings a question about the very end of the video to the editor %s", (_, card) => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const end = 1781 / 30;
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Trimmed a pause", skipRender: true,
    ops: [{ op: "rippleDelete", start: 2, end: 2 + 19 / 30 }] });
  if (card) proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Added a closing card", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "last", kind: "media", mediaId: "card", timelineIn: 1631 / 30, sourceIn: 0, sourceOut: 5 } }],
    timelineEdits: [{ label: "Closing card", range: { start: 1631 / 30, end } }] });
  done(task, "Done");
  expect(watchReviewCheckContext(ctx, checks()[0]!).duration).toBe(59.367);
  const check = "Should the video end on the logo or on your last word?";
  done(checks()[0]!, JSON.stringify([{ start: card ? 55 : 59.367, end: 59.367, check, needsInput: true }]));
  expect(waiting().map(e => [e.label, e.check ?? e.todo])).toEqual([[card ? "Closing card" : expect.any(String), check]]);
  expect(head().markers).toHaveLength(card ? 0 : 1);
});

it("makes no changes when every finding was resolved, and retries once if head moves during the check", () => {
  const { task, graphicChange } = setupEditWithWatch("edit");
  done(task, "Done");
  const first = checks()[0]!;
  // Move head before the check finishes.
  proposeChange(app.ctx, localUser(app.ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Small trim", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.95 } }],
    timelineEdits: [{ label: "Volume nudge", range: { start: 0, end: 60 } }],
  });
  done(first, JSON.stringify([{ start: 14, end: 16, changeId: graphicChange.id, spot: 0, check: "Stale finding" }]));
  expect(checks()).toHaveLength(2);
  expect(app.ctx.repos.changes.get(graphicChange.id)!.flags).toBeUndefined();

  done(checks()[1]!, "[]");
  expect(app.ctx.repos.changes.get(graphicChange.id)!.flags).toBeUndefined();
  expect(head().markers).toHaveLength(0);
  expect(reviewRepairs()).toHaveLength(0);
});

it.each([false, true])("keeps findings outside a chart changed during final review (retry: %s)", retry => {
  const { ctx } = app;
  const { task, watchedVersion, graphicChange } = setupEditWithWatch("none");
  done(task, "Done");
  if (retry) {
    ctx.db.transaction(() => completeTask(ctx, checks()[0]!, { state: "failed", interrupted: true, error: "Worker lost" }), "immediate")();
  }
  const review = checks().at(-1)!;
  expect(!!review.context.recheckingWatchReview).toBe(retry);
  saveTask(ctx, { ...review, workedMs: 15_000 });

  // An independent request revises the earlier graphic while the reviewer is watching the whole video.
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Dimmed the chart", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.65 } }],
    timelineEdits: [{ label: "Dimmed the chart", range: { start: 10, end: 20 } }],
  });
  expect(head().version).not.toBe(watchedVersion);
  const reading = { start: 30, end: 40, check: "The speaker reads the article but the screen is missing." };
  const ending = { start: 55, end: 57, check: "Which closing take should play?", needsInput: true };
  const changed = { start: 14, end: 16, changeId: graphicChange.id, spot: 0, check: "The chart is too bright." };
  done(review, JSON.stringify(retry ? [reading, changed, ending] : [reading, ending]));

  expect(repairFindings()).toEqual([reading]);
  expect(reviewRepairs()[0]!.context.reviewRepair).toMatchObject({
    reviewId: review.id, reviewedTaskId: task.id, reviewWorkedMs: 15_000, version: watchedVersion, completedWork: "Done",
  });
  expect(reviewNotes()).toEqual([ending.check]);
  expect(checks()).toHaveLength(retry ? 2 : 1);
});

it("follows a reading through an earlier trim and puts the question on its new time", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Mark a chapter", skipRender: true,
    ops: [{ op: "addMarker", marker: { id: "chapter", time: 33, kind: "chapter", text: "The article", resolved: false } }],
  });
  const watchedVersion = head().version;
  done(task, "Done");
  const review = checks()[0]!;
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Shortened the opening", skipRender: true,
    ops: [{ op: "rippleDelete", start: 2, end: 7 }],
  });
  const reading = { start: 31, end: 36, check: "The page is missing." };
  done(review, JSON.stringify([
    reading, { start: 4, check: "The unused take plays." },
    { start: 55, check: "Which ending?", needsInput: true },
  ]));
  expect(repairFindings()).toEqual([reading]);
  expect(head().markers).toMatchObject([{ time: 28, id: "chapter" }, { time: 50, text: "Which ending?" }]);
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback?.version).toBe(watchedVersion);
  const cut = (start: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: reviewRepairs()[0]!.id, intent: "requested", fromVersion: head().version, description: "Repair the reading",
    ops: [{ op: "rippleDelete", start, end: start + 0.5 }], skipRender: true,
  });
  expect(() => cut(36)).toThrow(/reported passages/);
  expect(cut(26).change.state).toBe("approved");
});

function insertNewSection() {
  const { ctx } = app;
  ctx.repos.projects.putMedia(projectId, { id: "insert", name: "insert.mov", path: "insert.mov",
    kind: "video", duration: 60, hasAudio: true }, "ready");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Inserted a new section", skipRender: true,
    ops: [{ op: "rippleInsertGap", at: 4, duration: 60 }, { op: "addClip", trackId: "v1",
      clip: { id: "new-section", kind: "media", mediaId: "insert", timelineIn: 4, sourceIn: 0, sourceOut: 60 } }],
  });
}

it("keeps a later reading when a new section is inserted during review", () => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  insertNewSection();
  const reading = { start: 31, end: 36, check: "The page is missing." };
  done(checks()[0]!, JSON.stringify([
    reading, { start: 3, end: 5, check: "The old transition is too fast." },
  ]));
  expect(repairFindings()).toEqual([reading]);
  expect(checks()).toHaveLength(1);
});

it("checks inside a reported interval and keeps unaffected closing checks and point findings", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Reframed chart", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.7 } }],
  });
  const point = { start: 51, check: "Camera flashes here." };
  done(checks()[0]!, JSON.stringify([
    { start: 9, end: 21, check: "Old chart layout", needsInput: true }, point,
  ]));
  expect(repairFindings()).toEqual([point, ...LEFT.slice(1).map(l => ({
    start: l.start, end: l.end, check: l.what, unverified: true,
  }))]);
  expect(reviewNotes()).toEqual([]);
});

it("retains an unverified passage when a retry’s only explicit finding is superseded", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(0, 2));
  done(task, "Done");
  completeTask(ctx, checks()[0]!, { state: "failed", interrupted: true });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Revised the chart", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.5 } }],
  });
  // The report includes the changed chart, but the narrower check it cites still applies.
  done(checks()[1]!, JSON.stringify([{ start: 12, end: 34, left: LEFT[1]!.id, check: "Stale chart finding" }]));
  expect(repairFindings()).toEqual([{ start: 30, end: 33, check: LEFT[1]!.what, unverified: true }]);
  expect(reviewNotes()).toEqual([]);
  expect(checks()).toHaveLength(2);
});

/** What a pass's closing check left, as the run's latest reading recorded it on the head it read. */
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

it.each(["empty", "failed", "unreadable", "no reviewer"] as const)(
  "on Less, leaves routine measurements in the audit and still surfaces sound problems (%s)", outcome => {
    const { ctx } = app;
    ctx.repos.settings.update({ checkIn: "less" });
    const { task } = setupEditWithWatch("none");
    const left: ClosingLeftover[] = [
      ...LEFT,
      { id: "pic", kind: "picture", start: 15, end: 17, what: "The framing changes after an overlay ends" },
      { id: "rb", kind: "readBack", start: 50, end: 51, what: "Heard a different word at the cut" },
    ];
    leaveFindings(task, left);
    if (outcome === "no reviewer") saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, agent: "api" });
    done(task, "Done");
    const [review] = checks();
    if (outcome === "no reviewer") {
      expect(review).toBeUndefined();
    } else {
      expect(watchReviewCheckContext(ctx, review!).final!.closingCheckLeft).toEqual([...left].sort((a, b) => a.start - b.start));
      expect(taskPrompt(ctx, review!).instruction).toContain("The editor chose Less");
      if (outcome === "failed") {
        ctx.db.transaction(() => completeTask(ctx, review!, { state: "failed", error: "Signed out" }), "immediate")();
      } else if (outcome === "unreadable") {
        done(review!, "invalid");
        done(checks()[1]!, "still invalid");
      } else {
        done(review!, "[]");
      }
      expect(ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
    }
    if (outcome === "empty") {
      expect(repairFindings()).toEqual([left[0]!, left[4]!].map(l => ({
        start: l.start, end: l.end, check: l.what, unverified: true,
      })));
      expect(reviewNotes()).toEqual([]);
    } else {
      // Only the clipped word has an existing edit to flag. The read-back stays in the audit.
      expect(reviewNotes()).toEqual([left[0]!.what]);
      expect(head().markers).toHaveLength(0);
      expect(reviewRepairs()).toHaveLength(0);
    }
    expect(ctx.repos.tasks.get(task.id)?.repeatAudit?.left).toEqual(left);
  },
);

it("on Less, still surfaces a reported repeat and an unrelated defect, but no speculative follow-ups", () => {
  app.ctx.repos.settings.update({ checkIn: "less" });
  const { task, graphicChange } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  const review = checks()[0]!;
  heard(review, 10, 14);
  heard(review, 28, 36);
  done(review, JSON.stringify([
    { left: "join-12-in", fine: "Many" },
    { start: 30, end: 33, left: "rp1", check: "The speaker starts the line twice." },
    { start: 12, end: 15, changeId: graphicChange.id, spot: 0, check: "The inset hides the total." },
  ]));
  const findings = repairFindings();
  expect(findings.map(f => f.check).sort()).toEqual(["The inset hides the total.", "The speaker starts the line twice."]);
  expect(findings.every(f => !f.unverified)).toBe(true);
  expect(reviewNotes()).toEqual([]);
});

it("hears of a doubt about any part of an edit saved in parts, until the editor keeps the edit", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const save = (id: string, at: number, label: string) => proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: label, skipRender: true, reviewGroup: "cards",
    ops: [{ op: "addClip", trackId: "v2", clip: { id, kind: "media", mediaId: "card", timelineIn: at, sourceIn: 0, sourceOut: 5 } }], timelineEdits: [{ label, range: { start: at, end: at + 5 } }] }).change;
  const table = save("table", 25, "Table card"), total = save("total", 35, "Total card");
  done(task, "Done");
  const review = checks()[0]!;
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
  done(task, "Done");
  const review = checks()[0]!;
  const listed = watchReviewCheckContext(ctx, review).appliedEdits.find(e => e.changeId === edit.changeId);
  expect(listed).toMatchObject({ needsReview: false, keptChecks: [check] });
  done(review, JSON.stringify([{ ...edit, start: 12, end: 15, check: "The inset hides the total." },
    { start: 40, end: 41, check: "A word plays twice." }]));
  // The editor kept this card, so what is wrong with it is theirs to decide. The rest of the edit is still repaired.
  expect(repairFindings()).toMatchObject([{ start: 40, end: 41, check: "A word plays twice." }]);
  expect(reviewNotes()).toEqual([check, "The inset hides the total."]);
});

it("on Less, a local review never forwards a finding outside the section the reviewer saw", () => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  setupEditWithWatch("none");
  const task = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Adjusted the chart", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.95 } }],
    timelineEdits: [{ label: "Chart", range: { start: 10, end: 20 } }],
  });
  const covered = { ...LEFT[1]!, start: 5, end: 30 };
  const outside = { ...LEFT[0]!, id: "outside", start: 45, end: 46, what: "Elsewhere" };
  leaveFindings(task, [covered, LEFT[0]!, outside]);
  done(task, "Done");
  const review = checks()[0]!;
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([covered, LEFT[0]]);
  done(review, JSON.stringify([
    { left: LEFT[0]!.id, fine: "Many" },
    { start: outside.start, end: outside.end, check: "The last sentence repeats." },
  ]));
  // No close playback, so the suspected clipped word still needs attention.
  expect(reviewNotes()).toEqual([LEFT[0]!.what]);
  expect(reviewRepairs()).toHaveLength(0);
});

it.each(["balanced", "more"] as const)("sends every unresolved closing measurement for verification on %s", checkIn => {
  app.ctx.repos.settings.update({ checkIn });
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  done(checks()[0]!, "[]");
  expect(repairFindings()).toEqual(LEFT.map(l => ({ start: l.start, end: l.end, check: l.what, unverified: true })));
  expect(reviewNotes()).toEqual([]);
});

it.each([false, true])("shows the review a word the pass kept unheard, and does nothing about it unless the review reports it (reported: %s)", reported => {
  const { task } = setupEditWithWatch("none");
  const slip: ClosingLeftover = { id: "slip-1", kind: "slip", start: 20, end: 20.4, what: "A word breaks off, kept without hearing it: “All— the”", kept: true };
  leaveFindings(task, [slip, LEFT[1]!]);
  done(task, "Done");
  const [check] = checks();
  expect(watchReviewCheckContext(app.ctx, check!).final!.closingCheckLeft).toEqual([slip, LEFT[1]]);
  expect(taskPrompt(app.ctx, check!).systemPrompt).toContain("it stays unless you report it");
  const report = { start: 20, end: 20.4, check: "“All” breaks off." };
  done(check!, JSON.stringify(reported ? [{ left: slip.id, ...report }] : []));
  expect(repairFindings()).toEqual([...reported ? [report] : [], { start: 30, end: 33, check: LEFT[1]!.what, unverified: true }]);
  expect(reviewNotes()).toEqual([]);
});

it("sends reported defects and omitted measurements to the same repair with their verification status", () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  leaveFindings(task, LEFT);
  done(task, "Done");
  const [check] = checks();
  expect(watchReviewCheckContext(app.ctx, check!).final!.closingCheckLeft.map(l => l.id)).toEqual(["join-12-in", "rp1", "sil1"]);
  heard(check!, 35, 50);
  done(check!, JSON.stringify([
    { start: 11.6, end: 12.4, changeId: graphicChange.id, spot: 0, left: "join-12-in", check: "“Many” loses its start as the card comes in." },
    { left: "sil1", fine: "A pause while the chart builds on screen." },
  ]));
  // The reported one in the review's words, the one it left unsaid as the check said it, the cleared one not at all.
  const findings = repairFindings();
  expect(findings).toMatchObject([
    { start: 11.6, end: 12.4, changeId: graphicChange.id, spot: 0, check: "“Many” loses its start as the card comes in." },
    { start: 30, end: 33, check: LEFT[1]!.what, unverified: true },
  ]);
  expect(findings[0]!.unverified).toBeFalsy();
  expect(reviewNotes()).toEqual([]);
});

// The review heard a stretch of the edit as the viewer will (`edit_heard`, logged by its listens).
const heard = (check: Task, from: number, to: number) =>
  appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(check.id)!, { type: "log", text: "", data: { kind: "edit_heard", confirmed: true, version: head().version, from, to } });

it("sends a measurement for verification when the reviewer cleared it without hearing it close up", () => {
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(1));
  done(task, "Done");
  const [check] = checks();
  // A minute of the edit heard at once, then the silence alone: the restart's clear doesn't count, the silence's does.
  heard(check!, 0, 60);
  heard(check!, 38, 44);
  done(check!, JSON.stringify([
    { left: "rp1", fine: "“we strongly support” plays once." },
    { left: "sil1", fine: "A pause while the chart builds on screen." },
  ]));
  expect(repairFindings()).toEqual([{ start: 30, end: 33, check: LEFT[1]!.what, unverified: true }]);
  expect(reviewNotes()).toEqual([]);
});

it("clears a picture finding on a close watch, never on a listen alone", () => {
  const watched = (check: Task, from: number, to: number) =>
    appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(check.id)!, { type: "log", text: "", data: { kind: "edit_watched", confirmed: true, watched: true, version: head().version, from, to } });
  const pictures: ClosingLeftover[] = [
    { id: "pic1", kind: "picture", start: 14, end: 15, what: "A picture shows for only a moment" },
    { id: "pic2", kind: "picture", start: 40, end: 41, what: "A recording leaves the picture while it still shows what it showed" },
  ];
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, pictures);
  done(task, "Done");
  const [check] = checks();
  // The first is watched close up. The second is only heard: sound says nothing of a picture that flashes by.
  watched(check!, 10, 20);
  heard(check!, 36, 46);
  done(check!, JSON.stringify([
    { left: "pic1", fine: "The card holds for a full second and reads." },
    { left: "pic2", fine: "“and that is the whole story”" },
  ]));
  expect(repairFindings()).toEqual([{ start: 40, end: 41, check: pictures[1]!.what, unverified: true }]);
  expect(reviewNotes()).toEqual([]);
});

it("hands the review each graphic it plays and where a hand-off asked for one the style doesn't have", () => {
  const { task } = setupEditWithWatch("none");
  createTask(app.ctx, {
    projectId, kind: "hand_off", agent: "gemini", instruction: "Build the cards. Use gfx_mb_split with Matt in the left 62% for the NSA advisory. Keep stats.",
    context: { checksTaskId: task.id }, createdBy: { type: "scarlet", name: "Scarlet" }, state: "done",
  });
  app.ctx.repos.projects.putMedia(projectId, { id: "screen", name: "screen.mov", path: "screen.mov", kind: "video", duration: 600, hasAudio: false }, "ready");
  done(task, "Done");
  const final = watchReviewCheckContext(app.ctx, checks()[0]!).final!;
  expect(final.graphics).toEqual([{ start: 10, end: 20, name: "card" }]);
  expect(final.askedOffStyle).toEqual([{ graphic: "gfx_mb_split", asked: ["Use gfx_mb_split with Matt in the left 62% for the NSA advisory."] }]);
  // A screen recording the edit doesn't play is still one whose outline the review reads.
  expect(final.recordings).toEqual(expect.arrayContaining([expect.objectContaining({ mediaId: "screen", plays: false }), expect.objectContaining({ mediaId: "cam", plays: true })]));
});

it("tells the review which stretches are the editor's own saved shots, and the repair which findings fall in one", () => {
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
  done(task, "Done");
  const check = checks()[0]!, told = watchReviewCheckContext(ctx, check).final!;
  expect(told.savedShots).toEqual([{ start: 10, end: 20, name: "Me beside a card", when: "a post beside me" }]);
  // One that ends where the shot starts is about the picture before it.
  done(check, JSON.stringify([{ start: 6, end: 10, check: "The page before it is blank." }, { start: 12, end: 18, check: "The card is too tall and meets your mic." }, { start: 40, end: 41, check: "A word is cut off." }]));
  expect(repairFindings()).toEqual([{ start: 6, end: 10, check: "The page before it is blank." }, { start: 12, end: 18, check: "The card is too tall and meets your mic.", savedShot: "Me beside a card" }, { start: 40, end: 41, check: "A word is cut off." }]);
  expect(JSON.stringify(taskPrompt(ctx, reviewRepairs()[0]!))).toContain("a fix changes what it shows");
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
  done(task, "Done");
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBe(true);
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBe(true);
  expect(taskPrompt(ctx, check).systemPrompt).toContain("overviewPage");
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
  done(task, "Done");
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
  done(task, "Done");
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

it("looks at the pictures of a first cut saved as one whole video, and checks a repaired one again", () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "card", name: "card.mov", path: "card.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  const task = makeEdit("first-cut");
  saveWholeVideo(task, { name: "Graphics", clip: { id: "g1", mediaId: "card", timelineIn: 10, sourceOut: 10 } });
  done(task, "Done");
  const check = checks()[0]!;
  expect(check.context.pictureReview).toBe(true);
  expect(watchReviewCheckContext(ctx, check).final!.pictureReview).toBe(true);
  expect(taskPrompt(ctx, check).systemPrompt).toContain("overviewPage");
  done(check, JSON.stringify([{ start: 10, end: 20, check: "The old card lingers.", picture: "The card names a different source." }]));
  const repair = saveTask(ctx, { ...reviewRepairs()[0]!, state: "running" });
  proposeChange(ctx, localUser(ctx), projectId, { taskId: repair.id, intent: "requested", fromVersion: head().version, description: "Shortened the card", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { sourceOut: 7 } }], timelineEdits: [{ label: "Shorter card", range: { start: 10, end: 17 } }] });
  done(repair, "Shortened the card.");
  expect(checks()).toHaveLength(2);
  expect(watchReviewCheckContext(ctx, checks()[1]!).final!.verifyPictures).toBe(true);
});

it.each([
  ["moves a picture", { g1: { timelineIn: 12 } }, true],
  ["leaves the pictures be", { raw: { volume: 0.5 } }, undefined],
] as const)("looks at the pictures after a later save of the whole video only when it %s", (what, patches, looks) => {
  const { ctx } = app;
  done(setupEditWithWatch("none").task, "Done");
  const task = makeEdit(), tl = head();
  const tracks = tl.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ ...c, ...(patches as Record<string, object>)[c.id] })) }));
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Saved the video", skipRender: true,
    timeline: { ...tl, tracks }, timelineEdits: [{ label: what, range: { start: 10, end: 22 } }] });
  done(task, "Done");
  expect(checks()[1]!.context.pictureReview).toBe(looks);
});

it("keeps the first cut Scarlet assembles with a synced second camera out of picture review", () => {
  const { ctx } = app;
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "screen.mp4", path: "screen.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "inset", name: "camera.mp4", path: "camera.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  const task = makeEdit("first-cut");
  saveWholeVideo(task, { name: "Camera", clip: { id: "speaker", mediaId: "inset", timelineIn: 0, sourceOut: 60 } }, true);
  done(task, "Done");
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
  done(task, "Done");
  const check = checks()[0]!;
  expect(watchReviewCheckContext(ctx, check).final!.graphics).toEqual([
    { start: 10, end: 20, name: "card", fromStyle: "chart", readabilityWarningCount: 2 },
    { start: 32, end: 34, name: "card", fromStyle: "chart", readabilityWarningCount: 2 },
  ]);
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).not.toContain("private-capture.png");
  expect(prompt.systemPrompt).toContain("readabilityWarningCount");
});

it("keeps a request narrowed to local pauses out of picture review even after a picture was placed", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const saved = ctx.repos.tasks.get(task.id)!;
  saveTask(ctx, { ...saved, context: { ...saved.context, dialogueOperation: "local-pauses" } });
  done(task, "Done");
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
  done(task, "Done");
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
  done(task, "Done");
  const final = watchReviewCheckContext(ctx, checks()[0]!).final!;
  expect(final.scope).toEqual([{ start: 1, end: 30.067 }]);
  expect(final.graphics).toEqual([{ start: 10, end: 20, name: "revised", readabilityWarningCount: 1 }]);
});

it("checks a single placed graphic without transcript text, leaving a later audio review unchanged", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { ...ctx.repos.projects.getMedia("card")!,
    graphic: { source: "graphics/design/index.html", readabilityWarnings: ["small text"] } }, "ready");
  done(task, "Done");
  const card = { start: 10, end: 20, name: "card" };
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.graphics).toEqual([{ ...card, readabilityWarningCount: 1 }]);
  const audio = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: audio.id, intent: "requested", description: "Lower volume", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.5 } }],
  });
  done(audio, "Done");
  const check = checks().find(t => t.context.checksTaskId === audio.id)!;
  expect(watchReviewCheckContext(ctx, check).final!.graphics).toEqual([card]);
  expect(taskPrompt(ctx, check).systemPrompt).not.toContain("readabilityWarningCount");
});

it("keeps timing revisions inside the original mark even when the card moved outside it", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  done(task, "Added");
  const later = makeEdit();
  saveTask(ctx, { ...later, context: { ...later.context, markedRange: { start: 10, end: 20, version: head().version } } });
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: later.id, intent: "requested", description: "Move card", skipRender: true,
    ops: [{ op: "moveClip", clipId: "g1", timelineIn: 21 }],
  });
  done(later, "Moved");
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
  done(task, "Done");
  expect(warm).not.toHaveBeenCalled();
  const final = watchReviewCheckContext(ctx, checks()[0]!).final!;
  expect(final.broll).toEqual([{ start: 12, end: 22, name: "demo_clip" }]);
  await vi.waitFor(() => expect(warm).toHaveBeenCalledOnce());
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
  done(task, "Done");
  const check = checks()[0]!;
  expect(watchReviewCheckContext(ctx, check).final!.betweenVisuals).toEqual({ total: 2, passages: [
    { start: 20, end: 30, transcript: "The first test doubled yield." },
    { start: 34, end: 36, transcript: "Next comparison", baseFramingCutAtEnd: true },
  ] });
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain("The first test doubled yield.");
  expect(prompt.systemPrompt).toContain("A gap alone is not a finding");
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
  done(task, "Done");
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.betweenVisuals?.passages).toMatchObject([{
    start: 20, end: 23, transcript: "aside", baseFramingCutAtStart: true, baseFramingCutAtEnd: true,
    baseFraming: { before: { cropRight: 0.2 }, first: { cropRight: 0 }, last: { cropLeft: 0 }, after: { cropLeft: 0.25 } },
  }]);
  expect(final.graphicEndings).toEqual([{ start: 10, end: 20, lastWords: "result consequences" }]);
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain("result consequences");
  expect(prompt.systemPrompt).toContain("graphicEndings");
  expect(prompt.systemPrompt).not.toContain("recordingSplices");
});

it.each(["none", "first-cut"] as const)("reviews and repairs omissions between visuals only inside the mark (dialogue: %s)", dialogueOperation => {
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
  done(task, "Done");
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.scope).toEqual([{ start: 21, end: 55 }]);
  expect(final.betweenVisuals?.passages).toEqual([{ start: 25, end: 47, transcript: "The company disagreed." }]);
  const inside = { start: 34, end: 35, check: "The quoted reply is missing." };
  const first = { start: 21, end: 22, check: "Missing label on the first frame." };
  const clipped = { start: 54, end: 56, check: "The exhibit cuts off." };
  done(check, JSON.stringify([
    first, inside, clipped, { start: 19, end: 21, check: "Before the selection." },
    { start: 55, end: 57, check: "After the selection." }, { start: 55, check: "Past the last frame." },
    { start: 57, end: 59, check: "Outside the selection." },
    { start: 56, end: 58, check: "An unrelated question?", needsInput: true },
    { start: 19, end: 21.5, check: "Which opening?", needsInput: true },
  ]));
  expect(head().markers).toMatchObject([{ kind: "todo", time: 21, text: "Which opening?" }]);
  expect(repairFindings()).toEqual([first, inside, { ...clipped, end: 55 }]);
  expect(reviewRepairs()[0]!.context.reviewRepair?.pictureScope).toEqual(final.scope);
  expect(ctx.repos.tasks.get(task.id)!.reviewPlayback?.unwatched).toEqual(final.scope);

  const repair = saveTask(ctx, { ...reviewRepairs()[0]!, state: "running" });
  const before = head().version;
  const place = (at: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", description: "Show the reply", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "reply", kind: "media", mediaId: "card", timelineIn: at, sourceIn: 0, sourceOut: 2 } }],
  });
  expect(() => place(57)).toThrow(/reported passages/);
  expect(() => place(40)).toThrow(/reported passages/);
  expect(head().version).toBe(before);
  expect(place(34).change).toMatchObject({ state: "approved", autoApplied: true });
  const shift = (timelineIn: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", description: "Adjust the reply after checking it", skipRender: true,
    ops: [{ op: "moveClip", clipId: "reply", timelineIn }],
  });
  expect(() => shift(57)).toThrow(/reported passages/);
  expect(shift(33).change).toMatchObject({ state: "approved", autoApplied: true });
  expect(shift(34).change).toMatchObject({ state: "approved", autoApplied: true });
  expect(() => shift(40)).toThrow(/reported passages/);
  // Replacing a graphic keeps its ID. Checking and refining its framing still belongs to the repair.
  ctx.repos.projects.putMedia(projectId, { ...ctx.repos.projects.getMedia("card")!, id: "revision", name: "revised.mov" }, "ready");
  const revise = (clipId: string, patch: { mediaId?: string; opacity?: number }) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", description: "Refine the exhibit", skipRender: true,
    ops: [{ op: "updateClip", clipId, patch }],
  });
  expect(revise("exhibit22", { mediaId: "revision" }).change.state).toBe("approved");
  expect(revise("exhibit22", { opacity: 0.9 }).change.state).toBe("approved");
  // A different request's picture is protected even if a split gives part of it a new ID.
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: makeEdit().id, intent: "requested", description: "Add a separate label", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "other", kind: "media", mediaId: "card", timelineIn: 31, sourceIn: 0, sourceOut: 2 } }],
  });
  expect(() => revise("other", { opacity: 0.5 })).toThrow(/reported passages/);
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", description: "Split and add the closing note", skipRender: true,
    ops: [
      { op: "splitClip", clipId: "other", at: 32, newClipId: "right" },
      { op: "addClip", trackId: "v2", clip: { id: "last", kind: "media", mediaId: "card", timelineIn: 53, sourceIn: 0, sourceOut: 2 } },
    ],
  });
  expect(() => revise("right", { opacity: 0.5 })).toThrow(/reported passages/);
  expect(revise("last", { opacity: 0.9 }).change.state).toBe("approved");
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
  done(task, "Done");
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.betweenVisuals?.passages).toMatchObject([{
    start: 20, end: 26.5, lastBaseMove: {
      atReturn: { at: 20, x: 0, scale: 1 }, from: { at: 26.5, x: 0, scale: 1 }, to: { at: 27.25, x: 0.1, scale: 1.25 },
    },
  }]);
  const prompt = taskPrompt(ctx, check);
  expect(prompt.systemPrompt).toContain("lastBaseMove");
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
  done(task, "Done");
  const check = checks()[0]!, final = watchReviewCheckContext(ctx, check).final!;
  expect(final.betweenVisuals).toBeUndefined();
  expect(final.recordingSplices).toEqual({ total: 1, joins: [{ at: 24, mediaId: "recording", fromSource: 4, toSource: 9 }] });
  expect(taskPrompt(ctx, check).instruction).toContain("fromSource");
});

it("reviews the exact source selection when its placement plays backwards", () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  const tl = head();
  const camera = tl.tracks.find(t => t.id === "v1")!.clips[0]!;
  if (camera.kind !== "media") throw new Error("Expected a camera clip");
  camera.reverse = true;
  const project = app.ctx.repos.projects.get(projectId)!;
  const markedRange = { mediaId: "cam", start: 42, end: 48 };
  expect(markedPictureScope(project, tl, { ...task, context: { markedRange } }, [graphicChange], () => tl, 60))
    .toEqual([{ start: 12, end: 18 }]);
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

it.each([
  ["request inline media budget exceeded: request media exceeds limit 25165824", 2],
  ["Not signed in to Gemini.", 1],
])("tries a failed final review once more where that can help, and says so if it stands (%s)", (error, tries) => {
  const { task } = setupEditWithWatch("none");
  const said = () => app.ctx.repos.taskEvents.list(task.id, "conversation").filter(e => e.data?.warning).map(e => e.text);
  done(task, "Done");
  for (let n = 1; n <= tries; n++) {
    expect(checks()).toHaveLength(n);
    expect(said()).toEqual([]);
    app.ctx.db.transaction(() => completeTask(app.ctx, checks()[n - 1]!, { state: "failed", error }), "immediate")();
  }
  expect(checks()).toHaveLength(tries);
  expect(said()).toEqual(["The final review couldn’t finish. Your edit is saved, but it wasn’t checked."]);
});

it("leaves an unmatched measurement in the audit when the final review fails", () => {
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(1, 2));
  done(task, "Done");
  app.ctx.db.transaction(() => completeTask(app.ctx, app.ctx.repos.tasks.get(checks()[0]!.id)!, { state: "failed", error: "Signed out" }), "immediate")();
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
  expect(app.ctx.repos.tasks.get(task.id)?.repeatAudit?.left).toEqual([LEFT[1]]);
  expect(reviewNotes()).toEqual([]);
  expect(reviewRepairs()).toHaveLength(0);
});

it("starts final review when the last open proposal is rejected", () => {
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
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({
    finalReview: true, version: watchedVersion, checksTaskId: task.id,
  }) })]);
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual(LEFT.slice(0, 1));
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
  done(resumed, "Done");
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
  done(resumed, "Done");
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
});

it("reviews a pass that waited on the editor's calls once it goes in", () => {
  const { task } = setupEditWithWatch("none");
  const ts = new Date().toISOString();
  const pass = { id: "chg_pass", projectId, fromVersion: head().version, toVersion: head().version, description: "Dialogue pass",
    author: { type: "agent", name: "Codex" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], taskId: task.id, createdAt: ts, updatedAt: ts };
  app.ctx.repos.changes.put(pass as unknown as Change);
  done(task, "Done");
  expect(checks()).toHaveLength(0);
  app.ctx.repos.changes.put({ ...app.ctx.repos.changes.get(pass.id)!, state: "approved" });
  reviewAppliedPass(app.ctx, { projectId, taskId: task.id });
  expect(checks()).toEqual([expect.objectContaining({ context: expect.objectContaining({ checksTaskId: task.id, finalReview: true }) })]);
});

it("ends a note longer than an edit's card holds at a word, and flags the rest of the review's findings with it", () => {
  const long = "The cut removes 'But quantum,' leaving the sentence starting abruptly on 'computers have always been something that's coming around the corner.'";
  expect(fitCheck(long)).toBe("The cut removes 'But quantum,' leaving the sentence starting abruptly on 'computers have always been something that's…");
  expect(fitCheck(long).length).toBeLessThanOrEqual(120);
  expect(fitCheck("  Plays twice:\n “we strongly” ")).toBe("Plays twice: “we strongly”");
});

it("gives a reviewer without playback the editor's answers and records an empty review as unverified", () => {
  const { task } = setupEditWithWatch("none");
  const { ctx } = app;
  const waiting = appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, { type: "question", text: "Replace the introduction?" }).task;
  const answer = "Leave the opening alone. Only use the chart.";
  const queued = appendTaskEvent(ctx, waiting, { type: "answer", text: answer }).task;
  saveTask(ctx, { ...queued, state: "running" });
  done(task, "Made the chart.");
  const check = checks()[0]!;
  expect(check.agent).toBe("codex");
  const prompt = taskPrompt(ctx, check);
  expect(prompt.instruction).toContain(answer);
  expect(prompt.systemPrompt).toContain("timeline_join_audit");
  expect(prompt.systemPrompt).not.toMatch(/Hear every join|watch_video|source_audio|playback_confirm/);
  done(check, "[]");
  const all = [{ start: 0, end: 60 }];
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({ version: head().version, status: "unverified", unheard: all, unwatched: all });
  expect(head().markers).toHaveLength(0);
});

it.each([false, true])("distinguishes unverified picture and sound on the pinned edit (complete %s)", complete => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  const check = checks()[0]!;
  const version = head().version;
  const record = (data: Record<string, unknown>) => appendTaskEvent(app.ctx, check, { type: "log", text: "", data });
  record({ kind: "edit_heard", version, from: 0, to: 60 }); // Old delivery, never confirmed.
  record({ kind: "edit_heard", version: "wrong", confirmed: true, watched: true, from: 0, to: 60 });
  record({ kind: "edit_watched", version, confirmed: true, watched: true, from: 0, to: 25 });
  record({ kind: "edit_heard", version, confirmed: true, watched: true, from: 25, to: 60 });
  if (complete) heard(check, 0, 25);
  done(check, "[]");
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback).toEqual({
    version, status: complete ? "complete" : "partial", unheard: complete ? [] : [{ start: 0, end: 25 }], unwatched: [],
  });
});

it("honors disabled playback tools and records a review that never returned a readable result", () => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  const check = checks()[0]!;
  const reviewer = { ...check, agent: "gemini" as const, model: "gemini-4-neon" };
  expect(taskPrompt(app.ctx, reviewer).systemPrompt).toContain("watch_video");
  app.ctx.options.env!.SCARLET_AGENT_CAPS = JSON.stringify({ videoFiles: false, audioFiles: false, images: false });
  expect(taskPrompt(app.ctx, reviewer).systemPrompt).not.toMatch(/watch_video|source_audio|frame_contact_sheet_batch/);
  done(check, "invalid");
  expect(checks()).toHaveLength(2);
  done(checks()[1]!, "still invalid");
  expect(app.ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
});

function editScreenWithCuts(times: number[]) {
  const { ctx } = app;
  const task = makeEdit("first-cut");
  ctx.repos.settings.update({ checkIn: "less" });
  ctx.repos.projects.putMedia(projectId, { id: "screen", name: "screen.mp4", path: "screen.mp4", kind: "video",
    width: 1920, height: 1080, duration: 90, hasAudio: true }, "ready");
  const cells = Buffer.alloc(64 * 36 / 8, 255).toString("base64");
  vi.spyOn(pictureCuts, "cachedPictureCuts").mockImplementation((_ctx, media) =>
    media.id === "screen" ? times.map(at => ({ at, share: 1, cells })) : undefined);
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Add the screen recording", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "screen-1", kind: "media", mediaId: "screen", sourceIn: 0, sourceOut: 60, timelineIn: 0 } }],
    timelineEdits: [{ label: "Screen recording", range: { start: 0, end: 60 } }],
  });
  done(task, "Done");
  return task;
}

it("on Less, a lost reviewer and its interrupted retry do not turn a recording's own changes into flags", () => {
  const { ctx } = app;
  const task = editScreenWithCuts(Array.from({ length: 75 }, (_, i) => [1 + i * 0.7, 1.1 + i * 0.7]).flat());
  const fail = (review: Task) => ctx.db.transaction(() => completeTask(ctx, review,
    { state: "failed", interrupted: true, error: "Worker lost" }), "immediate")();
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toHaveLength(75);
  fail(checks()[0]!);
  expect(checks()).toHaveLength(2);
  fail(checks()[1]!);
  expect(ctx.repos.tasks.get(task.id)?.reviewPlayback?.status).toBe("unverified");
  expect(reviewNotes()).toEqual([]);
  expect(reviewRepairs()).toHaveLength(0);
});

it("on Less, a real flash inside a recording can be reported, and an edit that ends a beat late still gets a check", () => {
  editScreenWithCuts([1, 1.1, 4, 4.1, 59.9]);
  const review = checks()[0]!;
  const left = watchReviewCheckContext(app.ctx, review).final!.closingCheckLeft;
  expect(left.map(l => l.start)).toEqual([1, 4, 59.9]);
  done(review, JSON.stringify([{ left: left[0]!.id, start: 1, end: 1.1, check: "The recording flashes to a different window." }]));
  const findings = repairFindings();
  expect(findings).toMatchObject([
    { start: 1, end: 1.1, check: "The recording flashes to a different window." },
    { start: 59.9, check: left[2]!.what, unverified: true },
  ]);
  expect(findings[0]!.unverified).toBeFalsy();
  expect(reviewNotes()).toEqual([]);
});

it.each(["volume", "split", "ripple"] as const)("on Less, a %s edit leaves an accepted flash settled while a new use still gets checked", kind => {
  const { ctx } = app;
  ctx.repos.settings.update({ checkIn: "less" });
  const { task } = setupEditWithWatch("none");
  ctx.repos.projects.putMedia(projectId, { id: "b", name: "shot.mp4", path: "shot.mp4", kind: "video",
    width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  const add = (owner: Task, t: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: owner.id, intent: "requested", description: "Insert a shot", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: `b-${t}`, kind: "media", mediaId: "b", sourceIn: 0, sourceOut: 0.25, timelineIn: t, volume: 0 } }],
    timelineEdits: [{ label: "Insert", range: { start: t, end: t + 0.25 } }],
  }).change;
  const first = add(task, 25);
  done(task, "Done");
  const review = checks()[0]!;
  const flash = watchReviewCheckContext(ctx, review).final!.closingCheckLeft[0]!;
  done(review, JSON.stringify([{ left: flash.id, start: flash.start, end: flash.end, changeId: first.id, spot: 0,
    check: "Do you want to keep this brief insert as a flashback?", needsInput: true }]));
  const flag = ctx.repos.changes.get(first.id)!.flags![0]!;
  keepEdits(ctx, projectId, { threadId: task.id, edits: [{ changeId: first.id, spot: flag.spot, recheck: flag.at }] });
  const next = makeEdit("first-cut");
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: next.id, intent: "requested", description: "Adjust the camera clip", skipRender: true,
    ops: kind === "volume" ? [{ op: "updateClip", clipId: "raw", patch: { volume: 0.5 } }]
      : kind === "split" ? [{ op: "splitClip", clipId: "raw", at: 23, newClipId: "tail" }]
        : [{ op: "rippleDelete", start: 22, end: 23 }],
    timelineEdits: [{ label: "Camera", range: { start: 0, end: 60 } }],
  });
  const second = add(next, 35);
  done(next, "Done");
  expect(watchReviewCheckContext(ctx, checks()[1]!).final!.closingCheckLeft).toHaveLength(2);
  done(checks()[1]!, "[]");
  expect(ctx.repos.changes.get(first.id)!.flags).toHaveLength(1);
  expect(ctx.repos.changes.get(second.id)!.flags).toBeUndefined();
  expect(reviewNotes()).toEqual([flag.check]);
  expect(repairFindings()).toMatchObject([{ start: 35, end: 35.25, unverified: true }]);
});

it.each(["balanced", "less"] as const)("preserves a measured quick scene switch on %s", checkIn => {
  app.ctx.repos.settings.update({ checkIn });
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
  if (checkIn === "less") {
    // A full page of earlier leads must never push a flash out of the review or its fallback.
    leaveFindings(task, Array.from({ length: CLOSING_LEFTOVERS_MOST }, (_, i) =>
      ({ ...LEFT[1]!, id: `rp-${i}`, start: i / 4, end: i / 4 + 2 })));
  }
  done(task, "Done");
  const [check] = checks();
  const final = watchReviewCheckContext(ctx, check!).final!;
  expect(final.closingCheckLeft).toHaveLength(checkIn === "less" ? CLOSING_LEFTOVERS_MOST : 1);
  expect(final.closingCheckLeft.at(-1)).toMatchObject({ kind: "picture", start: 30, end: 30.25, what: "A shot shows for only 0.25 s before switching" });
  // A missed flash still gets checked without asking the editor to investigate it.
  done(check!, "[]");
  expect(repairFindings()).toEqual([{ start: 30, end: 30.25, check: "A shot shows for only 0.25 s before switching", unverified: true }]);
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
  done(task, "Done");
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
  done(task, "Done");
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
  done(task, "Done");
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
  done(task, "Done");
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
  done(task, "Done");
  const review = checks()[0]!;
  const what = gap ? "A fade reveals the shot beneath in the 1.00 s gap between “Chart” and “Report”"
    : "A fade reveals the shot beneath where “Chart” meets “Report”";
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([
    { id, kind: "picture", start: 30, end: 30 + gap, what },
  ]);
  done(review, "[]");
  expect(repairFindings()).toEqual([{ start: 30, end: 30 + gap, check: what, unverified: true }]);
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
  done(task, "Done");
  expect(watchReviewCheckContext(ctx, checks()[0]!).final!.closingCheckLeft).toEqual([]);
  done(checks()[0]!, "[]");
  const next = makeEdit();
  proposeChange(ctx, localUser(ctx), projectId, {
    taskId: next.id, intent: "requested", description: "Lower the volume", skipRender: true,
    ops: [{ op: "updateClip", clipId: "raw", patch: { volume: 0.5 } }],
  });
  done(next, "Done");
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
  done(task, "Done");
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
  done(task, "Done");
  const review = checks()[0]!;
  expect(watchReviewCheckContext(ctx, review).final!.closingCheckLeft).toEqual([
    expect.objectContaining({ id: "picture-brief:b@0.1:2", start: 35 }),
  ]);
  done(review, "[]");
  expect(repairFindings()).toMatchObject([{ start: 35, end: 35.25, unverified: true }]);
  expect(reviewNotes()).toEqual([]);
});

it("respects explicitly kept brief-picture ids during final review", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "b1", name: "b1.mp4", path: "b1.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "b2", name: "b2.mp4", path: "b2.mp4", kind: "video", width: 1920, height: 1080, duration: 10, hasAudio: false, hasAlpha: false }, "ready");
  proposeChange(ctx, user, projectId, {
    taskId: task.id, intent: "requested", description: "Add B-roll", skipRender: true,
    ops: [
      { op: "addTrack", track: { id: "v_broll", kind: "video", name: "B-roll", clips: [] } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip1", kind: "media", mediaId: "b1", sourceIn: 0, sourceOut: 5, timelineIn: 25, volume: 0 } },
      { op: "addClip", trackId: "v_broll", clip: { id: "clip2", kind: "media", mediaId: "b2", sourceIn: 0, sourceOut: 5, timelineIn: 30.25, volume: 0 } },
    ],
    timelineEdits: [{ label: "B-roll sequence", range: { start: 25, end: 35.25 } }],
  });
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, {
    type: "log", text: "", data: { kind: "repeat_kept", version: head().version, ids: ["picture-brief:cam@30.1"] },
  });
  done(task, "Done");
  const [check] = checks();
  expect(watchReviewCheckContext(ctx, check!).final!.closingCheckLeft).toEqual([]);
});

it("yields outside the completion lock, then saves 21 findings without projecting their history twice", async () => {
  // Too large for readers to share, so each read of a version counts.
  vi.spyOn(app.ctx.repos.versions, "cachedSize").mockReturnValue(9 * 1024 * 1024);
  const { task, graphicChange } = setupEditWithWatch("none");
  done(task, "Added a chart.");
  const check = checks()[0]!;
  const { ctx } = app;
  const summary = JSON.stringify(Array.from({ length: 21 }, (_, i) => ({
    start: 12 + i / 10, end: 14 + i / 10, check: `Should detail ${i} use the quarterly figure?`, changeId: graphicChange.id, spot: 0, needsInput: true,
  })));
  // Let the edit's independent picture warm-up finish before measuring the check's own history.
  await new Promise(resolve => setImmediate(resolve));
  const get = ctx.repos.versions.get.bind(ctx.repos.versions);
  const pastReads: boolean[] = [];
  vi.spyOn(ctx.repos.versions, "get").mockImplementation((id, version) => {
    if (version === graphicChange.fromVersion) pastReads.push(ctx.db.inTransaction);
    return get(id, version);
  });
  let served = false;
  setImmediate(() => { served = !ctx.db.inTransaction && ctx.repos.tasks.get(check.id)?.state === "queued"; });
  const result = await app.app.request("/api/tasks/" + check.id + "/complete", {
    method: "POST", headers: { Authorization: "Bearer " + accessToken(ctx), "Content-Type": "application/json" },
    body: JSON.stringify({ state: "done", summary }),
  });
  expect(result.status).toBe(200);
  expect(served).toBe(true);
  expect(ctx.repos.changes.get(graphicChange.id)?.flags).toHaveLength(21);
  expect(pastReads).toEqual([false]);
});

it("discards a prepared review when edits are flagged on the same working version before commit", async () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  done(task, "Added the chart.");
  const { ctx } = app;
  const prepared = await prepareWatchCompletion(ctx, checks()[0]!, "[]");
  expect(prepared).toBeDefined();
  expect(currentProjection(ctx, prepared)).toBe(prepared);
  flagEdit(ctx, projectId, task, { changeId: graphicChange.id, spot: 0, check: "Read the title." });
  expect(currentProjection(ctx, prepared)).toBeUndefined();
});

it("queues one repair for missed dialogue and leaves only the unanswered choice for the editor", () => {
  const { ctx } = app;
  const { task, watchedVersion, graphicChange } = setupEditWithWatch("none");
  const findings = [
    { start: 5, end: 6, check: "An abandoned syllable plays before the sentence." },
    { start: 31, end: 33, check: "The first attempt is still playing." },
    { start: 32, end: 34, check: "An unfinished phrase plays before the retake." },
    { start: 41, end: 43, check: "The question has two repeated words." },
    { start: 41, end: 42, check: "The first word plays twice." },
    { start: 42, end: 43, check: "The next word also plays twice." },
    { start: 12, end: 14, changeId: graphicChange.id, spot: 0, check: "The chart title is cropped." },
  ];
  const choice = { start: 25, end: 26, check: "Which sponsor should go here?", needsInput: true };
  done(task, "Edited the interview and placed the chart.");
  const check = checks()[0]!;
  done(check, JSON.stringify([...findings, choice, choice]));
  expect(reviewRepairs()).toHaveLength(1);
  const repair = reviewRepairs()[0]!;
  expect(repair).toMatchObject({
    state: "queued", agent: task.agent, createdBy: { type: "scarlet" },
    context: { threadId: task.id, branch: task.context.branch,
      reviewRepair: { version: watchedVersion, reviewId: check.id, asked: task.instruction, findings } },
  });
  expect(reviewNotes()).toEqual([choice.check]);
  expect(head().tracks[0]!.clips).toHaveLength(1);
  checkWatchReviews(ctx, ctx.repos.tasks.get(check.id)!);
  expect(reviewRepairs()).toHaveLength(1);
  const active = saveTask(ctx, { ...repair, state: "running" });
  const prompt = taskPrompt(ctx, active);
  expect(prompt.instruction).toContain(findings[0]!.check);
  expect(prompt.instruction).toContain("Edited the interview and placed the chart.");
  // The model identifies the false start inside the observation, leaving the rest of the phrase alone.
  const result = submitDialogueCuts(ctx, localUser(ctx), projectId, {
    fromVersion: head().version, taskId: active.id, description: "Removed a false start",
    cuts: [{ start: 5, end: 5.4, review: false, kind: "retake", reason: "The sentence starts again." }],
  });
  expect(result.changes).toMatchObject([{ state: "approved", autoApplied: true, threadId: task.id }]);
  expect(head().tracks[0]!.clips[1]).toMatchObject({ sourceIn: 5.4 });
  const picture = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: active.id, intent: "requested", description: "Fitted the title", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.95 } }],
  });
  expect(picture.change).toMatchObject({ state: "approved", autoApplied: true, threadId: task.id });
  done(active, "Repaired the dialogue and chart.");
  expect(checks()).toHaveLength(2);
  expect(checks()[1]!.context.checksTaskId).toBe(active.id);
  expect(reviewRepairs()).toHaveLength(1);
  expect(reviewNotes()).toEqual([choice.check]);
});

it("keeps distinct repair targets at the same time and drops exact duplicate observations", () => {
  const { task, graphicChange } = setupEditWithWatch("none");
  const latest = app.ctx.repos.tasks.get(task.id)!;
  const message = "Check the chart labels.";
  saveTask(app.ctx, { ...latest, context: { ...latest.context, message } });
  done(task, "Done");
  const first = { start: 12, end: 14, changeId: graphicChange.id, spot: 0, check: "The label is clipped." };
  const second = { ...first, spot: 1 };
  done(checks()[0]!, JSON.stringify([first, first, second]));
  expect(repairFindings()).toEqual([first, second]);
  expect(reviewRepairs()[0]!.context.reviewRepair?.asked).toBe(message);
});

it("repairs a problem whose unused fields the reviewer wrote as null, empty or wrong, or whose note runs long", () => {
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([
    { start: 5, end: 6, changeId: null, spot: null, needsInput: "null", check: "An abandoned syllable plays before the sentence." },
    { start: 14, end: null, left: "", needsInput: null, check: "The chart clips its top row." },
    { start: 31, end: 0, changeId: "", spot: "none", needsInput: "no", check: "The first attempt is still playing." },
    { start: 41, end: 43, needsInput: "N/A", check: "The question has two repeated words. ".repeat(19) },
    { start: 25, needsInput: "true", check: "Which sponsor should go here?" },
  ]));
  const findings = repairFindings();
  expect(findings).toEqual([
    { start: 5, end: 6, check: "An abandoned syllable plays before the sentence." },
    { start: 14, check: "The chart clips its top row." },
    { start: 31, check: "The first attempt is still playing." },
    { start: 41, end: 43, check: expect.stringMatching(/^(The question has two repeated words\. )+.*…$/) },
  ]);
  expect(findings[3]!.check.length).toBeLessThanOrEqual(600);
  expect(reviewNotes()).toEqual(["Which sponsor should go here?"]);
  expect(checks()).toHaveLength(1);
});

it("takes a clear that quotes more than a note holds", () => {
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(1));
  done(task, "Done");
  const [check] = checks();
  heard(check!, 25, 45);
  done(check!, JSON.stringify([
    { left: "rp1", fine: "“we strongly support” plays once. ".repeat(20) },
    { left: "sil1", fine: "A pause while the chart builds on screen." },
  ]));
  expect(reviewRepairs()).toHaveLength(0);
});

const repeated = { start: 41, end: 43, check: "The question has two repeated words." };
const chart = { start: 14, check: "The chart clips its top row." };
const flash = { start: 43.8, end: 44.5, check: "A stray frame of the desktop flashes." };

it.each<[string, unknown, object[]]>([
  ["lists both the same way", [repeated, { ...chart, start: "at 14 s" }], [repeated]],
  ["lists both", [chart, { ...repeated, start: 41.4 }], [chart, { ...repeated, start: 41.4 }, repeated]],
  ["lists another close by", [flash], [flash, repeated]],
  ["lists only the other", [chart], [chart, repeated]],
  ["finds nothing", [], [repeated]],
  ["can't be read", "The chart clips its top row.", [repeated]],
  ["fails", undefined, [repeated]],
])("logs a listed problem it can't read and reviews once more, then repairs every one it could read when that review %s", (_, second, repaired) => {
  const { task } = setupEditWithWatch("none");
  const logged = vi.spyOn(app.ctx, "log");
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([repeated, { ...chart, start: "at 14 s" }]));
  expect([checks().length, reviewRepairs().length]).toEqual([2, 0]);
  expect(logged.mock.calls.filter(([line]) => /1 listed problem couldn't be read/.test(line))).toHaveLength(1);
  if (second) done(checks()[1]!, JSON.stringify(second));
  else app.ctx.db.transaction(() => completeTask(app.ctx, checks()[1]!, { state: "failed", error: "Worker lost" }), "immediate")();
  expect(repairFindings()).toEqual(repaired);
  // There is no third.
  expect(checks()).toHaveLength(2);
});

const dimChart = () => void proposeChange(app.ctx, localUser(app.ctx), projectId, {
  taskId: makeEdit().id, intent: "requested", description: "Dimmed the chart", skipRender: true,
  ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.65 } }],
});

it.each<[string, () => void, object[]]>([
  ["dims the chart", dimChart, [repeated]],
  ["adds a section before them", insertNewSection, [{ ...repeated, start: 101, end: 103 }]],
])("repairs the problems it could read of a first review when another request %s before the second", (_, save, repaired) => {
  const { task } = setupEditWithWatch("none");
  const logged = vi.spyOn(app.ctx, "log");
  done(task, "Done");
  save();
  done(checks()[0]!, JSON.stringify([repeated, { start: 3, end: 16, check: "The opening runs long." }, { ...chart, start: "at 14 s" }]));
  done(checks()[1]!, "[]");
  expect(repairFindings()).toEqual(repaired);
  // At their times on the cut the second one looked at. It alone saw the opening as it is now.
  expect(reviewRepairs()[0]!.context.reviewRepair!.version).toBe(head().version);
  expect(logged.mock.calls.filter(([line]) => /1 problem .*first review/.test(line))).toHaveLength(1);
});

/** Another request, finished, that added a plot at 27 s to the video. A first cut's review repairs what it finds. */
function addPlot(seconds: number, dialogueOperation?: Task["context"]["dialogueOperation"]) {
  const { ctx } = app;
  const task = makeEdit(dialogueOperation);
  ctx.repos.projects.putMedia(projectId, { id: "plot", name: "plot.mov", path: "plot.mov", kind: "graphic", duration: 30, hasAudio: false }, "ready");
  const { change } = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Added a plot", skipRender: true,
    ops: [{ op: "addClip", trackId: "v2", clip: { id: "g2", kind: "media", mediaId: "plot", timelineIn: 27, sourceIn: 0, sourceOut: seconds } }],
    timelineEdits: [{ label: "Plot", range: { start: 27, end: 27 + seconds } }],
  });
  done(task, "Done");
  return change;
}

const foundFirst: [string, number, () => void, object, object, number | undefined][] = [
  ["outside what the second covers", 30, insertNewSection, { start: 21, end: 22.5 }, { start: 81, end: 82.5 }, 81],
  ["only within what it covered itself", 10, dimChart, { start: 22, end: 30 }, { start: 24, end: 30 }, undefined],
];
const shakes = "The camera shakes.";
/** The plot's request, reviewed twice: only the first one found the camera shaking. */
function reviewPlotTwice(seconds: number, save: () => void, found: object, dialogueOperation?: "first-cut") {
  setupEditWithWatch("none");
  const plot = addPlot(seconds, dialogueOperation);
  save();
  done(checks()[0]!, JSON.stringify([{ ...found, check: shakes }, { ...chart, start: "at 30 s" }]));
  done(checks()[1]!, "[]");
  return plot;
}

it.each(foundFirst)("repairs what a first review of a full edit found %s", (_, seconds, save, found, repaired) => {
  reviewPlotTwice(seconds, save, found, "first-cut");
  expect(repairFindings()).toEqual([{ ...repaired, check: shakes }]);
});

it.each(foundFirst)("brings the editor what a first review of a small request found %s", (_, seconds, save, found, _repaired, todoAt) => {
  const plot = reviewPlotTwice(seconds, save, found);
  expect(reviewRepairs()).toHaveLength(0);
  // On the plot's edit where it plays over that, and otherwise as a To do at its time.
  expect(app.ctx.repos.changes.get(plot.id)!.flags ?? []).toMatchObject(todoAt === undefined ? [{ check: shakes }] : []);
  expect(head().markers.filter(m => m.kind === "todo")).toMatchObject(todoAt === undefined ? [] : [{ time: todoAt, text: shakes }]);
});

it("asks the editor once about a moment both reviews ask about", () => {
  const { task } = setupEditWithWatch("none");
  const logged = vi.spyOn(app.ctx, "log");
  done(task, "Done");
  const sponsor = { start: 25, check: "Which sponsor should go here?", needsInput: true };
  const ending = { start: 55, end: 57, check: "Which closing take should play?", needsInput: true };
  done(checks()[0]!, JSON.stringify([sponsor, ending, repeated, { ...chart, start: "at 14 s" }]));
  const again = { ...ending, start: 57.5, end: 58, check: "Should the first or the second closing take play?" };
  done(checks()[1]!, JSON.stringify([again]));
  expect(reviewNotes().sort()).toEqual([again.check, sponsor.check]);
  expect(repairFindings()).toEqual([repeated]);
  expect(logged.mock.calls.filter(([line]) => /1 question .*first review/.test(line))).toHaveLength(1);
});

it("tells the editor once about a problem both reviews of a small request found, and about each other one", () => {
  setupEditWithWatch("none");
  addPlot(30);
  const covers = { start: 40, end: 43, check: "The plot covers your face while you talk." };
  const music = { start: 38, end: 55, check: "The music drowns your voice." };
  const twice = { start: 50, end: 51, check: "The word “so” plays twice." };
  done(checks()[0]!, JSON.stringify([covers, music, twice, { ...chart, start: "at 30 s" }]));
  // The second says two of them in words of its own. The music only plays at the same time.
  const again = [{ ...covers, end: 42.5, check: "Your face is hidden behind the plot." }, { ...twice, check: "You say “so” twice in a row." }];
  done(checks()[1]!, JSON.stringify(again));
  expect(checks()).toHaveLength(2);
  expect(reviewRepairs()).toEqual([]);
  expect(reviewNotes().sort()).toEqual([music.check, ...again.map(f => f.check)].sort());
});

it("asks what a first review asked on the edit it is about, though the second names only its own request's", async () => {
  const { graphicChange } = setupEditWithWatch("none");
  const plot = addPlot(30, "first-cut");
  const question = { start: 14, end: 16, check: "Should the card show the quarterly or the annual chart?", needsInput: true };
  done(checks()[0]!, JSON.stringify([question, { ...chart, start: "at 30 s" }]));
  const axis = { start: 30, end: 31, changeId: plot.id, spot: 0, check: "The plot clips its axis." };
  // As a host does, which reads the edits the answer names before it saves.
  const response = await app.app.request(`/api/tasks/${checks()[1]!.id}/complete`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ state: "done", summary: JSON.stringify([axis]) }),
  });
  expect(response.status).toBe(200);
  expect(app.ctx.repos.changes.get(graphicChange.id)!.flags).toMatchObject([{ spot: 0, check: question.check }]);
  expect(repairFindings()).toEqual([axis]);
});

it("logs a listed problem it can't read when the rest of that review is out of date", () => {
  const { task } = setupEditWithWatch("none");
  const logged = vi.spyOn(app.ctx, "log");
  done(task, "Done");
  dimChart();
  done(checks()[0]!, JSON.stringify([{ ...chart, end: 16 }, { ...repeated, start: "at 41 s" }]));
  expect(checks()).toHaveLength(2);
  expect(logged.mock.calls.filter(([line]) => /1 listed problem couldn't be read/.test(line))).toHaveLength(1);
});

it("repairs the problems it can read when the request can't be reviewed once more", () => {
  const { task, graphicChange } = setupEditWithWatch("none", "first-cut");
  done(task, "Done");
  // The editor's revision of one of its edits waits for them, on the same cut, by the time the review ends.
  app.ctx.repos.changes.put({ ...graphicChange, state: "ready" });
  done(checks()[0]!, JSON.stringify([repeated, { ...chart, start: "at 14 s" }]));
  expect(checks()).toHaveLength(1);
  expect(repairFindings()).toEqual([repeated]);
});

it("leaves a finding cleared without a word on how it played to the repair, with no second review", () => {
  const { task } = setupEditWithWatch("none");
  leaveFindings(task, LEFT.slice(1, 2));
  done(task, "Done");
  heard(checks()[0]!, 25, 45);
  done(checks()[0]!, JSON.stringify([{ left: "rp1", fine: true }]));
  expect(checks()).toHaveLength(1);
  expect(repairFindings()).toEqual([{ start: 30, end: 33, check: LEFT[1]!.what, unverified: true }]);
});

it("keeps review-all and the original brief on automatic repairs, without granting that role to clients", () => {
  const { ctx } = app;
  const { task, watchedVersion } = setupEditWithWatch("none");
  const asked = "Remove false starts from the introduction.";
  const c = { ...task.context, reviewAllCuts: true, message: "Add it", asked, fromLinkedComputer: true,
    time: 1, end: 50, version: watchedVersion, mediaIds: ["cam"], skillIds: ["guide"] };
  saveTask(ctx, { ...ctx.repos.tasks.get(task.id)!, context: c });
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([{ start: 5, end: 6, check: "A false start remains." }]));
  const repair = reviewRepairs()[0]!;
  expect(repair.context).toMatchObject({ reviewAllCuts: true, fromLinkedComputer: true,
    time: 1, end: 50, mediaIds: ["cam"], skillIds: ["guide"], reviewRepair: { asked } });
  expect(CreateTaskRequest.parse({ ...repair }).context?.reviewRepair).toBeUndefined();
  const result = submitDialogueCuts(ctx, localUser(ctx), projectId, {
    fromVersion: watchedVersion, taskId: repair.id, description: "Removed a restart",
    cuts: [{ start: 5, end: 5.5, review: false, kind: "retake", reason: "The first word is doubled." }],
  });
  expect(result.changes).toMatchObject([{ state: "ready", intent: "suggestion" }]);
  expect(head().version).toBe(watchedVersion);
});

it("protects other passages and never applies one repair twice while repairing a reviewed moment", () => {
  const { ctx } = app;
  const { task, watchedVersion } = setupEditWithWatch("none");
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([{ start: 5, end: 6, check: "The first attempt still plays." }]));
  const repair = reviewRepairs()[0]!;
  const cut = (start: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", fromVersion: watchedVersion, description: "Removed repeated speech",
    ops: [{ op: "rippleDelete", start, end: start + 0.5 }],
  });
  expect(() => cut(40)).toThrow(/reported passages/);
  expect(() => submitDialogueCuts(ctx, localUser(ctx), projectId, {
    taskId: repair.id, fromVersion: watchedVersion, description: "Removed an unrelated line",
    cuts: [{ start: 45, end: 46, review: false, kind: "retake", reason: "A different line." }],
  })).toThrow(/reported passages/);
  expect(head().version).toBe(watchedVersion);
  expect(cut(5).change.state).toBe("approved");
  const corrected = head().version;
  // Its own save moved the video on. One written before that goes on where the two don't meet, and isn't applied where they do.
  expect(cut(5)).toMatchObject({ change: { state: "ready" }, notApplied: { currentVersion: corrected } });
  expect(head().version).toBe(corrected);
});

it("protects a later insert between the review handles and still repairs the shifted words", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none");
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([{ start: 5, end: 6, check: "A word plays twice." }]));
  const repair = reviewRepairs()[0]!;
  insertNewSection();
  const cut = (start: number) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", description: "Removed the repeated word", fromVersion: head().version,
    ops: [{ op: "rippleDelete", start, end: start + 0.5 }],
  });
  expect(() => cut(30)).toThrow(/reported passages/);
  expect(cut(65).change.state).toBe("approved");
});

it("keeps a repair retryable without blocking later requests when the editing model signs out", () => {
  const { task, watchedVersion } = setupEditWithWatch("none");
  done(task, "Done");
  app.ctx.repos.hosts.put({ id: "host", userId: "editor", name: "Desktop", platform: "test", online: true,
    lastSeenAt: new Date().toISOString(), agents: [
      { id: "codex", installed: true, loggedIn: false },
      { id: "claude", installed: true, loggedIn: true, models: ["opus"] },
    ] });
  done(checks()[0]!, JSON.stringify([{ start: 5, end: 6, check: "A word plays twice." }]));
  expect(reviewRepairs()).toMatchObject([{ state: "failed", error: expect.stringMatching(/signed out/i) }]);
  expect(reviewNotes()).toEqual([]);
  const failed = reviewRepairs()[0]!;
  const retry = retryTask(app.ctx, failed.id, { agent: "claude", model: "opus" });
  expect(retry).toMatchObject({ state: "queued", agent: "claude", model: "opus",
    context: { threadId: task.id, reviewRepair: { version: watchedVersion, findings: [{ check: "A word plays twice." }] } } });
  expect(retry.context.reviewRepair).toEqual(failed.context.reviewRepair);
  expect(app.ctx.repos.tasks.get(task.id)).toMatchObject({ state: "done" });
  expect(head().version).toBe(watchedVersion);
});

it.each(["revise", "remove"])("independently verifies a picture repair against the original brief once (%s)", action => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none", "first-cut");
  done(task, "Finished.");
  const first = checks()[0]!;
  expect(taskPrompt(ctx, first).systemPrompt).toContain("exact spoken cue");
  const picture = "The card names a different source after the speaker changes subject.";
  done(first, JSON.stringify([{ start: 10, end: 20, check: "The old card lingers.", picture }]));
  const repair = saveTask(ctx, { ...reviewRepairs()[0]!, state: "running" });
  expect(taskPrompt(ctx, repair).instruction).toContain(picture);
  const change = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", fromVersion: head().version, skipRender: true,
    description: "My proposed solution", ops: action === "remove" ? [{ op: "removeClip", clipId: "g1" }]
      : [{ op: "updateClip", clipId: "g1", patch: { sourceOut: 7 } }],
    timelineEdits: [{ label: "My proposed solution", range: { start: 10, end: 20 } }],
  }).change;
  expect(change.state).toBe("approved");
  done(repair, "My own verdict.");
  const verification = checks()[1]!;
  expect(verification.context.version).toBe(head().version);
  const input = watchReviewCheckContext(ctx, verification);
  expect(input.asked).toBe(task.instruction);
  expect(input.final?.verifyPictures).toBe(true);
  expect(input.final?.scope).toEqual([{ start: 7, end: 23 }]);
  const prompt = taskPrompt(ctx, verification);
  expect(prompt.systemPrompt).toContain("original request");
  expect(prompt.instruction).not.toContain(picture);
  expect(prompt.instruction).not.toMatch(/My proposed solution|My own verdict/);
  done(verification, JSON.stringify([
    { start: 15, end: 16, check: "The quote is still unreadable." },
    { start: 48, end: 50, check: "Unrelated observation." },
  ]));
  expect(reviewRepairs()).toHaveLength(1);
  expect(checks()).toHaveLength(2);
  expect(JSON.stringify(ctx.repos.changes.select("project_id = ?", [projectId]))).toContain("The quote is still unreadable.");
  expect(JSON.stringify(ctx.repos.changes.select("project_id = ?", [projectId]))).not.toContain("Unrelated observation.");
});

/** The one check after a repair of the card at 10–20 s, which the first review found wrong over `reported`. */
function checkOfCardRepair(reported: { start: number; end: number }) {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none", "first-cut");
  done(task, "Finished.");
  done(checks()[0]!, JSON.stringify([{ ...reported, check: "The old card lingers.", picture: "The card names a different source." }]));
  const repair = saveTask(ctx, { ...reviewRepairs()[0]!, state: "running" });
  const { change } = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair.id, intent: "requested", fromVersion: head().version, description: "Faded the card", skipRender: true,
    ops: [{ op: "updateClip", clipId: "g1", patch: { opacity: 0.9 } }],
    timelineEdits: [{ label: "Fainter card", range: { start: 10, end: 20 } }],
  });
  expect(change.state).toBe("approved");
  done(repair, "Faded the card.");
  expect(checks()).toHaveLength(2);
  return checks()[1]!;
}

it("leaves a To do for what the check of a repair still finds just after the picture", () => {
  const after = "You are cut off at the edge once the card leaves.";
  done(checkOfCardRepair({ start: 10, end: 20 }), JSON.stringify([
    { start: 21, end: 22, check: after },
    { start: 48, end: 50, check: "Unrelated observation." },
  ]));
  expect(head().markers).toMatchObject([{ kind: "todo", time: 21, text: after }]);
  expect(reviewNotes()).toEqual([after]);
  expect(checks()).toHaveLength(2);
  expect(reviewRepairs()).toHaveLength(1);
});

it("keeps everything the check of a repair found when one is a question beside what the repair could change", () => {
  const still = "The quote is still unreadable.", source = "Which source should the card name?";
  done(checkOfCardRepair({ start: 17, end: 19 }), JSON.stringify([
    { start: 17, end: 18, check: still },
    { start: 8, end: 9, check: source, needsInput: true },
  ]));
  expect(reviewNotes()).toEqual([still, source]);
  expect(head().markers).toMatchObject([{ kind: "todo", time: 8, text: source }]);
});

it("does not verify a picture suggestion that saved nothing", () => {
  const { task } = setupEditWithWatch("none", "first-cut");
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([{ start: 10, end: 20, check: "Check the hold.", picture: "Possible timing issue" }]));
  done(reviewRepairs()[0]!, "The hold is intentional.");
  expect(checks()).toHaveLength(1);
});

/** A finished video, then a small request about it: the speaker farther left beside a bigger card, over 10–20 s. */
function askForMove(context: Task["context"] = {}) {
  const { ctx } = app;
  const { task: first } = setupEditWithWatch("none");
  done(first, "Done");
  done(checks()[0]!, "[]");
  const task = makeEdit();
  saveTask(ctx, { ...task, instruction: "Move me farther left with a bigger graphic.", context: { ...task.context, ...context } });
  const { change } = proposeChange(ctx, localUser(ctx), projectId, {
    taskId: task.id, intent: "requested", description: "Moved you left beside a bigger card", skipRender: true,
    ops: [
      { op: "splitClip", clipId: "raw", at: 10, newClipId: "beside" }, { op: "splitClip", clipId: "beside", at: 20, newClipId: "after" },
      { op: "updateClip", clipId: "beside", patch: { transform: Transform.parse({ x: -0.25 }) } },
      { op: "updateClip", clipId: "g1", patch: { transform: Transform.parse({ scale: 1.4 }) } },
    ],
    timelineEdits: [{ label: "You farther left", range: { start: 10, end: 20 } }, { label: "Bigger card", range: { start: 10, end: 20 } }],
  });
  done(task, "Moved you left beside a bigger card.");
  return { task, change, check: checks().at(-1)! };
}
const waiting = () => finishReview(workspaceStateSteps(app.ctx, projectId, { section: "needs_review" })).edits!.items;

it("brings what a review holds against a small request to the editor and leaves what they asked for as it is", () => {
  const { check, change } = askForMove();
  expect(watchReviewCheckContext(app.ctx, check).final).toMatchObject({ reportOnly: true, scope: [{ start: 7, end: 23 }] });
  expect(taskPrompt(app.ctx, check).systemPrompt).toContain("Scarlet repairs none of these");
  expect(waiting()).toEqual([]);
  const asked = head();
  const hand = "At 14 s your raised hand leaves the left of the frame.";
  const words = "At 21 s the word “so” plays twice.";
  done(check, JSON.stringify([
    { start: 13, end: 15, changeId: change.id, spot: 0, check: hand },
    { start: 20.5, end: 21.5, check: words },
    { start: 45, end: 46, check: "The ending repeats a word." },
  ]));
  expect(reviewRepairs()).toHaveLength(0);
  expect(head().tracks).toEqual(asked.tracks);
  // What they asked for waits for them with the reason. No edit is at fault for the word, so that is a To do, and the
  // ending is no part of what they asked for.
  expect(waiting().map(e => [e.label, e.check ?? e.todo])).toEqual([["You farther left + Bigger card", hand], [expect.any(String), words]]);
});

it("sends a closing measurement nobody cleared after a small request to its edit, and never repairs it", () => {
  const { ctx } = app;
  const { task: first } = setupEditWithWatch("none");
  done(first, "Done");
  done(checks()[0]!, "[]");
  const task = makeEdit();
  submitDialogueCuts(ctx, localUser(ctx), projectId, { fromVersion: head().version, taskId: task.id, description: "Cut the aside",
    cuts: [{ start: 30, end: 32, review: false, kind: "retake", reason: "Said again right after." }] });
  leaveFindings(task, [{ id: "join-30-in", kind: "join", start: 29.5, end: 30.5, what: LEFT[0]!.what }, { ...LEFT[2]!, start: 27.5, end: 28.5 }]);
  done(task, "Cut the aside.");
  const tracks = head().tracks;
  done(checks().at(-1)!, "[]");
  expect(reviewRepairs()).toHaveLength(0);
  expect(head().tracks).toEqual(tracks);
  // A quiet moment no edit made is not worth a To do of its own.
  expect(reviewNotes()).toEqual([LEFT[0]!.what]);
});

it.each<[string, "repairs" | "reports", Task["context"], number[]]>([
  ["a first cut", "repairs", { dialogueOperation: "first-cut" }, [4]],
  ["several edits over most of the video", "repairs", {}, [4, 14, 24, 34, 44]],
  ["several edits over most of the video, asked of a long passage", "repairs", { time: 2, end: 58 }, [4, 14, 24, 34, 44]],
  ["two edits close together", "reports", {}, [4, 8]],
  ["one edit", "reports", {}, [4]],
  ["a reply on one edit, however far the changes went", "reports", { editIndex: 0 }, [4, 14, 24, 34, 44]],
  ["a first cut of one passage", "reports", { dialogueOperation: "first-cut", time: 2, end: 12 }, [4, 8]],
  ["the moment the editor pointed at, however far the changes went", "reports", { time: 4 }, [4, 14, 24, 34, 44]],
])("after %s, the review %s", (_, outcome, context, cards) => {
  const { ctx } = app;
  const { task: first, graphicChange } = setupEditWithWatch("none");
  done(first, "Done");
  done(checks()[0]!, "[]");
  const task = makeEdit();
  saveTask(ctx, { ...task, context: { ...task.context, ...context, ...(context.time !== undefined && { version: head().version }),
    ...(context.editIndex !== undefined && { changeId: graphicChange.id }) } });
  proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Added cards", skipRender: true,
    ops: cards.map(at => ({ op: "addClip" as const, trackId: "v2", clip: { id: `card${at}`, kind: "media" as const, mediaId: "card", timelineIn: at + 0.5, sourceIn: 0, sourceOut: 1 } })),
    timelineEdits: cards.map(at => ({ label: `Card at ${at}`, range: { start: at + 0.5, end: at + 1.5 } })) });
  done(task, "Added cards.");
  const check = checks().at(-1)!;
  const repaired = outcome === "repairs";
  expect(watchReviewCheckContext(ctx, check).final!.reportOnly).toBe(repaired ? undefined : true);
  expect(taskPrompt(ctx, check).systemPrompt.includes("for automatic repair")).toBe(repaired);
  const { version } = head();
  done(check, JSON.stringify([{ start: 5, end: 5.5, check: "The card covers your face." }]));
  expect(reviewRepairs()).toHaveLength(repaired ? 1 : 0);
  expect(reviewNotes()).toEqual(repaired ? [] : ["The card covers your face."]);
  if (repaired) expect(head().version).toBe(version);
});

it("replaces a reported graphic whole and goes on refining its own, while everything else stays", () => {
  const { ctx } = app;
  const { task } = setupEditWithWatch("none", "first-cut");
  ctx.repos.projects.putMedia(projectId, { id: "better", name: "better.mov", path: "better.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  done(task, "Done");
  done(checks()[0]!, JSON.stringify([{ start: 17, end: 19, check: "The chart’s last row is cut off." }]));
  const [repair] = reviewRepairs();
  // Another request about any part of the chart takes its turn, since the repair may change all of it.
  expect(repair!.context.reviewRepair!.pictures).toEqual([{ start: 10, end: 20 }]);
  const save = (ops: Parameters<typeof proposeChange>[3]["ops"]) => proposeChange(ctx, localUser(ctx), projectId, {
    taskId: repair!.id, intent: "requested", description: "Repaired the chart", skipRender: true, fromVersion: head().version, ops }).change.state;
  const place = (id: string, start: number, end: number) => ({ op: "addClip" as const, trackId: "v2",
    clip: { id, kind: "media" as const, mediaId: "better", timelineIn: start, sourceIn: 0, sourceOut: end - start } });
  expect(save([{ op: "removeClip", clipId: "g1" }, place("mine", 10, 20)])).toBe("approved");
  expect(save([{ op: "updateClip", clipId: "mine", patch: { transform: Transform.parse({ scale: 0.8 }) } }])).toBe("approved");
  expect(save([{ op: "removeClip", clipId: "mine" }, place("shorter", 12, 20)])).toBe("approved");
  const before = head();
  expect(() => save([place("more", 40, 42)])).toThrow(/it changes the picture at 40\.00–42\.00 s\. It can change anything at 14\.00–22\.00 s; change or replace the picture at 10\.00–20\.00 s\./);
  expect(head().version).toBe(before.version);
  expect(before.tracks.flatMap(t => t.clips).map(c => c.id).sort()).toEqual(["raw", "shorter"]);
});

it.each(["the editor", "a tool"])("repairs a pass within what %s answered on its cuts", by => {
  const { ctx } = app;
  const user = localUser(ctx), { task } = setupEditWithWatch("none", "first-cut");
  const cut = (start: number, review: boolean) => ({ start, end: start + 2, review, kind: "retake" as const, reason: "Said again right after." });
  const pass = submitDialogueCuts(ctx, user, projectId, { fromVersion: head().version, taskId: task.id, description: "Cut the repeats", cuts: [cut(30, true), cut(40, true)] }).changes[0]!;
  done(task, "Cut the repeats.");
  expect(checks()).toHaveLength(0);
  const staged = ctx.repos.changes.get(pass.id)!, byTool = by === "a tool" || undefined;
  const answered = saveCutChoices(ctx, user, staged, { fromVersion: staged.fromVersion, toVersion: staged.toVersion, byTool,
    choices: [{ index: 0, choice: "keep" }, { index: 1, choice: "cut" }] });
  approveChange(ctx, user, answered, { restoredCuts: [0], byTool });
  expect(head().tracks[0]!.clips.map(c => c.timelineIn)).toEqual([0, 40]);
  done(checks()[0]!, JSON.stringify([{ start: 29, end: 33, check: "The sentence plays twice." }, { start: 39, end: 41, check: "The next one starts late." }]));
  const save = (ops: Parameters<typeof proposeChange>[3]["ops"]) => () => proposeChange(ctx, user, projectId, {
    taskId: reviewRepairs()[0]!.id, intent: "requested", description: "Repaired the repeats", skipRender: true, fromVersion: head().version, ops }).change.state;
  const left = save([{ op: "rippleDelete", start: 30, end: 32 }]);
  const cutIn = save([{ op: "rippleInsertGap", at: 40, duration: 2 }, { op: "addClip", trackId: "v1", clip: { id: "back", kind: "media", mediaId: "cam", timelineIn: 40, sourceIn: 40, sourceOut: 42 } }]);
  if (byTool) {
    expect(cutIn()).toBe("approved");
    expect(left()).toBe("approved");
  } else {
    expect(left).toThrow(/changes footage the editor left in at 30\.00–32\.00 s\./);
    expect(cutIn).toThrow(/changes a cut the editor approved at 40\.00 s\./);
    // The words round them are still the repair's to fix.
    expect(save([{ op: "rippleDelete", start: 33, end: 34 }])()).toBe("approved");
  }
});

it("asks the editor about an edit they adjusted themself, even after a full edit", () => {
  const { ctx } = app;
  const user = localUser(ctx), { task: first, graphicChange } = setupEditWithWatch("none");
  done(first, "Done");
  done(checks()[0]!, "[]");
  const { change } = adjustAppliedEdit(ctx, user, projectId, first.id,
    { changeId: graphicChange.id, spot: 0, label: "Chart card", range: { start: 10, end: 20 } }, { start: 10, end: 16 }, head().version, "main");
  const task = makeEdit("first-cut");
  proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", description: "Added cards", skipRender: true,
    ops: [18, 40].map(at => ({ op: "addClip" as const, trackId: "v2", clip: { id: `card${at}`, kind: "media" as const, mediaId: "card", timelineIn: at, sourceIn: 0, sourceOut: 2 } })) });
  done(task, "Added cards.");
  const ends = "The chart goes before you finish the point.", typo = "The second card has a typo.";
  done(checks().at(-1)!, JSON.stringify([{ start: 15, end: 16, changeId: change.id, spot: 0, check: ends }, { start: 41, end: 42, check: typo }]));
  expect(repairFindings().map(f => f.check)).toEqual([typo]);
  expect(reviewNotes()).toEqual([ends]);
});
