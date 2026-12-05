import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { proposeChange } from "./changes.js";
import { taskPrompt } from "./taskPrompts.js";
import { completeTask, createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";
import { watchReviewCheckContext } from "./watchReviewCheck.js";

let app: ScarletApp;
let directory: string;
let projectId: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-watch-review-"));
  app = createApp({ dataDir: directory, env: {}, log: () => {} });
  projectId = app.ctx.repos.projects.insert(createProject("Demo")).id;
});

afterEach(async () => {
  await app.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!);
const checks = () => app.ctx.repos.tasks.select("kind = 'watch_review_check'", [], "rowid");
const makeEdit = () => createTask(app.ctx, {
  projectId, kind: "edit", agent: "codex", instruction: "Add B-roll and polish",
  createdBy: { type: "human", name: "Editor" }, state: "running",
});
const done = (task: Task, summary: string) => completeTask(app.ctx, app.ctx.repos.tasks.get(task.id)!, { state: "done", summary });

function setupEditWithWatch(watchType: "edit" | "source" | "none" = "edit") {
  const { ctx } = app;
  const user = localUser(ctx);
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam.mp4", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  ctx.repos.projects.putMedia(projectId, { id: "card", name: "card.mov", path: "card.mov", kind: "graphic", duration: 10, hasAudio: false }, "ready");
  const task = makeEdit();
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
    done(watch, "At 14 s the chart card clips the top row, and at 55 s the ending cuts off abruptly.");
  }
  return { task, graphicChange, watchedVersion };
}

it("does not queue watch_review_check when no edit watch-through ran", () => {
  done(setupEditWithWatch("none").task, "Done");
  expect(checks()).toHaveLength(0);
});

it("does not queue watch_review_check when only a raw-source watch ran", () => {
  done(setupEditWithWatch("source").task, "Done");
  expect(checks()).toHaveLength(0);
});

it("flags matching edits and leaves folded To dos for uncovered spots when watch findings remain unfixed", () => {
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

  done(check!, JSON.stringify([
    { start: 14, end: 16, check: "Top row of the chart is clipped by the edge of the card." },
    { start: 55, end: 57, check: "Ending cuts off abruptly right after the last word." },
  ]));

  const updatedGraphic = app.ctx.repos.changes.get(graphicChange.id)!;
  expect(updatedGraphic.flags).toEqual([
    expect.objectContaining({ spot: 0, check: "Top row of the chart is clipped by the edge of the card.", taskId: task.id }),
  ]);
  expect(head().markers).toEqual([
    expect.objectContaining({ kind: "todo", time: 55, text: "Ending cuts off abruptly right after the last word.", resolved: false }),
  ]);
  const saved = app.ctx.repos.tasks.get(task.id)!;
  expect(app.ctx.repos.changes.get(saved.changeIds.at(-1)!)).toMatchObject({ state: "approved", taskId: task.id });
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
});
