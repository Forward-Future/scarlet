import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type TimelineOp } from "@scarlet/timeline";
import type { AgentHost, Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange } from "./changes.js";
import { layoutCheckContext } from "./layoutCheck.js";
import * as screenText from "./screenText.js";
import { hostTaskPrompt } from "./taskPrompts.js";
import { claimTask } from "./taskQueue.js";
import { completeTask, createTask, dropOrphanedChecks } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { requestReview } from "./watchReviewCheck.js";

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
/** A request on the whole video, with the camera in and the screen over it for its first twenty seconds. */
function edit(context: Task["context"] = { dialogueOperation: "first-cut" }, screen = true) {
  const request = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", effort: "high", instruction: "Edit my video", context, createdBy: { type: "human", name: "Editor" }, state: "running" });
  save(request, "Assembled", clip("c", "v1", "cam", 0, 40));
  if (screen) save(request, "Put the screen up", { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", muted: false, hidden: false, clips: [] } }, clip("s", "v2", "scr", 0, 20));
  return app.ctx.repos.tasks.get(request.id)!;
}
const tasks = (where: string) => app.ctx.repos.tasks.select(where, [], "rowid");
const checks = () => tasks("kind = 'layout_check'"), reviews = () => tasks("kind = 'watch_review_check'"), repairs = () => tasks("json_extract(json, '$.context.reviewRepair') IS NOT NULL");
const claim = (task: Task) => claimTask(app.ctx, host, task.id);
const finish = (task: Task) => completeTask(app.ctx, task, { state: "done", summary: "Edited" });

it("finishes a full edit with a screen recording without starting any review", () => {
  finish(edit());
  expect([...checks(), ...reviews(), ...repairs()]).toEqual([]);
  expect(screenText.screenText).not.toHaveBeenCalled();
});

it.each([["a full edit", undefined, true], ["one moment", { time: 5 }, true], ["a single camera", undefined, false]] as const)(
  "lets a requested review of %s start immediately without a separate layout check", (_, context, screen) => {
    const task = edit(context, screen);
    const version = head();
    const review = requestReview(app.ctx, task, version, "What is visible during the introduction?");
    dropOrphanedChecks(app.ctx);
    const claimed = claim(review)!;
    expect(claimed).toMatchObject({ state: "claimed", context: { version, checksTaskId: task.id } });
    expect(screenText.screenText).not.toHaveBeenCalled();
    completeTask(app.ctx, claimed, { state: "done", summary: "The page disappears early." });
    finish(task);
    expect(head()).toBe(version);
    expect([...checks(), ...repairs()]).toEqual([]);
    expect(reviews()).toHaveLength(1);
  });

function savedCheck(request: Task) {
  return createTask(app.ctx, { projectId, kind: "layout_check", agent: "gemini", model: "neon",
    instruction: "Check what fills the picture on `version`.", context: { checksTaskId: request.id, version: head() },
    createdBy: { type: "scarlet", name: "Scarlet" } });
}

it("discards a legacy layout check whose request ended before restart", () => {
  const check = savedCheck(finish(edit()));
  expect(claim(check)).toBeNull();
  dropOrphanedChecks(app.ctx);
  expect(checks()).toMatchObject([{ state: "cancelled" }]);
  expect(repairs()).toEqual([]);
});

it("reads the editor's words, their skills and what is up, open and said, by the second", async () => {
  app.ctx.repos.skills.put({ id: "mine", name: "my-look", scope: "team", description: "How I cut", content: "---\nname: my-look\n---\nKeep a page up until I leave it.", enabled: true, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" } as never);
  const request = edit({ dialogueOperation: "first-cut", skillIds: ["mine"] });
  const check = requestReview(app.ctx, request, head(), "Which page is on screen?");
  const layoutCheck = await layoutCheckContext(app.ctx, check);
  expect(layoutCheck).toMatchObject({ asked: "Edit my video", version: head(), duration: 40, skills: [{ name: "my-look", text: "Keep a page up until I leave it." }],
    recordings: [{ name: "cam.mov", heard: true }, { name: "scr.mov" }],
    shown: [{ from: 0, to: 20, pictures: [{ name: "scr.mov", share: 100 }] }, { from: 20, to: 40, pictures: [{ name: "cam.mov", share: 100 }] }],
    pages: [{ recording: "scr.mov", page: "lab.example.org/report", open: [[0, 40]], away: [[20, 40]] }], words: ["0.0 The report says it", "16.0 plainly. I think that", "32.0 matters."] });
  expect(layoutCheck).not.toHaveProperty("editorNotes");
  const prompt = await hostTaskPrompt(app.ctx, savedCheck(request), { layoutCheck });
  expect(prompt.instruction).toContain("lab.example.org/report");
});

it("leaves incomplete screen readings out of the evidence", async () => {
  const request = edit();
  const check = requestReview(app.ctx, request, head(), "Which page is on screen?");
  onScreen = { ...onScreen, readSeconds: 20, done: false };
  expect((await layoutCheckContext(app.ctx, check)).pages).toEqual([]);
});

it("rejects direct creation of a layout check", async () => {
  const made = await app.app.request(`/api/projects/${projectId}/tasks`, { method: "POST", headers: { authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" },
    body: JSON.stringify({ agent: "gemini", kind: "layout_check", instruction: "x" }) });
  expect(made.status).toBe(400);
});
