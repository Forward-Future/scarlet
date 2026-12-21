import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, newId, type TimelineOp } from "@scarlet/timeline";
import type { AgentHost, Task, TaskEvent } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange, submitDialogueCuts } from "./changes.js";
import { instructionCheckContext } from "./instructionCheck.js";
import { layoutCheckContext } from "./layoutCheck.js";
import * as screenText from "./screenText.js";
import { hostTaskPrompt } from "./taskPrompts.js";
import { claimTask } from "./taskQueue.js";
import { appendTaskEvent, cancelTask, completeTask, createTask, dropOrphanedChecks, saveTask } from "./tasks.js";
import { holdProjectEditing, recoverTasks, resumeProjectEditing } from "./taskRecovery.js";
import { resolveTimeline } from "./timeline.js";
import { watchReviewCheckContext } from "./watchReviewCheck.js";

let app: ScarletApp;
let directory: string;
let projectId: string;
/** What the text on the screen recording reads as: one address in its browser's bar, all through. */
let onScreen: object;
const host: AgentHost = { id: "host", name: "Test", userId: "user", platform: "test", online: true, agents: [{ id: "gemini", installed: true, models: ["neon"], modelOptions: { neon: { efforts: [{ id: "high" }], speeds: [] } } }] } as AgentHost;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-layout-check-"));
  app = createApp({ dataDir: directory, env: {}, log: () => {} });
  app.ctx.repos.settings.update({ learningChecks: false });
  projectId = app.ctx.repos.projects.insert(createProject("Report")).id;
  for (const id of ["cam", "scr"]) app.ctx.repos.projects.putMedia(projectId, { id, name: `${id}.mov`, path: `${id}.mov`, kind: "video", width: 1920, height: 1080, duration: 60, hasAudio: true }, "ready");
  app.ctx.repos.transcripts.put({ id: "trs", projectId, mediaId: "cam", segments: [{ id: "s", start: 0, end: 40, text: "",
    words: "The report says it plainly. I think that matters.".split(" ").map((text, i) => ({ text, start: i * 4, end: i * 4 + 1 })) }] } as never);
});
beforeEach(() => {
  onScreen = { mediaId: "scr", from: 0, to: 60, readSeconds: 60, done: true, spans: [{ start: 0, end: 60, text: "lab.example.org/report", box: [0.2, 0.05, 0.5, 0.07] }] };
  vi.spyOn(screenText, "screenText").mockImplementation(async () => onScreen as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!).version;
const clip = (id: string, trackId: string, mediaId: string, from: number, seconds: number): TimelineOp =>
  ({ op: "addClip", trackId, clip: { id, kind: "media", mediaId, sourceIn: from, sourceOut: from + seconds, timelineIn: from, ...(mediaId === "scr" && { volume: 0 }) } }) as TimelineOp;
const save = (task: Task, description: string, ...ops: TimelineOp[]) => proposeChange(app.ctx, localUser(app.ctx), projectId, { taskId: task.id, intent: "requested", description, skipRender: true, ops });
/** A request on the whole video that has just finished, with the camera in and the screen over it for its first twenty seconds. */
function finished(context: Task["context"] = { dialogueOperation: "first-cut" }, screen = true) {
  const request = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", effort: "high", instruction: "Edit my video", context, createdBy: { type: "human", name: "Editor" }, state: "running" });
  save(request, "Assembled", clip("c", "v1", "cam", 0, 40));
  if (screen) save(request, "Put the screen up", { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", muted: false, hidden: false, clips: [] } }, clip("s", "v2", "scr", 0, 20));
  return completeTask(app.ctx, request, { state: "done", summary: "Edited" });
}
const tasks = (where: string) => app.ctx.repos.tasks.select(where, [], "rowid");
const checks = () => tasks("kind = 'layout_check'"), reviews = () => tasks("kind = 'watch_review_check'"), repairs = () => tasks("json_extract(json, '$.context.reviewRepair') IS NOT NULL");
const claim = (task: Task) => claimTask(app.ctx, host, task.id);
/** The final review starts, and the check of the edit's layouts beside it. */
async function reviewing() {
  const review = claim(reviews()[0]!)!;
  expect(review).toMatchObject({ state: "claimed", context: { version: head() } });
  await vi.waitFor(() => expect(checks()).toHaveLength(1));
  return review;
}
/** A run as it opens its conversation, where a host has told it what it carries on with. */
const opens = (task: Task, sessionId = "session") => appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(task.id)!, { id: newId("evt"), taskId: task.id, at: new Date().toISOString(), type: "log", text: "", data: { kind: "init", sessionId } } as TaskEvent).task;
const ends = (task: Task, summary = "Done") => completeTask(app.ctx, app.ctx.repos.tasks.get(task.id)!, { state: "done", summary });
const now = (task: Task) => app.ctx.repos.tasks.get(task.id)!;
/** The layouts are found wrong while the final review is still at work, and a repair starts on them. */
async function repairing() {
  const request = finished(), first = head(), review = await reviewing();
  answer(JSON.stringify([back]));
  const repair = opens(claim(repairs()[0]!)!);
  return { request, first, review, repair };
}
const found = (...findings: object[]) => JSON.stringify(findings);
const slip = { start: 5, end: 6, check: "A word is said twice." };
const answer = (summary: string) => completeTask(app.ctx, claim(checks().at(-1)!)!, { state: "done", summary });
const back = { start: 20, end: 34, layout: "full frame, speaker small", shows: "the report", check: "Keep the report up while you talk about it.", rule: "it stays until I leave it" };

it("reads a full edit's layouts beside its final review, and starts a repair of them at once", async () => {
  const request = finished(), first = head(), review = await reviewing();
  expect(checks()).toEqual([expect.objectContaining({ agent: "gemini", model: "neon", effort: "high", state: "queued", context: expect.objectContaining({ checksTaskId: request.id, version: first }) })]);
  // One that waits out a restart is still read.
  dropOrphanedChecks(app.ctx);
  answer(`\`\`\`json\n${JSON.stringify([back, { start: 12 }, { ...back, start: 90, end: 99 }])}\n\`\`\``);
  expect(repairs()).toEqual([expect.objectContaining({ kind: "edit", state: "queued", context: expect.objectContaining({ reviewRepair: expect.objectContaining({ reviewId: checks()[0]!.id, reviewedTaskId: request.id, version: first,
    findings: [{ start: 20, end: 34, check: "Keep the report up while you talk about it. What should fill the picture: full frame, speaker small (the report). The editor's words: “it stays until I leave it”" }] }) }) })]);
  expect(claim(repairs()[0]!)).toMatchObject({ state: "claimed" });
  expect(now(review)).toMatchObject({ state: "claimed", context: { version: first } });
});

it("has one repair put right what the final review finds beside it too, in the same conversation", async () => {
  const { request, first, review, repair } = await repairing();
  const { change } = save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  // It is done with the layouts before the review is: it waits, and holds no worker.
  expect(ends(repair, "Kept it up")).toMatchObject({ state: "running", hostId: null, pendingHandOffs: { ids: [] } });
  expect(head()).not.toBe(first);
  completeTask(app.ctx, now(review), { state: "done", summary: found(slip) });
  // What the repair saved meanwhile didn't have the video reviewed again.
  expect(reviews()).toHaveLength(1);
  expect(repairs()).toHaveLength(1);
  const again = claim(now(repair))!, told = await hostTaskPrompt(app.ctx, again);
  expect(told.resumeSession).toBe("session");
  expect(told.instruction).toContain(`the other checks of ${first} found more: [{"start":5,"end":6,"check":"A word is said twice."}]`);
  expect(told.instruction).not.toContain("Keep the report up");
  opens(again);
  // It may change both passages now, and hears of neither again.
  expect(now(repair).context.reviewRepair).toMatchObject({ findings: [{ start: 20 }, { start: 5 }] });
  expect(now(repair).context.reviewRepair).not.toHaveProperty("untold");
  save(now(repair), "Took the double word out", { op: "rippleDelete", start: 5, end: 5.5 });
  expect(ends(repair, "Fixed both")).toMatchObject({ state: "done" });
  // One look at everything it changed closes the edit.
  const look = reviews()[1]!;
  expect(look).toMatchObject({ context: { checksTaskId: repair.id, version: head() } });
  expect(watchReviewCheckContext(app.ctx, claim(look)!).final!.madeByRequest).toContain(change.id);
  completeTask(app.ctx, now(look), { state: "done", summary: found({ start: 21, end: 22, check: "The page is cropped." }) });
  expect(repairs()).toHaveLength(1);
  expect([checks(), reviews()].map(list => list.length)).toEqual([1, 2]);
  expect(app.ctx.repos.tasks.get(request.id)!.state).toBe("done");
});

it("tells a repair that is still at work what the review found once it ends its turn", async () => {
  const { review, repair } = await repairing();
  completeTask(app.ctx, now(review), { state: "done", summary: found(slip) });
  expect(now(repair)).toMatchObject({ state: "running", context: { reviewRepair: { findings: [{ start: 20 }], more: [{ start: 5 }] } } });
  save(now(repair), "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  expect(ends(repair)).toMatchObject({ state: "queued", context: { reviewRepair: { findings: [{ start: 20 }, { start: 5 }], untold: 1 } } });
  opens(claim(now(repair))!);
  expect(ends(repair)).toMatchObject({ state: "done" });
});

it("tells a repair whose conversation is gone which findings are new", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  completeTask(app.ctx, now(review), { state: "done", summary: found(slip) });
  ends(repair);
  const told = await hostTaskPrompt(app.ctx, claim(now(repair))!, { fresh: true });
  expect(told.resumeSession).toBeUndefined();
  expect(told.instruction).toContain("found more: [{\"start\":5");
  expect(told.instruction).toContain("Keep the report up");
});

it("ends the repair as the review finds nothing, and looks at what it changed", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  ends(repair);
  completeTask(app.ctx, now(review), { state: "done", summary: "[]" });
  expect(now(repair)).toMatchObject({ state: "done", summary: "Done" });
  expect(reviews().map(r => r.context.checksTaskId)).toEqual([review.context.checksTaskId, repair.id]);
  expect(repairs()).toHaveLength(1);
});

it("gives the repair a problem where it already changed something, and the editor a question where it didn't", async () => {
  const { request, review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  ends(repair);
  completeTask(app.ctx, now(review), { state: "done", summary: found({ start: 24, end: 25, check: "The picture jumps." }, { start: 26, end: 27, check: "Which page did you mean?", needsInput: true },
    { start: 5, end: 6, check: "Is this name right?", needsInput: true }) });
  expect(now(repair).context.reviewRepair!.findings.map(f => f.check).slice(1)).toEqual(["The picture jumps.", "Which page did you mean?"]);
  const asked = JSON.stringify([resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!).markers, app.ctx.repos.changes.select("project_id = ?", [projectId]).map(c => c.flags)]);
  expect(asked).toContain("Is this name right?");
  expect(asked).not.toContain("Which page did you mean?");
  expect(request.state).toBe("done");
});

it("never waits for a check no computer has taken up, which then reads the repaired edit", async () => {
  const { first, review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  // The review's answer can't be read, so it is asked for once more.
  completeTask(app.ctx, now(review), { state: "done", summary: "Looks great." });
  expect(reviews()[1]).toMatchObject({ state: "queued", context: { version: first, recheckingWatchReview: true } });
  expect(ends(repair)).toMatchObject({ state: "done" });
  expect(now(reviews()[1]!)).toMatchObject({ state: "queued", context: { version: head() } });
});

it("lets a waiting repair go once the editor asks for something, and repairs what is found later on its own", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  expect(ends(repair)).toMatchObject({ state: "running" });
  createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", instruction: "Make the title bigger", createdBy: { type: "human", name: "Editor" } });
  expect(now(repair)).toMatchObject({ state: "done" });
  completeTask(app.ctx, now(review), { state: "done", summary: found(slip) });
  expect(repairs().map(r => [r.state, r.context.reviewRepair!.findings.map(f => f.start)])).toEqual([["done", [20]], ["queued", [5]]]);
});

it("lets a later repair put right what an earlier one of the same review left where it worked", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  ends(repair);
  createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", instruction: "Make the title bigger", createdBy: { type: "human", name: "Editor" } });
  completeTask(app.ctx, now(review), { state: "done", summary: found({ start: 24, end: 26, check: "A word is said twice." }) });
  const later = repairs()[1]!;
  expect(later).toMatchObject({ state: "queued", context: { reviewRepair: { findings: [{ start: 24 }] } } });
  cancelTask(app.ctx, tasks("json_extract(json, '$.instruction') = 'Make the title bigger'")[0]!);
  opens(claim(later)!);
  expect(save(now(later), "Took the double word out", { op: "rippleDelete", start: 24, end: 24.5 }).change.state).toBe("approved");
  // What neither reported stays closed to it.
  expect(() => save(now(later), "Cut something else", { op: "rippleDelete", start: 2, end: 3 })).toThrow();
});

it("leaves what a repair changed to a final review still in line", async () => {
  const { request, review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  completeTask(app.ctx, now(review), { state: "done", summary: "Looks great." });
  ends(repair);
  // One look at the repaired edit, not two.
  expect(reviews().map(r => [r.context.checksTaskId, r.state])).toEqual([[request.id, "done"], [request.id, "queued"]]);
});

it("doesn't put a waiting repair back to work as editing pauses, once the editor's own request goes first", async () => {
  const { repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  expect(ends(repair)).toMatchObject({ state: "running", hostId: null });
  // One asked for before the repair, at work beside it.
  const mine = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", instruction: "Make the title bigger", createdBy: { type: "human", name: "Editor" }, state: "running" });
  app.ctx.db.prepare("UPDATE tasks SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(mine.id);
  expect(now(repair)).toMatchObject({ state: "running" });
  holdProjectEditing(app.ctx, projectId);
  expect(now(repair)).toMatchObject({ state: "done" });
  expect(now(repair).retryTaskId).toBeUndefined();
  expect(repairs()).toHaveLength(1);
});

it("tells a repair what the editor answered, not what was found again", async () => {
  const { review, repair } = await repairing();
  completeTask(app.ctx, now(review), { state: "done", summary: found(slip) });
  ends(repair);
  claim(now(repair));
  const says = (type: "question" | "answer", text: string) => appendTaskEvent(app.ctx, now(repair), { id: newId("evt"), taskId: repair.id, at: new Date().toISOString(), type, text } as TaskEvent);
  says("question", "Which page?");
  says("answer", "The second one");
  const told = await hostTaskPrompt(app.ctx, claim(now(repair))!);
  expect(told.instruction).toContain("The second one");
  expect(told.instruction).not.toContain("found more");
});

it("lets a waiting repair go when the review is stopped or fails", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  ends(repair);
  cancelTask(app.ctx, now(review));
  expect(now(repair)).toMatchObject({ state: "done" });
});

it("goes on as its own hand-off ends, without waiting for the review", async () => {
  const { review, repair } = await repairing();
  const work = createTask(app.ctx, { projectId, kind: "hand_off", agent: "gemini", model: "neon", instruction: "Draw the card", context: { checksTaskId: repair.id }, createdBy: { type: "scarlet", name: "Scarlet" }, state: "running" });
  expect(ends(repair)).toMatchObject({ state: "running", pendingHandOffs: { ids: [work.id] } });
  completeTask(app.ctx, now(work), { state: "done", summary: "Drawn" });
  expect(now(repair)).toMatchObject({ state: "queued", endedHandOffs: [work.id] });
  opens(claim(now(repair))!);
  expect(ends(repair)).toMatchObject({ state: "running", pendingHandOffs: { ids: [] } });
  completeTask(app.ctx, now(review), { state: "done", summary: "[]" });
  expect(now(repair)).toMatchObject({ state: "done" });
});

it("keeps what was found while editing is paused for when it goes on", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  ends(repair);
  holdProjectEditing(app.ctx, projectId);
  const resumed = now(tasks(`id = '${now(repair).retryTaskId}'`)[0]!);
  completeTask(app.ctx, now(review), { state: "done", summary: found(slip) });
  expect(now(resumed).context.reviewRepair).toMatchObject({ findings: [{ start: 20 }], more: [{ start: 5 }] });
  expect(claim(now(resumed))).toBeNull();
  resumeProjectEditing(app.ctx, projectId);
  opens(claim(now(resumed))!);
  expect(ends(resumed)).toMatchObject({ state: "queued", context: { reviewRepair: { untold: 1 } } });
  opens(claim(now(resumed))!);
  expect(ends(resumed)).toMatchObject({ state: "done" });
});

it("settles a repair whose review went back in line", async () => {
  const { review, repair } = await repairing();
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  ends(repair);
  saveTask(app.ctx, { ...now(review), state: "queued", hostId: null, startedAt: undefined });
  recoverTasks(app.ctx);
  expect(now(repair)).toMatchObject({ state: "done" });
  expect(now(review)).toMatchObject({ state: "queued", context: { version: head() } });
});

it("tells a repair of the layouts what was said to whoever edits, and gives it a direction not carried out", async () => {
  app.ctx.repos.projects.putMedia(projectId, { ...app.ctx.repos.projects.getMedia("cam")!, transcriptId: "trs" }, "ready");
  const request = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", effort: "high", instruction: "Edit my video", context: { dialogueOperation: "first-cut" }, createdBy: { type: "human", name: "Editor" }, state: "running" });
  save(request, "Assembled", clip("c", "v1", "cam", 0, 40), { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", muted: false, hidden: false, clips: [] } }, clip("s", "v2", "scr", 0, 20));
  submitDialogueCuts(app.ctx, localUser(app.ctx), projectId, { taskId: request.id, fromVersion: head(), description: "Cut asides", cuts: [{ start: 27.5, end: 31, review: false, kind: "coaching", reason: "A note to the editor." }] });
  completeTask(app.ctx, app.ctx.repos.tasks.get(request.id)!, { state: "done", summary: "Edited" });
  const directions = () => tasks("kind = 'instruction_check'"), first = head();
  expect(directions()).toHaveLength(1);
  await reviewing();
  answer(JSON.stringify([{ ...back, end: 27 }]));
  const repair = claim(repairs()[0]!)!, { instruction } = await hostTaskPrompt(app.ctx, repair);
  expect(instruction).toContain(`"before":"I think","said":"that","after":"matters."`);
  expect(instruction).toContain(`in timeline seconds on ${first}`);
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 7));
  const check = claim(directions()[0]!)!;
  expect(check.context.version).toBe(first);
  expect(instructionCheckContext(app.ctx, check).cues).toMatchObject([{ removed: "that" }]);
  completeTask(app.ctx, check, { state: "done", summary: JSON.stringify([{ id: 1, status: "repair", todo: "Show that page." }]) });
  expect(directions()).toHaveLength(1);
  expect(now(repair).context.reviewRepair!.more).toEqual([expect.objectContaining({ check: "Show that page.", unverified: true })]);
});

it("repairs nothing when every layout is the one asked for", async () => {
  finished();
  await reviewing();
  answer("[]");
  expect(repairs()).toEqual([]);
});

it("reads the editor's words, their skills and what is up, open and said, by the second", async () => {
  app.ctx.repos.skills.put({ id: "mine", name: "my-look", scope: "team", description: "How I cut", content: "---\nname: my-look\n---\nKeep a page up until I leave it.", enabled: true, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" } as never);
  finished({ dialogueOperation: "first-cut", skillIds: ["mine"] });
  await reviewing();
  const check = checks()[0]!, layoutCheck = await layoutCheckContext(app.ctx, check);
  expect(layoutCheck).toMatchObject({ asked: "Edit my video", version: head(), duration: 40, skills: [{ name: "my-look", text: "Keep a page up until I leave it." }],
    recordings: [{ name: "cam.mov", heard: true }, { name: "scr.mov" }],
    shown: [{ from: 0, to: 20, pictures: [{ name: "scr.mov", share: 100 }] }, { from: 20, to: 40, pictures: [{ name: "cam.mov", share: 100 }] }],
    pages: [{ recording: "scr.mov", page: "lab.example.org/report", open: [[0, 40]], away: [[20, 40]] }], words: ["0.0 The report says it", "16.0 plainly. I think that", "32.0 matters."] });
  expect(layoutCheck).not.toHaveProperty("editorNotes");
  const prompt = await hostTaskPrompt(app.ctx, check, { layoutCheck });
  expect(prompt.systemPrompt).toContain("what fills the picture");
  expect(prompt.instruction).toContain("lab.example.org/report");
  expect(prompt.instruction).toContain("Check what fills the picture on `version`.");
});

it.each([["a request about one moment", { time: 5 }, true], ["an edit with no screen beside the speaker", undefined, false]] as const)("reads no layouts of %s", async (_, context, screen) => {
  finished(context, screen);
  expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed" });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(checks()).toEqual([]);
});

it("waits for the text on the screen it goes by, and does without a screen that can't be read", async () => {
  finished();
  let read = () => {};
  vi.mocked(screenText.screenText).mockImplementationOnce(() => new Promise(resolve => { read = () => resolve({ ...onScreen, readSeconds: 20, done: false, error: "The recording is offline." } as never); }));
  expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed" });
  await vi.waitFor(() => expect(screenText.screenText).toHaveBeenCalledOnce());
  expect(checks()).toEqual([]);
  onScreen = { ...onScreen, readSeconds: 20, done: false };
  read();
  await vi.waitFor(() => expect(checks()).toHaveLength(1));
  expect((await layoutCheckContext(app.ctx, checks()[0]!)).pages).toEqual([]);
});

it("tries a check that was cut short or can't be read once more", async () => {
  finished();
  await reviewing();
  answer("The layouts look good to me.");
  expect(checks()).toHaveLength(2);
  completeTask(app.ctx, claim(checks()[1]!)!, { state: "failed", interrupted: true, error: "stopped" });
  expect(checks()).toHaveLength(2);
  expect(repairs()).toEqual([]);
});

it("goes on reviewing past a repair the editor stopped, and starts no check from outside", async () => {
  const { review, repair } = await repairing();
  cancelTask(app.ctx, now(repair));
  expect(now(review)).toMatchObject({ state: "claimed" });
  const made = await app.app.request(`/api/projects/${projectId}/tasks`, { method: "POST", headers: { authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" },
    body: JSON.stringify({ agent: "gemini", kind: "layout_check", instruction: "x" }) });
  expect(made.status).toBe(400);
});
