import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { type Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { proposeChange, submitDialogueCuts } from "./changes.js";
import { completeTask, createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { requestReview, watchReviewCheckContext } from "./watchReviewCheck.js";

let app: ScarletApp;
let directory: string;
let projectId: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-instructions-"));
  app = createApp({ dataDir: directory, env: {}, log: () => {} });
  projectId = app.ctx.repos.projects.insert(createProject("Demo")).id;
});
afterEach(async () => {
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!);
const checks = () => app.ctx.repos.tasks.select("kind = 'instruction_check'", [], "rowid");
const reviews = () => app.ctx.repos.tasks.select("kind = 'watch_review_check'", [], "rowid");
const edit = (resumeRootId?: string) => createTask(app.ctx, { projectId, kind: "edit", agent: "codex",
  instruction: "Edit this talk", createdBy: { type: "human", name: "Editor" }, resumeRootId, state: "running" });
const done = (task: Task, summary: string) => completeTask(app.ctx, app.ctx.repos.tasks.get(task.id)!, { state: "done", summary });
/** `at` is where the speaker says it. */
function prepare(resume = false, duration = 30, small = false, at = 10) {
  const { ctx } = app;
  const user = localUser(ctx);
  const first = edit();
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam", path: "cam.mp4", kind: "video", duration,
    hasAudio: true, transcriptId: "trs" }, "ready");
  ctx.repos.transcripts.put({ projectId, id: "trs", mediaId: "cam", segments: [
    { id: "intro", start: at - 4, end: at, text: "Here are two examples", words: [] },
    { id: "direction", start: at, end: at + 4, text: "Put the demos here", words: [] },
    { id: "next", start: at + 4, end: at + 7, text: "Now another topic", words: [] },
  ].filter(segment => segment.start >= 0) });
  proposeChange(ctx, user, projectId, { taskId: first.id, intent: "requested", description: "Assemble", skipRender: true,
    ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: duration } }] });
  if (small) done(first, "Assembled");
  const task = small ? edit() : first;
  submitDialogueCuts(ctx, user, projectId, { taskId: task.id, fromVersion: head().version, description: "Cut asides",
    cuts: [{ start: at, end: at + 4, review: false, kind: "coaching", reason: "Kept the shorter introduction." }] });
  if (!resume) return task;
  completeTask(ctx, ctx.repos.tasks.get(first.id)!, { state: "failed", interrupted: true });
  expect(checks()).toHaveLength(0);
  const next = edit(first.id);
  proposeChange(ctx, user, projectId, { taskId: next.id, intent: "requested", description: "Trim opening", skipRender: true,
    ops: [{ op: "rippleDelete", start: 0, end: 2 }] });
  return next;
}


it("makes removed directions available on request after a restart without scheduling a repair", () => {
  const task = prepare(true);
  const check = requestReview(app.ctx, task, head().version, "What did this edit leave out?");
  const notes = watchReviewCheckContext(app.ctx, check).spokenNotes;
  expect(notes).toMatchObject([{ at: 8, removed: "Put the demos here", before: "Here are two examples", after: "Now another topic" }]);
  const before = head();
  done(check, "The demos are missing.");
  done(task, "Showed both demos");
  expect(head()).toEqual(before);
  expect(checks()).toEqual([]);
  expect(reviews()).toHaveLength(1);
  expect(app.ctx.repos.tasks.select("kind = 'edit'").filter(t => t.context.reviewRepair)).toEqual([]);
});

it("leaves spoken notes with the main model unless a review is requested", () => {
  const task = prepare();
  done(task, "Done");
  expect(checks()).toEqual([]);
  expect(reviews()).toEqual([]);
});
