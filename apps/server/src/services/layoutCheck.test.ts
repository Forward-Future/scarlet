import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type TimelineOp } from "@scarlet/timeline";
import type { AgentHost, LayoutCheckResult, Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken, localUser } from "../auth.js";
import { proposeChange } from "./changes.js";
import { layoutCheckContext, layoutsFor } from "./layoutCheck.js";
import * as screenText from "./screenText.js";
import { hostTaskPrompt } from "./taskPrompts.js";
import { claimTask } from "./taskQueue.js";
import { cancelTask, completeTask, createTask, dropOrphanedChecks } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";

let app: ScarletApp;
let directory: string;
let projectId: string;
/** What the text on the screen recording reads as: one address in its browser's bar, all through. */
let onScreen: object;
const host: AgentHost = { id: "host", name: "Test", userId: "user", platform: "test", online: true, agents: [{ id: "gemini", installed: true, models: ["neon"] }] };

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
/** A request at work on the whole video, with the camera in, and the screen over it for its first twenty seconds. */
function firstCut(context: Task["context"] = { dialogueOperation: "first-cut" }) {
  const request = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", model: "neon", instruction: "Edit my video", context, createdBy: { type: "human", name: "Editor" }, state: "running" });
  save(request, "Assembled", clip("c", "v1", "cam", 0, 40));
  save(request, "Put the screen up", { op: "addTrack", track: { id: "v2", kind: "video", name: "Screen", muted: false, hidden: false, clips: [] } }, clip("s", "v2", "scr", 0, 20));
  const visuals = createTask(app.ctx, { projectId, kind: "hand_off", agent: "gemini", model: "neon", instruction: "Place the pictures", createdBy: request.createdBy, state: "running",
    context: { checksTaskId: request.id, handOff: { typeId: "visuals", name: "Visual editing", brief: "Place the pictures" } } });
  return { request, visuals };
}
const checks = () => app.ctx.repos.tasks.select("kind = 'layout_check'", [], "rowid");
const ask = (task: Task, wait = 0) => layoutsFor(app.ctx, task.id, head(), wait);
const answer = (summary: string) => completeTask(app.ctx, claimTask(app.ctx, host, checks().at(-1)!.id)!, { state: "done", summary });
const back = { start: 20, end: 34, layout: "full frame, speaker small", shows: "the report", check: "Keep the report up while you talk about it.", rule: "it stays until I leave it" };

it("has one fresh run with the same model read a full edit's layouts, and gives every ask about that picture its answer", async () => {
  const { request, visuals } = firstCut();
  expect(await ask(visuals)).toEqual({ state: "reading" });
  expect(checks()).toEqual([expect.objectContaining({ agent: "gemini", model: "neon", state: "queued", context: expect.objectContaining({ checksTaskId: visuals.id, layoutCheck: { version: head(), picture: expect.any(String) } }) })]);
  // It answers while the run is still waiting on it.
  const waiting = ask(visuals, 5000);
  answer(`\`\`\`json\n${JSON.stringify([back, { start: 12 }, { ...back, start: 90, end: 99 }])}\n\`\`\``);
  const read: LayoutCheckResult = { state: "read", layouts: [back] };
  expect(await waiting).toEqual(read);
  expect(await ask(request)).toEqual(read);
  expect(checks()).toHaveLength(1);
  // Another picture is read afresh. A change that leaves what fills it alone isn't.
  save(request, "Graded", { op: "updateClip", clipId: "c", patch: { effects: [{ id: "grade", type: "colorCorrect", params: {} }] } } as unknown as TimelineOp);
  expect(await ask(visuals)).toEqual(read);
  save(request, "Kept the report up", clip("s2", "v2", "scr", 20, 14));
  expect(await ask(visuals)).toEqual({ state: "reading" });
  answer("[]");
  expect(await ask(visuals)).toEqual({ state: "read", layouts: [] });
  expect(checks()).toHaveLength(2);
});

it("reads the editor's words, their skills and what is up, open and said, by the second", async () => {
  app.ctx.repos.skills.put({ id: "mine", name: "my-look", scope: "team", description: "How I cut", content: "---\nname: my-look\n---\nKeep a page up until I leave it.", enabled: true, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" } as never);
  const { visuals } = firstCut({ dialogueOperation: "first-cut", skillIds: ["mine"] });
  await ask(visuals);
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

it("leaves alone a small request, a repair, and an edit with no screen beside the speaker", async () => {
  const { request, visuals } = firstCut({ time: 5 });
  expect(await ask(visuals)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("full edit") });
  save(request, "Took the screen off", { op: "removeClip", clipId: "s" } as TimelineOp);
  const pass = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", instruction: "Edit my video", context: { dialogueOperation: "first-cut" }, createdBy: request.createdBy, state: "running" });
  expect(await ask(pass)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("No screen") });
  const repair = createTask(app.ctx, { projectId, kind: "edit", agent: "gemini", instruction: "Fix what the review found", createdBy: { type: "scarlet", name: "Scarlet" }, state: "running",
    context: { dialogueOperation: "first-cut", reviewRepair: { reviewId: "review", version: head(), asked: "Edit my video", answers: [], findings: [{ start: 1, end: 2, check: "Fix it" }] } } });
  expect(await ask(repair)).toMatchObject({ state: "unavailable" });
  expect(checks()).toEqual([]);
});

it("waits for the text on the screen it goes by, and does without a screen that can't be read", async () => {
  const { visuals } = firstCut();
  onScreen = { ...onScreen, readSeconds: 20, done: false };
  expect(await ask(visuals)).toEqual({ state: "reading" });
  expect(checks()).toEqual([]);
  onScreen = { ...onScreen, error: "The recording is offline." };
  expect(await ask(visuals)).toEqual({ state: "reading" });
  expect((await layoutCheckContext(app.ctx, checks()[0]!)).pages).toEqual([]);
});

it("carries on without a check that fails or can't be read, and doesn't start it again for the same picture", async () => {
  const { visuals } = firstCut();
  await ask(visuals);
  answer("The layouts look good to me.");
  expect(await ask(visuals)).toMatchObject({ state: "unavailable" });
  expect(checks()).toHaveLength(1);
});

it("ends a check with the run that asked for it, starts none for a run that is over, and takes none from outside", async () => {
  const { visuals } = firstCut();
  await ask(visuals);
  cancelTask(app.ctx, visuals);
  expect(checks()[0]).toMatchObject({ state: "cancelled" });
  const orphan = createTask(app.ctx, { projectId, kind: "layout_check", agent: "gemini", model: "neon", instruction: "Check what fills the picture", context: { checksTaskId: visuals.id }, createdBy: { type: "scarlet", name: "Scarlet" } });
  expect(claimTask(app.ctx, host, undefined, [], undefined, ["gemini"])).toBeNull();
  dropOrphanedChecks(app.ctx);
  expect(app.ctx.repos.tasks.get(orphan.id)).toMatchObject({ state: "cancelled" });
  const made = await app.app.request(`/api/projects/${projectId}/tasks`, { method: "POST", headers: { authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" },
    body: JSON.stringify({ agent: "gemini", kind: "layout_check", instruction: "x" }) });
  expect(made.status).toBe(400);
});
