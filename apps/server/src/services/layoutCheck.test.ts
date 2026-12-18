import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type TimelineOp } from "@scarlet/timeline";
import type { AgentHost, Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange, submitDialogueCuts } from "./changes.js";
import { instructionCheckContext } from "./instructionCheck.js";
import { layoutCheckContext } from "./layoutCheck.js";
import * as screenText from "./screenText.js";
import { hostTaskPrompt } from "./taskPrompts.js";
import { claimTask } from "./taskQueue.js";
import { cancelTask, completeTask, createTask, dropOrphanedChecks } from "./tasks.js";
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
/** The final review asks for its turn, and is held until its edit's layouts have been read. */
async function held() {
  expect(claim(reviews()[0]!)).toBeNull();
  await vi.waitFor(() => expect(checks()).toHaveLength(1));
  expect(claim(reviews()[0]!)).toBeNull();
}
const answer = (summary: string) => completeTask(app.ctx, claim(checks().at(-1)!)!, { state: "done", summary });
const back = { start: 20, end: 34, layout: "full frame, speaker small", shows: "the report", check: "Keep the report up while you talk about it.", rule: "it stays until I leave it" };

it("reads a full edit's layouts before its final review, which then reads the edit with a repair of them in", async () => {
  const request = finished(), first = head();
  await held();
  expect(checks()).toEqual([expect.objectContaining({ agent: "gemini", model: "neon", effort: "high", state: "queued", context: expect.objectContaining({ checksTaskId: request.id, version: first }) })]);
  // One that waits out a restart is still read.
  dropOrphanedChecks(app.ctx);
  answer(`\`\`\`json\n${JSON.stringify([back, { start: 12 }, { ...back, start: 90, end: 99 }])}\n\`\`\``);
  expect(repairs()).toEqual([expect.objectContaining({ kind: "edit", state: "queued", context: expect.objectContaining({ reviewRepair: expect.objectContaining({ reviewId: checks()[0]!.id, reviewedTaskId: request.id, version: first,
    findings: [{ start: 20, end: 34, check: "Keep the report up while you talk about it. What should fill the picture: full frame, speaker small (the report). The editor's words: “it stays until I leave it”" }] }) }) })]);
  expect(claim(reviews()[0]!)).toBeNull();
  const repair = claim(repairs()[0]!)!, { change } = save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  expect(claim(reviews()[0]!)).toBeNull();
  completeTask(app.ctx, app.ctx.repos.tasks.get(repair.id)!, { state: "done", summary: "Kept it up" });
  expect(head()).not.toBe(first);
  const review = claim(reviews()[0]!)!;
  expect(review.context.version).toBe(head());
  expect(watchReviewCheckContext(app.ctx, review).final!.madeByRequest).toContain(change.id);
  // Its layouts are read once, and no picture check follows a repair the review is still to read.
  expect([checks(), reviews()].map(list => list.length)).toEqual([1, 1]);
});

it("tells a repair of the layouts what was said to whoever edits, and checks those directions on the edit it leaves", async () => {
  app.ctx.repos.projects.putMedia(projectId, { ...app.ctx.repos.projects.getMedia("cam")!, transcriptId: "trs" }, "ready");
  const request = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", effort: "high", instruction: "Edit my video", context: { dialogueOperation: "first-cut" }, createdBy: { type: "human", name: "Editor" }, state: "running" });
  save(request, "Assembled", clip("c", "v1", "cam", 0, 40), { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", muted: false, hidden: false, clips: [] } }, clip("s", "v2", "scr", 0, 20));
  submitDialogueCuts(app.ctx, localUser(app.ctx), projectId, { taskId: request.id, fromVersion: head(), description: "Cut asides", cuts: [{ start: 27.5, end: 31, review: false, kind: "coaching", reason: "A note to the editor." }] });
  completeTask(app.ctx, app.ctx.repos.tasks.get(request.id)!, { state: "done", summary: "Edited" });
  const directions = () => tasks("kind = 'instruction_check'"), first = head();
  expect(directions()).toHaveLength(1);
  // Whichever is asked for first, the layouts are read before either.
  expect(claim(directions()[0]!)).toBeNull();
  await vi.waitFor(() => expect(checks()).toHaveLength(1));
  answer(JSON.stringify([{ ...back, end: 27 }]));
  expect(claim(directions()[0]!)).toBeNull();
  const repair = claim(repairs()[0]!)!, { instruction } = await hostTaskPrompt(app.ctx, repair);
  expect(instruction).toContain(`"before":"I think","said":"that","after":"matters."`);
  expect(instruction).toContain(`in timeline seconds on ${first}`);
  save(repair, "Kept the report up", clip("s2", "v2", "scr", 20, 7));
  completeTask(app.ctx, app.ctx.repos.tasks.get(repair.id)!, { state: "done", summary: "Kept it up" });
  const check = claim(directions()[0]!)!;
  expect(check.context.version).toBe(head());
  expect(check.context.version).not.toBe(first);
  expect(instructionCheckContext(app.ctx, check).cues).toMatchObject([{ removed: "that" }]);
  expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed", context: { version: head() } });
});

it("starts the final review at once when every layout is the one asked for", async () => {
  finished();
  await held();
  answer("[]");
  expect(repairs()).toEqual([]);
  expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed", context: { version: head() } });
});

it("reads the editor's words, their skills and what is up, open and said, by the second", async () => {
  app.ctx.repos.skills.put({ id: "mine", name: "my-look", scope: "team", description: "How I cut", content: "---\nname: my-look\n---\nKeep a page up until I leave it.", enabled: true, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" } as never);
  finished({ dialogueOperation: "first-cut", skillIds: ["mine"] });
  await held();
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

it.each([["a request about one moment", { time: 5 }, true], ["an edit with no screen beside the speaker", undefined, false]] as const)("holds no review of %s", async (_, context, screen) => {
  finished(context, screen);
  await vi.waitFor(() => expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed" }));
  expect(checks()).toEqual([]);
});

it("waits for the text on the screen it goes by, and does without a screen that can't be read", async () => {
  finished();
  let read = () => {};
  vi.mocked(screenText.screenText).mockImplementationOnce(() => new Promise(resolve => { read = () => resolve({ ...onScreen, readSeconds: 20, done: false, error: "The recording is offline." } as never); }));
  expect(claim(reviews()[0]!)).toBeNull();
  await vi.waitFor(() => expect(screenText.screenText).toHaveBeenCalledOnce());
  expect(checks()).toEqual([]);
  onScreen = { ...onScreen, readSeconds: 20, done: false };
  read();
  await held();
  expect((await layoutCheckContext(app.ctx, checks()[0]!)).pages).toEqual([]);
});

it("tries a check that was cut short or can't be read once more, and then lets the final review go ahead", async () => {
  finished();
  await held();
  answer("The layouts look good to me.");
  expect(checks()).toHaveLength(2);
  expect(claim(reviews()[0]!)).toBeNull();
  completeTask(app.ctx, claim(checks()[1]!)!, { state: "failed", interrupted: true, error: "stopped" });
  expect(checks()).toHaveLength(2);
  expect(repairs()).toEqual([]);
  expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed" });
});

it("reviews the edit without a repair the editor stopped, and starts none from outside", async () => {
  finished();
  await held();
  answer(JSON.stringify([back]));
  cancelTask(app.ctx, repairs()[0]!);
  expect(claim(reviews()[0]!)).toMatchObject({ state: "claimed" });
  const made = await app.app.request(`/api/projects/${projectId}/tasks`, { method: "POST", headers: { authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" },
    body: JSON.stringify({ agent: "gemini", kind: "layout_check", instruction: "x" }) });
  expect(made.status).toBe(400);
});
